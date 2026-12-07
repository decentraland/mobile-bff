import { createSegmentComponent, SegmentError } from '../../../src/adapters/segment'
import { MAX_BATCH_BYTES, SegmentTrack, segmentBatchBodies } from '../../../src/logic/segment'

function response(status: number) {
  return { ok: status >= 200 && status < 300, status, text: jest.fn().mockResolvedValue('') }
}

function message(overrides: Partial<SegmentTrack> = {}): SegmentTrack {
  return {
    event: 'Tenjin Install',
    messageId: 'm-1',
    userId: 'user-1',
    anonymousId: 'install-1',
    timestamp: '2026-12-01T10:00:00.000Z',
    properties: { kind: 'install' },
    ...overrides
  }
}

function setup(writeKey = 'write-key-1') {
  const fetch = { fetch: jest.fn().mockResolvedValue(response(200)) }
  const segment = createSegmentComponent({ fetch } as any, {
    writeKey,
    now: () => new Date('2026-12-01T10:00:05.000Z')
  })
  return { segment, fetch }
}

describe('segment sender', () => {
  it('posts track calls to /v1/batch with the write key as the Basic-auth user', async () => {
    const { segment, fetch } = setup()

    await segment.track([message()])

    const [url, init] = fetch.fetch.mock.calls[0]
    expect(url).toBe('https://api.segment.io/v1/batch')
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: `Basic ${Buffer.from('write-key-1:').toString('base64')}`
    })
    expect(JSON.parse(init.body)).toEqual({
      sentAt: '2026-12-01T10:00:05.000Z',
      batch: [
        {
          type: 'track',
          event: 'Tenjin Install',
          messageId: 'm-1',
          userId: 'user-1',
          anonymousId: 'install-1',
          timestamp: '2026-12-01T10:00:00.000Z',
          properties: { kind: 'install' },
          context: { library: { name: 'mobile-bff', version: '1' } }
        }
      ]
    })
    expect(init.abortController).toBeInstanceOf(AbortController)
  })

  it('leaves out an identifier that is not set', async () => {
    const { segment, fetch } = setup()

    await segment.track([message({ userId: null, timestamp: undefined })])

    const [item] = JSON.parse(fetch.fetch.mock.calls[0][1].body).batch
    expect(item).not.toHaveProperty('userId')
    expect(item).not.toHaveProperty('timestamp')
    expect(item.anonymousId).toBe('install-1')
  })

  it.each([400, 500, 503])('throws when Segment answers %i, and counts the failures in a row', async (status) => {
    const { segment, fetch } = setup()
    fetch.fetch.mockResolvedValue(response(status))

    await expect(segment.track([message()])).rejects.toThrow(new SegmentError(`Segment answered ${status}`, status))
    await expect(segment.track([message()])).rejects.toThrow(SegmentError)
    expect(segment.consecutiveFailures()).toBe(2)

    fetch.fetch.mockResolvedValue(response(200))
    await segment.track([message()])
    expect(segment.consecutiveFailures()).toBe(0)
  })

  it('throws when Segment cannot be reached', async () => {
    const { segment, fetch } = setup()
    fetch.fetch.mockRejectedValue(new Error('ECONNREFUSED'))

    await expect(segment.track([message()])).rejects.toThrow('Segment unreachable: ECONNREFUSED')
  })

  it('is not configured, and sends nothing, without a write key', async () => {
    const { segment, fetch } = setup('  ')

    expect(segment.isConfigured()).toBe(false)
    await expect(segment.track([message()])).rejects.toThrow('TENJIN_SEGMENT_WRITE_KEY is not configured')
    expect(fetch.fetch).not.toHaveBeenCalled()
  })

  it('splits a large list into requests under the batch limit, in order', async () => {
    const { segment, fetch } = setup()
    const many = Array.from({ length: 60 }, (_, i) =>
      message({ messageId: `m-${i}`, properties: { blob: 'x'.repeat(20_000) } })
    )

    await segment.track(many)

    const bodies = fetch.fetch.mock.calls.map((call: any[]) => call[1].body as string)
    expect(bodies.length).toBeGreaterThan(1)
    for (const body of bodies) {
      expect(Buffer.byteLength(body)).toBeLessThan(500 * 1000)
    }
    const ids = bodies.flatMap((body) => JSON.parse(body).batch.map((item: any) => item.messageId))
    expect(ids).toEqual(many.map((m) => m.messageId))
  })
})

describe('segmentBatchBodies', () => {
  const options = { sentAt: '2026-12-01T10:00:05.000Z', library: { name: 'mobile-bff', version: '1' } }

  it('refuses a message over the per-message limit instead of letting Segment drop it', () => {
    expect(() => segmentBatchBodies([message({ properties: { blob: 'x'.repeat(40_000) } })], options)).toThrow(
      /over Segment's 32000/
    )
  })

  it('sends nothing for no messages', () => {
    expect(segmentBatchBodies([], options)).toEqual([])
  })

  it('keeps every batch under the limit', () => {
    const bodies = segmentBatchBodies(
      Array.from({ length: 100 }, (_, i) => message({ messageId: `m-${i}`, properties: { blob: 'y'.repeat(9_000) } })),
      options
    )
    expect(bodies.length).toBeGreaterThan(1)
    expect(bodies.every((body) => Buffer.byteLength(body) <= MAX_BATCH_BYTES + 200)).toBe(true)
  })
})

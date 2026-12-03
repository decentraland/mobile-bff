import { tenjinCallbackHandler } from '../../../src/controllers/handlers/tenjin/tenjin-callback-handler'
import { createConfigJestMockComponent } from '../../mocks/config-mock'
import { createLogsMockComponent } from '../../mocks/logs-mock'

const SECRET = 's'.repeat(64)
const PREVIOUS = 'p'.repeat(64)
const QUERY = 'v=1&k=install&event=open&platform=android&cuid=user-1&iid=install-1&time_ms=1764000000000'

function setup(
  options: {
    config?: Record<string, string>
    track?: jest.Mock
    configured?: boolean
    failures?: number
    record?: jest.Mock
  } = {}
) {
  const track = options.track ?? jest.fn().mockResolvedValue(undefined)
  const recordCallback = options.record ?? jest.fn().mockResolvedValue(undefined)
  const alert = jest.fn().mockResolvedValue(undefined)
  const metrics = { increment: jest.fn() }
  const logs = createLogsMockComponent()
  const components = {
    tenjinSegment: {
      isConfigured: () => options.configured ?? true,
      track,
      consecutiveFailures: () => options.failures ?? 1
    },
    tenjinDb: { recordCallback },
    tenjinAlerts: { alert },
    config: createConfigJestMockComponent(options.config ?? { TENJIN_CALLBACK_SECRET: SECRET, ENV: 'dev' }),
    logs,
    metrics
  }
  function call(secret: string, query = QUERY, method = 'POST') {
    return tenjinCallbackHandler({
      components,
      params: { secret },
      url: new URL(`http://localhost/tenjin/callback/${secret}?${query}`),
      request: { method }
    } as any)
  }
  return { call, track, recordCallback, alert, metrics, logger: logs.getLogger('x') }
}

describe('tenjinCallbackHandler', () => {
  it('sends the callback to Segment before answering 200, and records the heartbeat', async () => {
    const { call, track, recordCallback, metrics } = setup()

    const response = await call(SECRET)

    expect(response).toEqual({ status: 200, body: { ok: true } })
    expect(track).toHaveBeenCalledTimes(1)
    const [[message]] = track.mock.calls[0]
    expect(message).toMatchObject({
      event: 'Tenjin Install',
      userId: 'user-1',
      anonymousId: 'install-1',
      properties: expect.objectContaining({ env: 'dev', tenjin_event: 'open', platform: 'android' })
    })
    expect(recordCallback).toHaveBeenCalledWith('install', 'android')
    expect(metrics.increment).toHaveBeenCalledWith('tenjin_callbacks_total', { kind: 'install', result: 'sent' })
  })

  it('sends a retry with the same messageId, so Segment keeps one', async () => {
    const { call, track } = setup()

    await call(SECRET)
    await call(SECRET, QUERY, 'GET')

    const ids = track.mock.calls.map((c: any[]) => c[0][0].messageId)
    expect(ids[0]).toMatch(/^[0-9a-f]{64}$/)
    expect(ids[1]).toBe(ids[0])
  })

  it('answers exactly like an unknown route to a wrong secret, and sends nothing', async () => {
    const { call, track, metrics } = setup()

    expect(await call('wrong')).toEqual({ status: 404, body: 'Not found' })
    expect(track).not.toHaveBeenCalled()
    expect(metrics.increment).toHaveBeenCalledWith('tenjin_callbacks_total', {
      kind: 'unknown',
      result: 'unauthorized'
    })
  })

  it('answers 404 to everything while no secret is configured', async () => {
    const { call, track } = setup({ config: {} })

    expect((await call('')).status).toBe(404)
    expect((await call(SECRET)).status).toBe(404)
    expect(track).not.toHaveBeenCalled()
  })

  it('accepts the previous secret during a rotation', async () => {
    const { call } = setup({ config: { TENJIN_CALLBACK_SECRET: SECRET, TENJIN_CALLBACK_SECRET_PREVIOUS: PREVIOUS } })

    expect((await call(PREVIOUS)).status).toBe(200)
  })

  it('answers 400 to a callback without a valid kind, and sends nothing', async () => {
    const { call, track } = setup()

    expect(await call(SECRET, 'event=open')).toEqual({
      status: 400,
      body: { ok: false, error: 'invalid: invalid kind' }
    })
    expect(track).not.toHaveBeenCalled()
  })

  it('answers a HEAD probe without sending anything', async () => {
    const { call, track, recordCallback } = setup()

    expect((await call(SECRET, QUERY, 'HEAD')).status).toBe(200)
    expect(track).not.toHaveBeenCalled()
    expect(recordCallback).not.toHaveBeenCalled()
  })

  it('answers 503 while Segment is not configured, so Tenjin retries later', async () => {
    const { call, track, metrics } = setup({ configured: false })

    expect(await call(SECRET)).toEqual({ status: 503, body: { ok: false, error: 'not ready' } })
    expect(track).not.toHaveBeenCalled()
    expect(metrics.increment).toHaveBeenCalledWith('tenjin_callbacks_total', {
      kind: 'install',
      result: 'not_configured'
    })
  })

  it('answers 502 when Segment fails, so Tenjin retries, and logs no id or URL', async () => {
    const { call, metrics, logger, recordCallback, alert } = setup({
      track: jest.fn().mockRejectedValue(new Error('Segment answered 500'))
    })

    expect(await call(SECRET)).toEqual({ status: 502, body: { ok: false, error: 'Bad gateway' } })
    expect(metrics.increment).toHaveBeenCalledWith('tenjin_callbacks_total', { kind: 'install', result: 'error' })
    expect(recordCallback).not.toHaveBeenCalled()
    expect(alert).not.toHaveBeenCalled()
    const logged = JSON.stringify((logger.error as jest.Mock).mock.calls)
    expect(logged).not.toContain('user-1')
    expect(logged).not.toContain('install-1')
    expect(logged).not.toContain(SECRET)
  })

  it('alerts once Segment has failed three callbacks in a row', async () => {
    const { call, alert } = setup({
      track: jest.fn().mockRejectedValue(new Error('Segment answered 500')),
      failures: 3
    })

    await call(SECRET)

    expect(alert).toHaveBeenCalledWith('segment_failing', expect.stringContaining('3 Tenjin callbacks in a row'))
  })

  it('still answers 200 when only the heartbeat fails: Segment already has the event', async () => {
    const { call, logger } = setup({ record: jest.fn().mockRejectedValue(new Error('connection refused')) })

    expect((await call(SECRET)).status).toBe(200)
    expect(logger.warn).toHaveBeenCalled()
  })
})

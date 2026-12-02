import { createDwhEventsComponent, DwhEventsError } from '../../../src/adapters/dwh-events'
import { createConfigJestMockComponent } from '../../mocks/config-mock'

function response(status: number) {
  return { ok: status >= 200 && status < 300, status, text: jest.fn().mockResolvedValue('') }
}

async function setup(
  env: Record<string, string> = { ANALYTICS_API_TOKEN: 'token-1', TENJIN_DWH_CONTEXT: 'mobile_bff#tenjin' }
) {
  const fetch = { fetch: jest.fn().mockResolvedValue(response(200)) }
  const dwh = await createDwhEventsComponent({ config: createConfigJestMockComponent(env), fetch } as any)
  return { dwh, fetch }
}

describe('dwh events sender', () => {
  it('posts exactly { context, event, body } with the token in x-token', async () => {
    const { dwh, fetch } = await setup()

    await dwh.send('callbacks', { rows: [{ a: 1 }] })

    const [url, init] = fetch.fetch.mock.calls[0]
    expect(url).toBe('https://dwhgenericevents.decentraland.systems')
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({ 'Content-Type': 'application/json', 'x-token': 'token-1' })
    expect(JSON.parse(init.body)).toEqual({
      context: 'mobile_bff#tenjin',
      event: 'callbacks',
      body: { rows: [{ a: 1 }] }
    })
    expect(init.abortController).toBeInstanceOf(AbortController)
  })

  it.each([404, 500])('throws when the API answers %i', async (status) => {
    const { dwh, fetch } = await setup()
    fetch.fetch.mockResolvedValue(response(status))

    await expect(dwh.send('callbacks', {})).rejects.toThrow(
      new DwhEventsError(`DWH events API answered ${status}`, status)
    )
  })

  it('throws when the API cannot be reached', async () => {
    const { dwh, fetch } = await setup()
    fetch.fetch.mockRejectedValue(new Error('ECONNREFUSED'))

    await expect(dwh.send('callbacks', {})).rejects.toThrow('DWH events API unreachable: ECONNREFUSED')
  })

  it('refuses an event over the Firehose record cap before sending it', async () => {
    const { dwh, fetch } = await setup()

    await expect(dwh.send('callbacks', { blob: 'x'.repeat(1024 * 1024) })).rejects.toThrow(/over the .*-byte cap/)
    expect(fetch.fetch).not.toHaveBeenCalled()
  })

  it('is not configured, and sends nothing, without a token', async () => {
    const { dwh, fetch } = await setup({})

    expect(dwh.isConfigured()).toBe(false)
    expect(dwh.context).toBe('dev-mobile_bff#tenjin')
    await expect(dwh.send('callbacks', {})).rejects.toThrow('ANALYTICS_API_TOKEN is not configured')
    expect(fetch.fetch).not.toHaveBeenCalled()
  })
})

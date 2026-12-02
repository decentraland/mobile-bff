import { tenjinCallbackHandler } from '../../../src/controllers/handlers/tenjin/tenjin-callback-handler'
import { createConfigJestMockComponent } from '../../mocks/config-mock'
import { createLogsMockComponent } from '../../mocks/logs-mock'

const SECRET = 's'.repeat(64)
const PREVIOUS = 'p'.repeat(64)
const QUERY = 'v=1&k=install&event=open&platform=android&cuid=user-1&iid=install-1&time_ms=1764000000000'

function setup(options: { config?: Record<string, string>; insert?: jest.Mock } = {}) {
  const insertCallback = options.insert ?? jest.fn().mockResolvedValue('stored')
  const metrics = { increment: jest.fn() }
  const logs = createLogsMockComponent()
  const components = {
    tenjinDb: { insertCallback },
    config: createConfigJestMockComponent(options.config ?? { TENJIN_CALLBACK_SECRET: SECRET }),
    logs,
    metrics
  }
  function call(secret: string, query = QUERY, method = 'GET') {
    return tenjinCallbackHandler({
      components,
      params: { secret },
      url: new URL(`http://localhost/tenjin/callback/${secret}?${query}`),
      request: { method }
    } as any)
  }
  return { call, insertCallback, metrics, logger: logs.getLogger('x') }
}

describe('tenjinCallbackHandler', () => {
  it('stores a callback with the right secret and answers 200', async () => {
    const { call, insertCallback, metrics } = setup()

    const response = await call(SECRET)

    expect(response).toEqual({ status: 200, body: { ok: true } })
    expect(insertCallback).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'install', event: 'open', customerUserId: 'user-1' })
    )
    expect(metrics.increment).toHaveBeenCalledWith('tenjin_callbacks_total', { kind: 'install', result: 'stored' })
  })

  it.each(['duplicate', 'suppressed'])('answers 200 for a %s callback so Tenjin does not retry it', async (result) => {
    const { call, metrics } = setup({ insert: jest.fn().mockResolvedValue(result) })

    expect(await call(SECRET)).toEqual({ status: 200, body: { ok: true } })
    expect(metrics.increment).toHaveBeenCalledWith('tenjin_callbacks_total', { kind: 'install', result })
  })

  it('answers exactly like an unknown route to a wrong secret, and stores nothing', async () => {
    const { call, insertCallback, metrics } = setup()

    expect(await call('wrong')).toEqual({ status: 404, body: 'Not found' })
    expect(insertCallback).not.toHaveBeenCalled()
    expect(metrics.increment).toHaveBeenCalledWith('tenjin_callbacks_total', {
      kind: 'unknown',
      result: 'unauthorized'
    })
  })

  it('answers 404 to everything while no secret is configured', async () => {
    const { call, insertCallback } = setup({ config: {} })

    expect((await call('')).status).toBe(404)
    expect((await call(SECRET)).status).toBe(404)
    expect(insertCallback).not.toHaveBeenCalled()
  })

  it('accepts the previous secret during a rotation', async () => {
    const { call } = setup({ config: { TENJIN_CALLBACK_SECRET: SECRET, TENJIN_CALLBACK_SECRET_PREVIOUS: PREVIOUS } })

    expect((await call(PREVIOUS)).status).toBe(200)
  })

  it('answers 400 to a callback without a valid kind, and stores nothing', async () => {
    const { call, insertCallback } = setup()

    expect(await call(SECRET, 'event=open')).toEqual({
      status: 400,
      body: { ok: false, error: 'invalid: invalid kind' }
    })
    expect(insertCallback).not.toHaveBeenCalled()
  })

  it('answers a HEAD probe without storing anything', async () => {
    const { call, insertCallback } = setup()

    expect((await call(SECRET, QUERY, 'HEAD')).status).toBe(200)
    expect(insertCallback).not.toHaveBeenCalled()
  })

  it('answers 500 when the buffer insert fails, so Tenjin retries, and logs no id or URL', async () => {
    const { call, metrics, logger } = setup({ insert: jest.fn().mockRejectedValue(new Error('connection refused')) })

    expect(await call(SECRET)).toEqual({ status: 500, body: { ok: false, error: 'Internal server error' } })
    expect(metrics.increment).toHaveBeenCalledWith('tenjin_callbacks_total', { kind: 'install', result: 'error' })
    const logged = JSON.stringify((logger.error as jest.Mock).mock.calls)
    expect(logged).not.toContain('user-1')
    expect(logged).not.toContain('install-1')
    expect(logged).not.toContain(SECRET)
  })
})

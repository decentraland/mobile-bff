import { Authenticator } from '@dcl/crypto'
import { test } from '../components'
import { getAuthHeaders, getIdentity, Identity } from '../utils/signed-fetch'
import { SegmentTrack } from '../../src/logic/segment'

const SECRET = 'integration-tenjin-callback-secret-0123456789abcdef'
const QUERY = 'v=1&k=install&event=open&platform=android&cuid=ctl-user-1&iid=ctl-install-1&time_ms=1764000000000'

// The handler reads the secret per request, so setting it here, before any request, is enough;
// it is removed again so suites that run later in the same worker see the default. Segment is
// replaced by a spy: the real component would post to api.segment.io.
test('tenjin callback endpoint', function ({ components }) {
  let sent: SegmentTrack[]
  let configured: boolean

  beforeAll(() => {
    process.env.TENJIN_CALLBACK_SECRET = SECRET
  })

  afterAll(async () => {
    delete process.env.TENJIN_CALLBACK_SECRET
    await components.pg.query('DELETE FROM tenjin_callback_heartbeats')
  })

  // Per test: the runner resets and restores every mock around each one.
  beforeEach(async () => {
    sent = []
    configured = true
    jest.spyOn(components.tenjinSegment, 'isConfigured').mockImplementation(() => configured)
    jest.spyOn(components.tenjinSegment, 'track').mockImplementation(async (messages) => {
      sent.push(...messages)
    })
    await components.pg.query('DELETE FROM tenjin_callback_heartbeats')
  })

  it('sends the callback to Segment, answers 200 and records when it arrived', async () => {
    const r = await components.localFetch.fetch(`/tenjin/callback/${SECRET}?${QUERY}`, {
      method: 'POST',
      body: 'ignored'
    })

    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ok: true })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      event: 'Tenjin Install',
      userId: 'ctl-user-1',
      properties: expect.objectContaining({ tenjin_event: 'open', platform: 'android' })
    })
    const heartbeats = await components.pg.query('SELECT kind, platform FROM tenjin_callback_heartbeats')
    expect(heartbeats.rows).toEqual([{ kind: 'install', platform: 'android' }])
  })

  it('accepts the same callback by GET, with the same messageId', async () => {
    await components.localFetch.fetch(`/tenjin/callback/${SECRET}?${QUERY}`, { method: 'POST' })
    const r = await components.localFetch.fetch(`/tenjin/callback/${SECRET}?${QUERY}`)

    expect(r.status).toBe(200)
    expect(sent.map((m) => m.messageId)).toEqual([sent[0].messageId, sent[0].messageId])
  })

  it('answers a wrong secret exactly like an unknown path', async () => {
    const wrong = await components.localFetch.fetch(`/tenjin/callback/wrong?${QUERY}`, { method: 'POST' })
    const unknown = await components.localFetch.fetch(`/no-such-route`, { method: 'POST' })

    expect(wrong.status).toBe(404)
    expect(await wrong.text()).toBe(await unknown.text())
    expect(sent).toEqual([])
  })

  it('answers 400 to a callback without a kind', async () => {
    const r = await components.localFetch.fetch(`/tenjin/callback/${SECRET}?event=open`, { method: 'POST' })

    expect(r.status).toBe(400)
    expect(sent).toEqual([])
  })

  it('answers 503 while Segment is not configured', async () => {
    configured = false

    const r = await components.localFetch.fetch(`/tenjin/callback/${SECRET}?${QUERY}`, { method: 'POST' })

    expect(r.status).toBe(503)
    expect(sent).toEqual([])
  })
})

test('tenjin callback endpoint while unconfigured', function ({ components }) {
  it('answers 404 even to a well-formed callback', async () => {
    const r = await components.localFetch.fetch(`/tenjin/callback/${SECRET}?${QUERY}`, { method: 'POST' })

    expect(r.status).toBe(404)
  })
})

test('tenjin backoffice endpoints', function ({ components }) {
  let operator: Identity
  let outsider: Identity

  beforeAll(async () => {
    operator = await getIdentity()
    outsider = await getIdentity()
    process.env.ALLOWED_USERS = operator.realAccount.address
  })

  afterAll(() => {
    delete process.env.ALLOWED_USERS
  })

  function signed(identity: Identity, method: string, path: string, body?: string, contentType = 'application/json') {
    const pathname = path.split('?')[0]
    const headers = getAuthHeaders(method, pathname, {}, (payload) =>
      Authenticator.signPayload(
        {
          ephemeralIdentity: identity.ephemeralIdentity,
          expiration: new Date(Date.now() + 60 * 1000),
          authChain: identity.authChain.authChain
        },
        payload
      )
    )
    return components.localFetch.fetch(path, {
      method,
      headers: { ...headers, ...(body !== undefined ? { 'content-type': contentType } : {}) },
      body
    })
  }

  it.each([
    ['GET', '/backoffice/tenjin/status'],
    ['POST', '/backoffice/tenjin/reports/pull']
  ])('%s %s without a signed fetch responds 401', async (method, path) => {
    const r = await components.localFetch.fetch(path, { method })

    expect(r.status).toBe(401)
  })

  it('refuses a signer outside ALLOWED_USERS', async () => {
    const r = await signed(outsider, 'GET', '/backoffice/tenjin/status')

    expect(r.status).toBe(403)
  })

  it('reports what is configured, when the pull runs and the latest callbacks, without ids', async () => {
    const r = await signed(operator, 'GET', '/backoffice/tenjin/status')
    const body = await r.json()

    expect(r.status).toBe(200)
    expect(body.data.configured).toEqual({ callbacks: false, segment: false, reports: false, alerts: false })
    expect(body.data.pullTimeUtc).toBe('01:30')
    expect(body.data.callbacks).toEqual(expect.any(Array))
    expect(body.data.runs).toEqual(expect.any(Array))
  })

  it('validates a re-pull range, then refuses it while no Tenjin token is configured', async () => {
    const bad = await signed(
      operator,
      'POST',
      '/backoffice/tenjin/reports/pull',
      JSON.stringify({ from: '2026-11-30', to: '2026-11-26' })
    )
    expect(bad.status).toBe(400)

    const badReports = await signed(
      operator,
      'POST',
      '/backoffice/tenjin/reports/pull',
      JSON.stringify({ from: '2026-11-26', to: '2026-11-30', reports: ['installs'] })
    )
    expect(badReports.status).toBe(400)

    const refused = await signed(
      operator,
      'POST',
      '/backoffice/tenjin/reports/pull',
      JSON.stringify({ from: '2026-11-26', to: '2026-11-30' })
    )
    expect(refused.status).toBe(409)
    expect((await refused.json()).error).toBe('TENJIN_API_TOKEN is not configured')
  })

  it.each([
    ['POST', '/backoffice/tenjin/flush'],
    ['POST', '/backoffice/tenjin/suppressions']
  ])('%s %s no longer exists', async (method, path) => {
    const r = await signed(operator, method, path, '{}')

    expect(r.status).toBe(404)
  })
})

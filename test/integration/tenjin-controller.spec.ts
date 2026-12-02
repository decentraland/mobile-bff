import { Authenticator } from '@dcl/crypto'
import { test } from '../components'
import { getAuthHeaders, getIdentity, Identity } from '../utils/signed-fetch'

const SECRET = 'integration-tenjin-callback-secret-0123456789abcdef'
const QUERY = 'v=1&k=install&event=open&platform=android&cuid=ctl-user-1&iid=ctl-install-1&time_ms=1764000000000'

// The handler reads the secret per request, so setting it here, before any request, is enough;
// it is removed again so suites that run later in the same worker see the default.
test('tenjin callback endpoint', function ({ components }) {
  beforeAll(() => {
    process.env.TENJIN_CALLBACK_SECRET = SECRET
  })

  afterAll(async () => {
    delete process.env.TENJIN_CALLBACK_SECRET
    await components.pg.query("DELETE FROM tenjin_callbacks WHERE customer_user_id LIKE 'ctl-%'")
  })

  beforeEach(async () => {
    await components.pg.query("DELETE FROM tenjin_callbacks WHERE customer_user_id LIKE 'ctl-%'")
  })

  async function count() {
    const result = await components.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM tenjin_callbacks WHERE customer_user_id LIKE 'ctl-%'"
    )
    return result.rows[0].n
  }

  it('stores a callback once, however many times it arrives', async () => {
    const first = await components.localFetch.fetch(`/tenjin/callback/${SECRET}?${QUERY}`)
    const retry = await components.localFetch.fetch(`/tenjin/callback/${SECRET}?${QUERY}`)

    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ ok: true })
    expect(retry.status).toBe(200)
    expect(await count()).toBe(1)
  })

  it('accepts the same callback by POST', async () => {
    const r = await components.localFetch.fetch(`/tenjin/callback/${SECRET}?${QUERY}`, {
      method: 'POST',
      body: 'ignored'
    })

    expect(r.status).toBe(200)
    expect(await count()).toBe(1)
  })

  it('answers a wrong secret exactly like an unknown path', async () => {
    const wrong = await components.localFetch.fetch(`/tenjin/callback/wrong?${QUERY}`)
    const unknown = await components.localFetch.fetch(`/no-such-route`)

    expect(wrong.status).toBe(404)
    expect(await wrong.text()).toBe(await unknown.text())
    expect(await count()).toBe(0)
  })

  it('answers 400 to a callback without a kind', async () => {
    const r = await components.localFetch.fetch(`/tenjin/callback/${SECRET}?event=open`)

    expect(r.status).toBe(400)
    expect(await count()).toBe(0)
  })
})

test('tenjin callback endpoint while unconfigured', function ({ components }) {
  it('answers 404 even to a well-formed callback', async () => {
    const r = await components.localFetch.fetch(`/tenjin/callback/${SECRET}?${QUERY}`)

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

  afterAll(async () => {
    delete process.env.ALLOWED_USERS
    await components.pg.query("DELETE FROM tenjin_callbacks WHERE customer_user_id LIKE 'ctl-%'")
    await components.pg.query("DELETE FROM tenjin_suppressions WHERE customer_user_id LIKE 'ctl-%'")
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
    ['POST', '/backoffice/tenjin/flush'],
    ['POST', '/backoffice/tenjin/reports/pull'],
    ['POST', '/backoffice/tenjin/backfill'],
    ['POST', '/backoffice/tenjin/suppressions']
  ])('%s %s without a signed fetch responds 401', async (method, path) => {
    const r = await components.localFetch.fetch(path, { method })

    expect(r.status).toBe(401)
  })

  it('refuses a signer outside ALLOWED_USERS', async () => {
    const r = await signed(outsider, 'GET', '/backoffice/tenjin/status')

    expect(r.status).toBe(403)
  })

  it('reports what is configured and the buffer, without ids', async () => {
    const r = await signed(operator, 'GET', '/backoffice/tenjin/status')
    const body = await r.json()

    expect(r.status).toBe(200)
    expect(body.data.configured).toEqual({ callbacks: false, sink: false, reports: false, alerts: false })
    expect(body.data.buffer).toEqual(expect.objectContaining({ unflushed: expect.any(Number) }))
    expect(body.data.context).toBe('dev-mobile_bff#tenjin')
  })

  it('runs a flush on demand, which skips sending without a sink', async () => {
    const r = await signed(operator, 'POST', '/backoffice/tenjin/flush')

    expect(r.status).toBe(200)
    expect((await r.json()).data).toMatchObject({ skipped: 'sink_not_configured' })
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

  it('refuses a backfill while no sink is configured', async () => {
    const r = await signed(operator, 'POST', '/backoffice/tenjin/backfill', 'uuid,event\nu1,open\n', 'text/csv')

    expect(r.status).toBe(409)
  })

  it("stores a suppression and deletes the person's buffered rows", async () => {
    process.env.TENJIN_CALLBACK_SECRET = SECRET
    try {
      await components.localFetch.fetch(`/tenjin/callback/${SECRET}?${QUERY}`)
    } finally {
      delete process.env.TENJIN_CALLBACK_SECRET
    }

    const r = await signed(
      operator,
      'POST',
      '/backoffice/tenjin/suppressions',
      JSON.stringify({ customer_user_id: 'ctl-user-1', reason: 'manual' })
    )
    const body = await r.json()

    expect(r.status).toBe(201)
    expect(body.data).toMatchObject({ reason: 'manual', deletedBufferRows: 1, forwardedToWarehouse: false })
  })

  it.each([
    [{ reason: 'manual' }, 'customer_user_id or analytics_installation_id is required'],
    [{ customer_user_id: 'x', reason: 'because' }, 'reason must be one of tenjin_request, account_deletion, manual'],
    [{ customer_user_id: 42, reason: 'manual' }, 'identifiers must be non-empty strings of at most 512 chars']
  ])('refuses the suppression %o', async (payload, error) => {
    const r = await signed(operator, 'POST', '/backoffice/tenjin/suppressions', JSON.stringify(payload))

    expect(r.status).toBe(400)
    expect((await r.json()).error).toBe(error)
  })
})

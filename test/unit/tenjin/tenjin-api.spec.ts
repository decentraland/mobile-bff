import { createTenjinApiComponent, TenjinApiError } from '../../../src/adapters/tenjin-api'
import { createConfigJestMockComponent } from '../../mocks/config-mock'

function response(status: number, body: unknown, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: jest.fn().mockResolvedValue(typeof body === 'string' ? body : JSON.stringify(body))
  }
}

// The shape of the spec's "Group by campaign" example, one row per page.
function page(date: string, next?: string) {
  return {
    data: [
      {
        id: `${date},751bed7c`,
        type: 'report',
        attributes: { date, campaign_id: '751bed7c', country: 'US', spend: 376.59000000000003, tracked_installs: 714 }
      }
    ],
    links: { self: 'https://api.tenjin.com/v2/reports/spend?page=1', ...(next ? { next } : {}) },
    meta: { count: 2, per_page: 1 }
  }
}

async function setup(env: Record<string, string> = { TENJIN_API_TOKEN: 'tok', TENJIN_APP_IDS: ' a, b ,' }) {
  const fetch = { fetch: jest.fn() }
  const sleep = jest.fn().mockResolvedValue(undefined)
  const api = await createTenjinApiComponent({ config: createConfigJestMockComponent(env), fetch } as any, { sleep })
  return { api, fetch, sleep }
}

describe('tenjin reporting client', () => {
  it('follows links.next and hands every page to the caller, in order', async () => {
    const { api, fetch } = await setup()
    fetch.fetch
      .mockResolvedValueOnce(response(200, page('2026-11-27', 'https://api.tenjin.com/v2/reports/spend?page=2')))
      .mockResolvedValueOnce(response(200, page('2026-11-28')))
    const pages: unknown[] = []

    const result = await api.reportPages(
      'spend',
      { start_date: '2026-11-27', group_by: 'campaign,country' },
      async (rows, n) => {
        pages.push([n, rows])
      }
    )

    expect(result).toEqual({ pages: 2, rows: 2 })
    expect(pages).toEqual([
      [1, [expect.objectContaining({ date: '2026-11-27', spend: 376.59000000000003 })]],
      [2, [expect.objectContaining({ date: '2026-11-28' })]]
    ])
    const [firstUrl, init] = fetch.fetch.mock.calls[0]
    expect(firstUrl).toBe('https://api.tenjin.com/v2/reports/spend?start_date=2026-11-27&group_by=campaign%2Ccountry')
    expect(init.headers.Authorization).toBe('Bearer tok')
    expect(fetch.fetch.mock.calls[1][0]).toBe('https://api.tenjin.com/v2/reports/spend?page=2')
  })

  it('resolves a relative next link against the API host', async () => {
    const { api, fetch } = await setup()
    fetch.fetch
      .mockResolvedValueOnce(response(200, page('2026-11-27', '/v2/reports/spend?page=2')))
      .mockResolvedValueOnce(response(200, page('2026-11-28')))

    await api.reportPages('spend', {}, async () => undefined)

    expect(fetch.fetch.mock.calls[1][0]).toBe('https://api.tenjin.com/v2/reports/spend?page=2')
  })

  it('refuses to follow a next link to another host, which would carry the token there', async () => {
    const { api, fetch } = await setup()
    fetch.fetch.mockResolvedValueOnce(response(200, page('2026-11-27', 'https://evil.example/steal')))

    await expect(api.reportPages('spend', {}, async () => undefined)).rejects.toThrow(/outside api.tenjin.com/)
    expect(fetch.fetch).toHaveBeenCalledTimes(1)
  })

  it('waits out one 429 for X-Retry-After seconds, then retries the same page', async () => {
    const { api, fetch, sleep } = await setup()
    fetch.fetch
      .mockResolvedValueOnce(response(429, { error: 'Too many requests' }, { 'X-Retry-After': '30' }))
      .mockResolvedValueOnce(response(200, page('2026-11-27')))

    await expect(api.reportPages('spend', {}, async () => undefined)).resolves.toEqual({ pages: 1, rows: 1 })
    expect(sleep).toHaveBeenCalledWith(30_000)
  })

  it('fails on a second 429 in a row', async () => {
    const { api, fetch } = await setup()
    fetch.fetch.mockResolvedValue(response(429, { error: 'Too many requests' }, { 'X-Retry-After': '30' }))

    await expect(api.reportPages('spend', {}, async () => undefined)).rejects.toThrow(
      'Tenjin spend answered 429: Too many requests'
    )
  })

  it.each([
    [401, true],
    [403, true],
    [498, true],
    [400, false],
    [500, false]
  ])("fails on %i with Tenjin's own error text (auth failure: %p)", async (status, isAuthFailure) => {
    const { api, fetch } = await setup()
    fetch.fetch.mockResolvedValue(response(status, { error: 'What went wrong' }))

    const error = await api.reportPages('skan_apple', {}, async () => undefined).catch((e) => e)

    expect(error).toBeInstanceOf(TenjinApiError)
    expect(error.message).toBe(`Tenjin skan_apple answered ${status}: What went wrong`)
    expect(error.isAuthFailure).toBe(isAuthFailure)
    expect(error.message).not.toContain('tok')
  })

  it('reads the configured app ids and is not configured without a token', async () => {
    const configured = await setup()
    expect(configured.api.appIds()).toEqual(['a', 'b'])
    expect(configured.api.isConfigured()).toBe(true)

    const { api, fetch } = await setup({})
    expect(api.isConfigured()).toBe(false)
    await expect(api.reportPages('spend', {}, async () => undefined)).rejects.toThrow(
      'TENJIN_API_TOKEN is not configured'
    )
    expect(fetch.fetch).not.toHaveBeenCalled()
  })
})

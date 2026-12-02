import {
  CALLBACK_MACROS,
  CALLBACK_SPECS,
  addDays,
  buildCallbackUrl,
  callbackName,
  chunk,
  lookbackWindow,
  matchesCallbackSecret,
  normalizeReportRow,
  parseCallbackQuery,
  parseCsv,
  parseExportCsv,
  parseFlag,
  parseMillis,
  planCallbacks,
  reportQuery,
  typedCallbackFields,
  validateReportRange,
  S2SCallback
} from '../../../src/logic/tenjin'

const SECRET = 'a'.repeat(64)

function query(params: Record<string, string>): string {
  return new URLSearchParams(params).toString()
}

const installQuery = {
  v: '1',
  k: 'install',
  event: 'open',
  platform: 'android',
  bundle: 'org.decentraland.godotexplorer',
  cuid: 'user-1',
  iid: 'install-1',
  network: 'Organic',
  organic: '1',
  time_ms: '1764000000000'
}

describe('parseCallbackQuery', () => {
  it('keeps the allow-listed values and reads the identifiers out of them', () => {
    const result = parseCallbackQuery(query(installQuery))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.callback).toMatchObject({
      kind: 'install',
      event: 'open',
      platform: 'android',
      bundleId: 'org.decentraland.godotexplorer',
      customerUserId: 'user-1',
      analyticsInstallationId: 'install-1'
    })
    expect(result.callback.eventTime?.toISOString()).toBe('2025-11-24T16:00:00.000Z')
  })

  it('drops parameters outside the allow-list, so an ad id never reaches storage', () => {
    const result = parseCallbackQuery(query({ ...installQuery, advertising_id: 'AAAA', ip_address: '1.2.3.4' }))

    expect(result.ok && result.callback.params).not.toHaveProperty('advertising_id')
    expect(result.ok && result.callback.params).not.toHaveProperty('ip_address')
  })

  it('stores an unfilled macro or an empty value as null', () => {
    const result = parseCallbackQuery(query({ ...installQuery, campaign: '{{campaign_name_encoded}}', site: '' }))

    expect(result.ok && result.callback.params.campaign).toBeNull()
    expect(result.ok && result.callback.params.site).toBeNull()
  })

  it('treats an unfilled customer user id as missing rather than as an id', () => {
    const result = parseCallbackQuery(query({ ...installQuery, cuid: '{{customer_user_id}}' }))

    expect(result.ok && result.callback.customerUserId).toBeNull()
  })

  it.each([
    [{ ...installQuery, k: 'purchase' }, 'invalid kind'],
    [{ ...installQuery, k: '' }, 'invalid kind'],
    [{ ...installQuery, event: '' }, 'missing event'],
    [{ ...installQuery, event: '{{event}}' }, 'missing event'],
    [{ ...installQuery, event: 'x'.repeat(65) }, 'event too long'],
    [{ ...installQuery, creative: 'x'.repeat(513) }, 'value too long: creative']
  ])('refuses %o (%s)', (params, error) => {
    expect(parseCallbackQuery(query(params as Record<string, string>))).toEqual({ ok: false, error })
  })

  it('refuses a query over 8 KiB', () => {
    const big = Array.from({ length: 40 }, (_, i) => `x${i}=${'y'.repeat(250)}`).join('&')

    expect(parseCallbackQuery(`${query(installQuery)}&${big}`)).toEqual({ ok: false, error: 'query too large' })
  })

  it('keeps the first value of a repeated parameter', () => {
    const result = parseCallbackQuery(`${query(installQuery)}&cuid=someone-else`)

    expect(result.ok && result.callback.customerUserId).toBe('user-1')
  })

  it('gives a retry the same dedupe key, and a different event time a different one', () => {
    const first = parseCallbackQuery(query(installQuery))
    const retry = parseCallbackQuery(query({ ...installQuery, network: 'different-but-same-event' }))
    const later = parseCallbackQuery(query({ ...installQuery, time_ms: '1764000000001' }))

    expect(first.ok && retry.ok && first.callback.dedupeKey === retry.callback.dedupeKey).toBe(true)
    expect(first.ok && later.ok && first.callback.dedupeKey !== later.callback.dedupeKey).toBe(true)
  })

  it('keys a callback without an event time on its whole query', () => {
    const { time_ms, ...noTime } = installQuery
    const a = parseCallbackQuery(query(noTime))
    const sameAgain = parseCallbackQuery(query(noTime))
    const different = parseCallbackQuery(query({ ...noTime, network: 'google' }))

    expect(a.ok && sameAgain.ok && a.callback.dedupeKey === sameAgain.callback.dedupeKey).toBe(true)
    expect(a.ok && different.ok && a.callback.dedupeKey !== different.callback.dedupeKey).toBe(true)
    expect(a.ok && a.callback.eventTime).toBeNull()
  })

  it('keys the same event on the Android and iOS apps apart: both share one bundle id', () => {
    const android = parseCallbackQuery(query(installQuery))
    const ios = parseCallbackQuery(query({ ...installQuery, platform: 'ios' }))

    expect(android.ok && ios.ok && android.callback.dedupeKey !== ios.callback.dedupeKey).toBe(true)
  })
})

describe('typed values', () => {
  it.each([
    ['1764000000000', '2025-11-24T16:00:00.000Z'],
    ['1764000000', '2025-11-24T16:00:00.000Z'],
    ['', null],
    ['abc', null],
    [undefined, null]
  ])('parseMillis(%p) → %p', (value, expected) => {
    expect(parseMillis(value as string)?.toISOString() ?? null).toBe(expected)
  })

  it.each([
    ['1', true],
    ['true', true],
    ['0', false],
    ['FALSE', false],
    ['yes', null],
    [null, null]
  ])('parseFlag(%p) → %p', (value, expected) => {
    expect(parseFlag(value as string)).toBe(expected)
  })

  it('reads every typed field next to the raw ones', () => {
    expect(
      typedCallbackFields({ time_ms: '1764000000000', acquired_ms: null, organic: '1', impression: '0', lat: 'x' })
    ).toEqual({
      event_time: '2025-11-24T16:00:00.000Z',
      acquired_at: null,
      engaged_at: null,
      is_organic: true,
      is_impression: false,
      limit_ad_tracking: null
    })
  })
})

describe('matchesCallbackSecret', () => {
  it('accepts the current and the previous secret', () => {
    const previous = 'b'.repeat(40)
    expect(matchesCallbackSecret(SECRET, [SECRET, undefined])).toBe(true)
    expect(matchesCallbackSecret(previous, [SECRET, previous])).toBe(true)
  })

  it('refuses a wrong secret, and everything when none is configured', () => {
    expect(matchesCallbackSecret('wrong', [SECRET])).toBe(false)
    expect(matchesCallbackSecret('', ['', undefined])).toBe(false)
    expect(matchesCallbackSecret('anything', [])).toBe(false)
  })

  it('treats a configured secret shorter than 32 chars as not configured', () => {
    expect(matchesCallbackSecret('short', ['short'])).toBe(false)
  })
})

describe('callback provisioning', () => {
  it('provisions six callbacks per app: install, reattribution and the four funnel events', () => {
    expect(CALLBACK_SPECS.map((s) => `${s.kind}:${s.event}:${s.action}`)).toEqual([
      'install:open:ping_on_first',
      'reattribution:open:notify_on_reengagement',
      'event:eula_accepted:ping',
      'event:login_success:ping',
      'event:first_move_in_world:ping',
      'event:first_social_action:ping'
    ])
  })

  it('builds a URL with the secret in the path and the macros unencoded', () => {
    const url = buildCallbackUrl('https://mobile-bff.decentraland.zone/', SECRET, 'install')

    expect(url.startsWith(`https://mobile-bff.decentraland.zone/tenjin/callback/${SECRET}?v=1&k=install&`)).toBe(true)
    expect(url).toContain('cuid={{customer_user_id}}')
    expect(url).toContain('iid={{analytics_installation_id}}')
  })

  it('never asks Tenjin for an ad id, an IP, a user agent, a device id, a referrer or a click id', () => {
    const url = buildCallbackUrl('https://x.example', SECRET, 'event')
    for (const denied of [
      'advertising_id',
      'ip_address',
      'user_agent',
      'developer_device_id',
      'imei',
      'oaid',
      '{{device',
      'carrier',
      'referrer',
      'click_id'
    ]) {
      expect(url).not.toContain(denied)
    }
  })

  it('round-trips: what the template asks for is what the parser keeps', () => {
    const filled = buildCallbackUrl('https://x.example', SECRET, 'event').replace(/\{\{[a-z_]+\}\}/g, 'v')
    const result = parseCallbackQuery(new URL(filled).search.slice(1))

    expect(result.ok && Object.keys(result.callback.params).sort()).toEqual(
      ['k', 'v', ...Object.keys(CALLBACK_MACROS)].sort()
    )
  })

  const host = 'mobile-bff.decentraland.zone'
  const baseUrl = `https://${host}`

  it('creates every callback on an app that has none', () => {
    const plan = planCallbacks([], { baseUrl, secret: SECRET })

    expect(plan.map((s) => s.op)).toEqual(['create', 'create', 'create', 'create', 'create', 'create'])
    expect(plan[0].op === 'create' && plan[0].desired).toMatchObject({
      name: `mobile-bff ${host} install`,
      http_method: 'GET',
      active: true,
      first_party: true,
      advertising_id_filter: false,
      user_filter: []
    })
  })

  it('is idempotent: a second run against what the first created changes nothing', () => {
    const created = planCallbacks([], { baseUrl, secret: SECRET }).map((s, i) => ({
      ...(s.op === 'create' ? s.desired : ({} as S2SCallback)),
      id: `id-${i}`
    }))

    expect(planCallbacks(created, { baseUrl, secret: SECRET }).map((s) => s.op)).toEqual(Array(6).fill('unchanged'))
  })

  it('patches a callback that drifted, and says which fields', () => {
    const created = planCallbacks([], { baseUrl, secret: SECRET }).map((s, i) => ({
      ...(s.op === 'create' ? s.desired : ({} as S2SCallback)),
      id: `id-${i}`
    }))
    created[2] = { ...created[2], active: false, url: 'https://old.example' }

    const step = planCallbacks(created, { baseUrl, secret: SECRET })[2]
    expect(step).toMatchObject({ op: 'update', id: 'id-2', changed: ['url', 'active'] })
  })

  it('leaves callbacks for another host alone, so dev and prd can coexist', () => {
    const prd = planCallbacks([], { baseUrl: 'https://mobile-bff.decentraland.org', secret: SECRET }).map((s, i) => ({
      ...(s.op === 'create' ? s.desired : ({} as S2SCallback)),
      id: `prd-${i}`
    }))

    expect(planCallbacks(prd, { baseUrl, secret: SECRET }).every((s) => s.op === 'create')).toBe(true)
    expect(planCallbacks(prd, { baseUrl, secret: SECRET, deactivate: true })).toEqual([])
  })

  it('deactivates only the active callbacks of the given host', () => {
    const existing = planCallbacks([], { baseUrl, secret: SECRET }).map((s, i) => ({
      ...(s.op === 'create' ? s.desired : ({} as S2SCallback)),
      id: `id-${i}`,
      active: i !== 1
    }))

    const plan = planCallbacks(existing, { baseUrl, secret: SECRET, deactivate: true })
    expect(plan.map((s) => s.op === 'deactivate' && s.id)).toEqual(['id-0', 'id-2', 'id-3', 'id-4', 'id-5'])
  })

  it('names event callbacks after the event', () => {
    expect(callbackName(host, CALLBACK_SPECS[3])).toBe(`mobile-bff ${host} event login_success`)
  })
})

describe('report windows and queries', () => {
  it('reads D-n … D-1 and never today', () => {
    expect(lookbackWindow('2026-12-10', 7)).toEqual({ start: '2026-12-03', end: '2026-12-09' })
  })

  it('crosses month and year boundaries', () => {
    expect(lookbackWindow('2026-03-01', 30)).toEqual({ start: '2026-01-30', end: '2026-02-28' })
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
  })

  it.each([
    ['2026-11-26', '2026-11-30', null],
    ['2026-11-30', '2026-11-26', 'from must not be after to'],
    ['2026-11-26', '2026-12-02', 'to must not be in the future'],
    ['2026-13-01', '2026-11-30', 'from and to must be dates as YYYY-MM-DD'],
    ['2026-02-30', '2026-03-01', 'from and to must be dates as YYYY-MM-DD'],
    [undefined, '2026-11-30', 'from and to must be dates as YYYY-MM-DD'],
    ['2026-08-01', '2026-11-30', 'the range must be at most 90 days'],
    ['2026-09-02', '2026-11-30', null]
  ])('validateReportRange(%p, %p) → %p', (from, to, expected) => {
    expect(validateReportRange(from, to, '2026-12-01')).toBe(expected)
  })

  it('asks for spend by campaign and country with the cohort strategy pinned', () => {
    const q = reportQuery('spend', { start: '2026-11-26', end: '2026-11-30' }, ['a', 'b'])

    expect(q).toMatchObject({
      start_date: '2026-11-26',
      end_date: '2026-11-30',
      granularity: 'daily',
      group_by: 'campaign,country',
      cohort_strategy: 'ABSOLUTE',
      omit_blank_rows: 'true',
      app_ids: 'a,b'
    })
    expect(q.metrics.split(',')).toEqual(expect.arrayContaining(['spend', 'tracked_installs', 'tracked_reinstalls']))
  })

  it('includes app in a multi-dimension SKAN group_by, and omits app_ids when none are configured', () => {
    const q = reportQuery('skan_apple', { start: '2026-11-01', end: '2026-11-30' }, [])

    expect(q.group_by).toBe('app,campaign,conversion_value,fidelity_type')
    expect(q).not.toHaveProperty('app_ids')
  })

  it('drops icon URLs from report rows and keeps everything else, nulls included', () => {
    expect(normalizeReportRow({ date: '2026-11-27', spend: null, icon_url: 'x', app_icon_url: 'y' })).toEqual({
      date: '2026-11-27',
      spend: null
    })
  })
})

describe('raw export CSV', () => {
  const header =
    'uuid,event_type,event,created_at,customer_user_id,analytics_installation_id,advertising_id,ip_address,user_agent,device,referrer,ad_network_name'

  it('drops the denied columns and turns empty fields into null', () => {
    const csv = `${header}\nu1,install,open,2026-11-27 20:59:06.000000,c1,i1,AAAA,1.2.3.4,ua,Pixel 7,utm_source=x,Organic\nu2,event,eula_accepted,2026-11-27 21:00:00.000000,,i1,,,,,,Organic\n`
    const result = parseExportCsv(csv)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.export.droppedColumns).toEqual(['advertising_id', 'ip_address', 'user_agent', 'device', 'referrer'])
    expect(result.export.rows).toEqual([
      {
        uuid: 'u1',
        event_type: 'install',
        event: 'open',
        created_at: '2026-11-27 20:59:06.000000',
        customer_user_id: 'c1',
        analytics_installation_id: 'i1',
        ad_network_name: 'Organic'
      },
      {
        uuid: 'u2',
        event_type: 'event',
        event: 'eula_accepted',
        created_at: '2026-11-27 21:00:00.000000',
        customer_user_id: null,
        analytics_installation_id: 'i1',
        ad_network_name: 'Organic'
      }
    ])
  })

  it('refuses a file that is not a raw export, or a row without a uuid or with the wrong width', () => {
    expect(parseExportCsv('')).toEqual({ ok: false, error: 'the file is empty' })
    expect(parseExportCsv('user_id,token\n1,2\n')).toEqual({
      ok: false,
      error: 'not a Tenjin raw export: no uuid column'
    })
    expect(parseExportCsv('uuid,event\n,open\n')).toEqual({ ok: false, error: 'line 2 has no uuid' })
    expect(parseExportCsv('uuid,event\nu1\n')).toEqual({ ok: false, error: 'line 2 has 1 fields, the header has 2' })
  })

  it('parses quotes, doubled quotes, commas and newlines inside quotes, CRLF and a BOM', () => {
    expect(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n"multi\nline",z')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['multi\nline', 'z']
    ])
  })

  it('chunks rows for the warehouse', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
  })
})

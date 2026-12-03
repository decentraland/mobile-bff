import { parseCallbackQuery, ParsedCallback } from '../../../src/logic/tenjin'
import {
  REPORTS_ANONYMOUS_ID,
  callbackMessage,
  pullRunMessage,
  reportRowMessages,
  reportRowProperties
} from '../../../src/logic/tenjin-segment'

function parse(query: string): ParsedCallback {
  const result = parseCallbackQuery(query)
  if ('error' in result) {
    throw new Error(result.error)
  }
  return result.callback
}

const FULL =
  'v=1&k=install&event=open&platform=android&bundle=org.decentraland.godotexplorer&app_version=1.14.0' +
  '&sdk_version=1.16.0&cuid=user-1&iid=install-1&network=Organic&campaign_id=987&tenjin_campaign_id=c-1' +
  '&campaign=Spring%20Launch&site=site-9&creative=video-a&organic=1&impression=0&acquired_ms=1764000000000' +
  '&engaged_ms=1764000000500&time_ms=1764000001000&country=AR&att=3&lat=0'

describe('callbackMessage', () => {
  it('is a track for the person, keyed by the dedupe key, at the event time', () => {
    const callback = parse(FULL)
    const message = callbackMessage(callback, 'dev')

    expect(message).toMatchObject({
      event: 'Tenjin Install',
      messageId: callback.dedupeKey,
      userId: 'user-1',
      anonymousId: 'install-1',
      timestamp: '2025-11-24T16:00:01.000Z'
    })
    expect(message.properties).toEqual({
      schema_version: 1,
      env: 'dev',
      dedupe_key: callback.dedupeKey,
      template_version: '1',
      kind: 'install',
      tenjin_event: 'open',
      platform: 'android',
      bundle_id: 'org.decentraland.godotexplorer',
      app_version: '1.14.0',
      sdk_version: '1.16.0',
      customer_user_id: 'user-1',
      analytics_installation_id: 'install-1',
      ad_network: 'Organic',
      campaign_id: '987',
      tenjin_campaign_id: 'c-1',
      campaign_name: 'Spring Launch',
      site_id: 'site-9',
      creative_name: 'video-a',
      country: 'AR',
      tracking_status: '3',
      event_time: '2025-11-24T16:00:01.000Z',
      acquired_at: '2025-11-24T16:00:00.000Z',
      engaged_at: '2025-11-24T16:00:00.500Z',
      is_organic: true,
      is_impression: false,
      limit_ad_tracking: false
    })
  })

  it.each([
    ['install', 'Tenjin Install'],
    ['reattribution', 'Tenjin Reattribution'],
    ['event', 'Tenjin Event']
  ])('names a %s callback %s', (kind, event) => {
    expect(callbackMessage(parse(`k=${kind}&event=login_success&cuid=u`), 'prd').event).toBe(event)
  })

  it('never sends a property named like a Segment column', () => {
    const properties = callbackMessage(parse(FULL), 'dev').properties
    for (const reserved of ['event', 'id', 'timestamp', 'user_id', 'anonymous_id']) {
      expect(properties).not.toHaveProperty(reserved)
    }
  })

  it('always carries an identifier Segment accepts', () => {
    expect(callbackMessage(parse('k=install&event=open&cuid=u'), 'dev')).toMatchObject({
      userId: 'u',
      anonymousId: null
    })
    expect(callbackMessage(parse('k=install&event=open&iid=i'), 'dev')).toMatchObject({
      userId: null,
      anonymousId: 'i'
    })

    const anonymous = callbackMessage(parse('k=install&event=open'), 'dev')
    expect(anonymous.userId).toBeNull()
    expect(anonymous.anonymousId).toMatch(/^tenjin-[0-9a-f]{64}$/)
  })

  it('has no timestamp when Tenjin gave no event time, so Segment uses the receipt time', () => {
    expect(callbackMessage(parse('k=install&event=open&cuid=u'), 'dev').timestamp).toBeUndefined()
  })
})

describe('report messages', () => {
  const page = {
    report: 'spend' as const,
    pullId: 'pull-1',
    pulledAt: '2026-12-10T01:30:00.000Z',
    window: { start: '2026-12-03', end: '2026-12-09' },
    page: 2,
    env: 'prd',
    rows: [
      { date: '2026-12-09', campaign_id: 'c1', country: 'AR', spend: 12.5, app_icon_url: 'x' },
      { date: '2026-12-08', campaign_id: 'c1', country: 'BR', spend: null }
    ]
  }

  it('sends one anonymous track per row, stable within the pull', () => {
    const messages = reportRowMessages(page)

    expect(messages.map((m) => [m.event, m.messageId, m.anonymousId, m.userId, m.timestamp])).toEqual([
      ['Tenjin Spend Row', 'pull-1:spend:2:0', REPORTS_ANONYMOUS_ID, undefined, '2026-12-10T01:30:00.000Z'],
      ['Tenjin Spend Row', 'pull-1:spend:2:1', REPORTS_ANONYMOUS_ID, undefined, '2026-12-10T01:30:00.000Z']
    ])
    expect(messages[0].properties).toEqual({
      schema_version: 1,
      env: 'prd',
      report: 'spend',
      pull_id: 'pull-1',
      pulled_at: '2026-12-10T01:30:00.000Z',
      window_start: '2026-12-03',
      window_end: '2026-12-09',
      page: 2,
      report_date: '2026-12-09',
      campaign_id: 'c1',
      country: 'AR',
      spend: 12.5
    })
  })

  it('both SKAN reports land in one event, told apart by `report`', () => {
    for (const report of ['skan_apple', 'skan_ad_network'] as const) {
      const [message] = reportRowMessages({ ...page, report })
      expect(message.event).toBe('Tenjin SKAN Row')
      expect(message.properties.report).toBe(report)
    }
  })

  it('renames a row key that would collide instead of dropping it', () => {
    expect(reportRowProperties({ id: 'x', event: 'y', env: 'z', spend: 1 }, ['env'])).toEqual({
      tenjin_id: 'x',
      tenjin_event: 'y',
      tenjin_env: 'z',
      spend: 1
    })
  })

  it('a pull run says whether staging may trust the pull', () => {
    const message = pullRunMessage({
      report: 'spend',
      pullId: 'pull-1',
      trigger: 'scheduled',
      pulledAt: '2026-12-10T01:30:00.000Z',
      finishedAt: '2026-12-10T01:31:00.000Z',
      window: { start: '2026-12-03', end: '2026-12-09' },
      status: 'ok',
      pages: 3,
      rows: 412,
      error: null,
      env: 'prd'
    })

    expect(message).toMatchObject({
      event: 'Tenjin Pull Run',
      messageId: 'pull-1:spend:run',
      anonymousId: REPORTS_ANONYMOUS_ID,
      timestamp: '2026-12-10T01:31:00.000Z',
      properties: { report: 'spend', status: 'ok', rows: 412, window_start: '2026-12-03', window_end: '2026-12-09' }
    })
  })
})

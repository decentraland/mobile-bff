import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * Tenjin attribution and ad spend into the warehouse, through Segment
 * (decentraland/godot-explorer#3403).
 *
 * The pure half: what a Tenjin S2S callback may carry and how it is parsed and keyed, the
 * callbacks this service provisions in Tenjin, and the windows and parameters of the daily report
 * pull. How all of it becomes Segment events is in `tenjin-segment.ts`. Nothing here does I/O.
 */

export const CALLBACK_KINDS = ['install', 'reattribution', 'event'] as const
export type CallbackKind = (typeof CALLBACK_KINDS)[number]

/** The funnel events the 1.x client sends to Tenjin (godot-explorer `lib/src/analytics/metrics.rs`). */
export const FUNNEL_EVENTS = ['eula_accepted', 'login_success', 'first_move_in_world', 'first_social_action'] as const

/** Bumped when the URL template changes shape, so the warehouse can tell old rows from new. */
export const CALLBACK_TEMPLATE_VERSION = '1'

export const MIN_CALLBACK_SECRET_LENGTH = 32
const MAX_VALUE_LENGTH = 512
const MAX_QUERY_BYTES = 8 * 1024
const MAX_EVENT_LENGTH = 64

/**
 * Query parameter → the Tenjin macro that fills it. These are the only values a callback can
 * carry: anything else in the query is dropped before it is sent anywhere.
 *
 * Advertising ids, IP addresses, user agents, device ids, carriers, referrers and click ids are
 * deliberately absent, so they never leave Tenjin. The join to our own data only needs
 * `customer_user_id` (the client sets it to the Segment `user_id`) and, as a fallback,
 * `analytics_installation_id`.
 *
 * `{{campaign_id}}` is the ad network's id (same as `{{remote_campaign_id}}`);
 * `{{tenjin_campaign_id}}` is the one the Reporting API uses, so both are kept.
 */
export const CALLBACK_MACROS = {
  event: '{{event}}',
  platform: '{{platform}}',
  bundle: '{{bundle_id}}',
  app_version: '{{app_version}}',
  sdk_version: '{{sdk_version}}',
  cuid: '{{customer_user_id}}',
  iid: '{{analytics_installation_id}}',
  network: '{{ad_network}}',
  campaign_id: '{{remote_campaign_id}}',
  tenjin_campaign_id: '{{tenjin_campaign_id}}',
  campaign: '{{campaign_name_encoded}}',
  site: '{{site_id_encoded}}',
  creative: '{{creative_name}}',
  organic: '{{is_organic}}',
  impression: '{{is_impression}}',
  acquired_ms: '{{acquired_at_ms}}',
  engaged_ms: '{{engaged_at_ms}}',
  time_ms: '{{time_in_ms}}',
  country: '{{country}}',
  att: '{{tracking_status}}',
  lat: '{{limit_ad_tracking_integer}}'
} as const

export type CallbackParam = 'v' | 'k' | keyof typeof CALLBACK_MACROS
const CALLBACK_PARAMS: ReadonlySet<string> = new Set(['v', 'k', ...Object.keys(CALLBACK_MACROS)])

/** Allow-listed query values as received; empty and unfilled macros are null. */
export type CallbackParams = Partial<Record<CallbackParam, string | null>>

export type ParsedCallback = {
  kind: CallbackKind
  event: string
  platform: string | null
  bundleId: string | null
  customerUserId: string | null
  analyticsInstallationId: string | null
  eventTime: Date | null
  params: CallbackParams
  dedupeKey: string
}

export type CallbackParseResult = { ok: true; callback: ParsedCallback } | { ok: false; error: string }

const UNFILLED_MACRO = /^\{\{.*\}\}$/

function isCallbackKind(value: string | null | undefined): value is CallbackKind {
  return (CALLBACK_KINDS as readonly string[]).includes(value ?? '')
}

/**
 * Parse the query string of a callback (without the leading `?`).
 *
 * Only the allow-listed keys are kept, the first occurrence wins, and a value that is empty or
 * still reads like `{{macro}}` (Tenjin had nothing to fill it with) becomes null. Only a missing
 * or unknown `k` or `event` refuses the callback: every other value is optional, because a
 * callback with a hole in it is still an install that happened.
 */
export function parseCallbackQuery(rawQuery: string): CallbackParseResult {
  if (Buffer.byteLength(rawQuery, 'utf8') > MAX_QUERY_BYTES) {
    return { ok: false, error: 'query too large' }
  }

  const params: CallbackParams = {}
  for (const [key, rawValue] of new URLSearchParams(rawQuery)) {
    if (!CALLBACK_PARAMS.has(key) || key in params) {
      continue
    }
    if (rawValue.length > MAX_VALUE_LENGTH) {
      return { ok: false, error: `value too long: ${key}` }
    }
    const value = rawValue.trim()
    params[key as CallbackParam] = value === '' || UNFILLED_MACRO.test(value) ? null : value
  }

  if (!isCallbackKind(params.k)) {
    return { ok: false, error: 'invalid kind' }
  }
  const event = params.event
  if (!event) {
    return { ok: false, error: 'missing event' }
  }
  if (event.length > MAX_EVENT_LENGTH) {
    return { ok: false, error: 'event too long' }
  }

  return {
    ok: true,
    callback: {
      kind: params.k,
      event,
      platform: params.platform ?? null,
      bundleId: params.bundle ?? null,
      customerUserId: params.cuid ?? null,
      analyticsInstallationId: params.iid ?? null,
      eventTime: parseMillis(params.time_ms),
      params,
      dedupeKey: callbackDedupeKey(params)
    }
  }
}

/**
 * The same event delivered twice gets the same key. No macro carries an event id, so the key is
 * the app, the kind, the event, the install and the device's own event time, which is stable
 * across Tenjin's retries. Without an event time the whole canonical query is hashed instead,
 * which still collapses an exact retry.
 */
export function callbackDedupeKey(params: CallbackParams): string {
  if (params.time_ms) {
    const parts = [params.bundle, params.platform, params.k, params.event, params.iid, params.time_ms]
    return sha256Hex(parts.map((part) => part ?? '').join('|'))
  }
  const canonical = Object.keys(params)
    .sort()
    .map((key) => [key, params[key as CallbackParam] ?? null])
  return sha256Hex('q|' + JSON.stringify(canonical))
}

/**
 * Epoch milliseconds → Date. A value small enough to be seconds is read as seconds, so a macro
 * that changes unit does not land every event in January 1970.
 */
export function parseMillis(value: string | null | undefined): Date | null {
  if (!value || !/^\d+(\.\d+)?$/.test(value)) {
    return null
  }
  const n = Number(value)
  const ms = n < 1e11 ? n * 1000 : n
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? null : date
}

/** `1`/`true` → true, `0`/`false` → false, anything else null. */
export function parseFlag(value: string | null | undefined): boolean | null {
  switch ((value ?? '').toLowerCase()) {
    case '1':
    case 'true':
      return true
    case '0':
    case 'false':
      return false
    default:
      return null
  }
}

/** The typed reading of a callback's time and flag values. */
export function typedCallbackFields(params: CallbackParams) {
  return {
    event_time: parseMillis(params.time_ms)?.toISOString() ?? null,
    acquired_at: parseMillis(params.acquired_ms)?.toISOString() ?? null,
    engaged_at: parseMillis(params.engaged_ms)?.toISOString() ?? null,
    is_organic: parseFlag(params.organic),
    is_impression: parseFlag(params.impression),
    limit_ad_tracking: parseFlag(params.lat)
  }
}

/**
 * Whether the secret in a callback's path is one of the accepted ones. Both sides are hashed
 * first so the comparison is constant-time without leaking the configured secret's length, and
 * a configured secret shorter than the minimum counts as not configured.
 */
export function matchesCallbackSecret(provided: string, accepted: Array<string | undefined>): boolean {
  const providedDigest = sha256(provided)
  let matched = false
  for (const secret of accepted) {
    if (!secret || secret.length < MIN_CALLBACK_SECRET_LENGTH) {
      continue
    }
    if (timingSafeEqual(providedDigest, sha256(secret))) {
      matched = true
    }
  }
  return matched
}

// ---- Callbacks this service provisions in Tenjin ----

export type CallbackAction = 'ping' | 'ping_on_first' | 'notify_on_reengagement'

export type CallbackSpec = { kind: CallbackKind; event: string; action: CallbackAction }

/**
 * Six per Tenjin app (Android and iOS are separate apps). `ping_on_first` and
 * `notify_on_reengagement` only exist for the `open` event; re-engagements also need
 * re-engagement measurement turned on in Tenjin, otherwise that callback never fires.
 */
export const CALLBACK_SPECS: readonly CallbackSpec[] = [
  { kind: 'install', event: 'open', action: 'ping_on_first' },
  { kind: 'reattribution', event: 'open', action: 'notify_on_reengagement' },
  ...FUNNEL_EVENTS.map((event): CallbackSpec => ({ kind: 'event', event, action: 'ping' }))
]

/** Callbacks are named after the host they point at, so dev and prd can coexist on one app. */
export function callbackName(host: string, spec: CallbackSpec): string {
  return spec.kind === 'event' ? `mobile-bff ${host} event ${spec.event}` : `mobile-bff ${host} ${spec.kind}`
}

/** The callback URL Tenjin is given: the secret in the path, then the template's macros, unencoded. */
export function buildCallbackUrl(baseUrl: string, secret: string, kind: CallbackKind): string {
  const base = baseUrl.replace(/\/+$/, '')
  const pairs: Array<[string, string]> = [
    ['v', CALLBACK_TEMPLATE_VERSION],
    ['k', kind],
    ...(Object.entries(CALLBACK_MACROS) as Array<[string, string]>)
  ]
  return `${base}/tenjin/callback/${encodeURIComponent(secret)}?${pairs.map(([k, v]) => `${k}=${v}`).join('&')}`
}

/**
 * Tenjin stores a callback URL with its query parameters sorted by name, so the order they were
 * sent in is not a change: same origin, path and parameters is the same callback.
 */
export function sameCallbackUrl(a: string, b: string): boolean {
  let left: URL
  let right: URL
  try {
    left = new URL(a)
    right = new URL(b)
  } catch {
    return a === b
  }
  const params = (url: URL) =>
    [...url.searchParams.entries()]
      .map(([key, value]) => `${key}=${value}`)
      .sort()
      .join('&')
  return left.origin === right.origin && left.pathname === right.pathname && params(left) === params(right)
}

/** An S2S callback as Tenjin's Campaign Management API describes it. */
export type S2SCallback = {
  id?: string
  name: string
  event: string
  url: string
  http_method: 'GET' | 'POST'
  action: CallbackAction
  active: boolean
  first_party: boolean | null
  advertising_id_filter: boolean
  user_filter: number[]
}

export type CallbackPlanStep =
  | { op: 'create'; desired: S2SCallback }
  | { op: 'update'; id: string; desired: S2SCallback; changed: string[] }
  | { op: 'unchanged'; id: string; desired: S2SCallback }
  | { op: 'deactivate'; id: string; name: string }

/**
 * What a provisioning run has to do on one app: create what is missing, patch what drifted,
 * leave the rest. With `deactivate`, every active callback of ours for that host is switched off
 * instead (the API has no DELETE).
 */
export function planCallbacks(
  existing: S2SCallback[],
  options: { baseUrl: string; secret: string; deactivate?: boolean }
): CallbackPlanStep[] {
  const host = new URL(options.baseUrl).host
  const byName = new Map(existing.filter((c) => c.id).map((c) => [c.name, c]))

  if (options.deactivate) {
    return CALLBACK_SPECS.map((spec) => byName.get(callbackName(host, spec)))
      .filter((c): c is S2SCallback => !!c && c.active)
      .map((c) => ({ op: 'deactivate' as const, id: c.id!, name: c.name }))
  }

  return CALLBACK_SPECS.map((spec): CallbackPlanStep => {
    const desired: S2SCallback = {
      name: callbackName(host, spec),
      event: spec.event,
      url: buildCallbackUrl(options.baseUrl, options.secret, spec.kind),
      // Delivering a callback is a write. Tenjin fills the macros into the URL whatever the method
      // (its docs say nothing about a POST body), so the handler reads the query string either way.
      http_method: 'POST',
      action: spec.action,
      active: true,
      first_party: true,
      advertising_id_filter: false,
      // Empty means every user, organic installs included.
      user_filter: []
    }
    const current = byName.get(desired.name)
    if (!current) {
      return { op: 'create', desired }
    }
    const changed = (Object.keys(desired) as Array<keyof S2SCallback>).filter((key) =>
      key === 'url'
        ? !sameCallbackUrl(current.url, desired.url)
        : key !== 'id' && JSON.stringify(current[key] ?? null) !== JSON.stringify(desired[key])
    )
    return changed.length === 0
      ? { op: 'unchanged', id: current.id!, desired }
      : { op: 'update', id: current.id!, desired, changed }
  })
}

// ---- Daily report pull ----

export const REPORTS = ['spend', 'skan_apple', 'skan_ad_network'] as const
export type ReportName = (typeof REPORTS)[number]

export function isReportName(value: unknown): value is ReportName {
  return typeof value === 'string' && (REPORTS as readonly string[]).includes(value)
}

export const MAX_REPORT_RANGE_DAYS = 90
const REPORT_PAGE_SIZE = '200'

const SPEND_METRICS = [
  'spend',
  'impressions',
  'clicks',
  'installs',
  'tracked_installs',
  'tracked_clicks',
  'tracked_impressions',
  'paid_installs',
  'tracked_reengagements',
  'tracked_reinstalls'
]
const SKAN_METRICS = [
  'conversion_value_count',
  'conversion_value_total',
  'first_download_count',
  'redownload_count',
  'assists'
]

export type DateWindow = { start: string; end: string }

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** The UTC calendar day of an instant, `YYYY-MM-DD`. Tenjin reports in UTC. */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return utcDay(date)
}

/**
 * `HH:MM` (24 h, UTC) → minutes after midnight, or null when it is not a valid time of day. The
 * daily pull's start time is configured this way.
 */
export function parseUtcTimeOfDay(value: string | undefined): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec((value ?? '').trim())
  if (!match) {
    return null
  }
  const hours = Number(match[1])
  const minutes = Number(match[2])
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null
}

/** Minutes after midnight UTC of an instant. */
export function utcMinuteOfDay(date: Date): number {
  return date.getUTCHours() * 60 + date.getUTCMinutes()
}

/** D-n … D-1: today is never pulled, it is incomplete. */
export function lookbackWindow(today: string, days: number): DateWindow {
  return { start: addDays(today, -Math.max(1, days)), end: addDays(today, -1) }
}

function isValidDay(value: unknown): value is string {
  if (typeof value !== 'string' || !DAY_PATTERN.test(value)) {
    return false
  }
  const date = new Date(`${value}T00:00:00Z`)
  // 2026-02-30 parses to March 2nd; only a date that round-trips is a real day.
  return !Number.isNaN(date.getTime()) && utcDay(date) === value
}

/** Validates a manual re-pull range. Returns the reason it is refused, or null. */
export function validateReportRange(from: unknown, to: unknown, today: string): string | null {
  if (!isValidDay(from) || !isValidDay(to)) {
    return 'from and to must be dates as YYYY-MM-DD'
  }
  if (from > to) {
    return 'from must not be after to'
  }
  if (to > today) {
    return 'to must not be in the future'
  }
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1
  if (days > MAX_REPORT_RANGE_DAYS) {
    return `the range must be at most ${MAX_REPORT_RANGE_DAYS} days`
  }
  return null
}

/**
 * Query parameters for one report. `group_by=campaign,country` already returns the channel and
 * the app (with its platform) on every row; `platform` itself is not a group_by value. The
 * cohort strategy is pinned because its default is whatever the token owner picked in the
 * dashboard. A multi-dimension SKAN group_by must include `app`.
 */
export function reportQuery(report: ReportName, window: DateWindow, appIds: string[]): Record<string, string> {
  const common: Record<string, string> = {
    start_date: window.start,
    end_date: window.end,
    granularity: 'daily',
    omit_blank_rows: 'true',
    per_page: REPORT_PAGE_SIZE
  }
  if (appIds.length > 0) {
    common.app_ids = appIds.join(',')
  }
  if (report === 'spend') {
    return { ...common, group_by: 'campaign,country', metrics: SPEND_METRICS.join(','), cohort_strategy: 'ABSOLUTE' }
  }
  return { ...common, group_by: 'app,campaign,conversion_value,fidelity_type', metrics: SKAN_METRICS.join(',') }
}

/** A report row as forwarded: the response's attributes, minus icon URLs nobody analyses. */
export function normalizeReportRow(attributes: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(attributes)) {
    if (!key.endsWith('icon_url')) {
      row[key] = value
    }
  }
  return row
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

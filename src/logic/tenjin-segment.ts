import { SegmentTrack } from './segment'
import { CallbackKind, DateWindow, ParsedCallback, ReportName, normalizeReportRow, typedCallbackFields } from './tenjin'

/**
 * What Tenjin's data looks like in Segment, and so in Snowflake: Segment's warehouse sync makes
 * one table per event name under the source's schema (`Tenjin Install` → `tenjin_install`), one
 * column per property. Nothing here does I/O.
 *
 * - Callbacks carry the person: `userId` is `customer_user_id`, which the 1.x client sets to its
 *   own Segment `user_id`, so a Tenjin install sits next to the app's events for the same user.
 * - Report rows are not about anyone; they share one fixed `anonymousId`.
 *
 * Bump SEGMENT_SCHEMA_VERSION when a property changes meaning, so staging can tell rows apart.
 */

export const SEGMENT_SCHEMA_VERSION = 1

export const CALLBACK_EVENTS: Record<CallbackKind, string> = {
  install: 'Tenjin Install',
  reattribution: 'Tenjin Reattribution',
  event: 'Tenjin Event'
}

export const REPORT_ROW_EVENTS: Record<ReportName, string> = {
  spend: 'Tenjin Spend Row',
  skan_apple: 'Tenjin SKAN Row',
  skan_ad_network: 'Tenjin SKAN Row'
}

export const PULL_RUN_EVENT = 'Tenjin Pull Run'

/** The `anonymousId` of every report row and pull run: they describe campaigns, not people. */
export const REPORTS_ANONYMOUS_ID = 'tenjin-reports'

/**
 * One callback as one `track`. The Tenjin event (`open`, `login_success`…) is `tenjin_event`,
 * because `event` is Segment's own column. `messageId` is the dedupe key, so Tenjin's retries of
 * the same callback collapse in Segment and, failing that, in staging.
 */
export function callbackMessage(callback: ParsedCallback, env: string): SegmentTrack {
  const params = callback.params
  const typed = typedCallbackFields(params)
  return {
    event: CALLBACK_EVENTS[callback.kind],
    messageId: callback.dedupeKey,
    userId: callback.customerUserId,
    // Segment needs one of the two; the 1.x client always sets the customer user id.
    anonymousId: callback.analyticsInstallationId ?? (callback.customerUserId ? null : `tenjin-${callback.dedupeKey}`),
    timestamp: typed.event_time ?? undefined,
    properties: {
      schema_version: SEGMENT_SCHEMA_VERSION,
      env,
      dedupe_key: callback.dedupeKey,
      template_version: params.v ?? null,
      kind: callback.kind,
      tenjin_event: callback.event,
      platform: callback.platform,
      bundle_id: callback.bundleId,
      app_version: params.app_version ?? null,
      sdk_version: params.sdk_version ?? null,
      customer_user_id: callback.customerUserId,
      analytics_installation_id: callback.analyticsInstallationId,
      ad_network: params.network ?? null,
      campaign_id: params.campaign_id ?? null,
      tenjin_campaign_id: params.tenjin_campaign_id ?? null,
      campaign_name: params.campaign ?? null,
      site_id: params.site ?? null,
      creative_name: params.creative ?? null,
      country: params.country ?? null,
      tracking_status: params.att ?? null,
      ...typed
    }
  }
}

export type ReportPage = {
  report: ReportName
  pullId: string
  pulledAt: string
  window: DateWindow
  page: number
  rows: Array<Record<string, unknown>>
  env: string
}

/**
 * Every row of a report page as one `track`. A pull re-reads days it already sent, so staging
 * keeps, per report and day, the rows of the latest pull whose `Tenjin Pull Run` says `ok`.
 * `messageId` is stable within a pull, so a page sent twice by a retry lands once.
 */
export function reportRowMessages(page: ReportPage): SegmentTrack[] {
  const meta = {
    schema_version: SEGMENT_SCHEMA_VERSION,
    env: page.env,
    report: page.report,
    pull_id: page.pullId,
    pulled_at: page.pulledAt,
    window_start: page.window.start,
    window_end: page.window.end,
    page: page.page
  }
  return page.rows.map((row, index) => ({
    event: REPORT_ROW_EVENTS[page.report],
    messageId: `${page.pullId}:${page.report}:${page.page}:${index}`,
    anonymousId: REPORTS_ANONYMOUS_ID,
    timestamp: page.pulledAt,
    properties: { ...reportRowProperties(normalizeReportRow(row), Object.keys(meta)), ...meta }
  }))
}

export type PullRunOutcome = {
  report: ReportName
  pullId: string
  trigger: 'scheduled' | 'manual'
  pulledAt: string
  finishedAt: string
  window: DateWindow
  status: 'ok' | 'failed'
  pages: number
  rows: number
  error: string | null
  env: string
}

/** One per report and pull: what staging checks before trusting that pull's rows. */
export function pullRunMessage(outcome: PullRunOutcome): SegmentTrack {
  return {
    event: PULL_RUN_EVENT,
    messageId: `${outcome.pullId}:${outcome.report}:run`,
    anonymousId: REPORTS_ANONYMOUS_ID,
    timestamp: outcome.finishedAt,
    properties: {
      schema_version: SEGMENT_SCHEMA_VERSION,
      env: outcome.env,
      report: outcome.report,
      pull_id: outcome.pullId,
      trigger: outcome.trigger,
      status: outcome.status,
      window_start: outcome.window.start,
      window_end: outcome.window.end,
      pages: outcome.pages,
      rows: outcome.rows,
      pulled_at: outcome.pulledAt,
      finished_at: outcome.finishedAt,
      error: outcome.error
    }
  }
}

// Columns Segment adds to every event table. A property with one of these names would collide
// with Segment's own column.
const SEGMENT_RESERVED = new Set([
  'id',
  'anonymous_id',
  'user_id',
  'event',
  'event_text',
  'timestamp',
  'original_timestamp',
  'sent_at',
  'received_at',
  'loaded_at',
  'uuid',
  'uuid_ts',
  'context',
  'channel',
  'type',
  'message_id'
])

/**
 * A Tenjin report row as properties: Tenjin's `date` becomes `report_date` (the event's own time
 * is the pull), and a key that would collide with Segment's columns or with the pull's own
 * properties gets a `tenjin_` prefix instead of being lost.
 */
export function reportRowProperties(row: Record<string, unknown>, taken: string[] = []): Record<string, unknown> {
  const blocked = new Set([...SEGMENT_RESERVED, ...taken])
  const properties: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    const name = key === 'date' ? 'report_date' : blocked.has(key) ? `tenjin_${key}` : key
    properties[name] = value
  }
  return properties
}

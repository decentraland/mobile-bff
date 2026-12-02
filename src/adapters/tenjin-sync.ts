import { randomUUID } from 'node:crypto'
import { IBaseComponent } from '@well-known-components/interfaces'
import { AppComponents } from '../types'
import {
  DateWindow,
  REPORTS,
  ReportName,
  lookbackWindow,
  normalizeReportRow,
  reportQuery,
  typedCallbackFields,
  utcDay
} from '../logic/tenjin'
import { BufferedCallback } from './tenjin-db'
import { TenjinApiError } from './tenjin-api'

/**
 * The Tenjin pipeline's background work, in two loops:
 *
 * - **Flush** (every TENJIN_FLUSH_INTERVAL_MS): callbacks buffered in Postgres are claimed in
 *   batches and sent to the warehouse as `callbacks` events, then purged after the retention.
 *   Claims are written into the rows, so replicas never send the same batch, and a send that is
 *   never confirmed returns to the queue when its lease runs out.
 * - **Daily pull** (checked every TENJIN_REPORT_CHECK_INTERVAL_MS): from TENJIN_REPORT_PULL_HOUR_UTC
 *   on, one replica claims the day and re-reads spend (D-7…D-1) and SKAN (D-30…D-1) from Tenjin's
 *   Reporting API, one `report_rows` event per page plus a `pull_run` summary. The warehouse
 *   keeps the latest pull per key, so re-reading a window never double counts.
 *
 * Everything is dormant until configured: no sink token means nothing is sent, no Tenjin token
 * means nothing is pulled. Neither loop ever throws out of its timer.
 */

export type FlushReport = {
  skipped?: 'busy' | 'sink_not_configured'
  reclaimed: number
  batches: number
  sent: number
  failedBatches: number
  suppressionsSent: number
  purged: number
}

export type ReportPullSummary = { window: DateWindow; pages: number; rows: number }

export type PullReport = {
  pullId: string
  trigger: 'scheduled' | 'manual'
  pulledAt: string
  durationMs: number
  reports: Partial<Record<ReportName, ReportPullSummary>>
}

export type ScheduleOutcome = 'disabled' | 'not_due' | 'not_claimed' | 'pulled' | 'failed'

export type PullOptions = { from?: string; to?: string; reports?: ReportName[] }

/** A refusal worded for the operator; its message is safe to return from the backoffice. */
export class TenjinRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TenjinRefusedError'
  }
}

export type ITenjinSyncComponent = IBaseComponent & {
  /** One flush now. Exposed for the backoffice and the tests; overlapping calls are skipped. */
  flush(): Promise<FlushReport>
  /** The daily scheduler's check: claims and runs today's pull when it is due. */
  checkSchedule(now?: Date): Promise<ScheduleOutcome>
  /** A pull outside the daily claim (backoffice re-pull), recorded as its own run. */
  pullNow(options: PullOptions): Promise<PullReport>
  /** Forwards suppressions that have not reached the warehouse yet. Returns how many were sent. */
  sendPendingSuppressions(): Promise<number>
}

const SCHEMA_VERSION = 1
const DAILY_JOB = 'reports'
const MANUAL_JOB = 'reports-manual'
const STALE_CLAIM_MINUTES = 30
const MAX_PULL_ATTEMPTS = 3
const MAX_UNFLUSHED_AGE_DAYS = 30
const BUFFER_STALE_SECONDS = 2 * 60 * 60
const NO_INSTALLS_SECONDS = 12 * 60 * 60

export async function createTenjinSyncComponent({
  config,
  logs,
  metrics,
  tenjinDb,
  tenjinApi,
  dwhEvents,
  tenjinAlerts
}: Pick<
  AppComponents,
  'config' | 'logs' | 'metrics' | 'tenjinDb' | 'tenjinApi' | 'dwhEvents' | 'tenjinAlerts'
>): Promise<ITenjinSyncComponent> {
  const logger = logs.getLogger('tenjin-sync')
  const env = (await config.getString('ENV')) || 'local'
  const flushIntervalMs = (await config.getNumber('TENJIN_FLUSH_INTERVAL_MS')) ?? 600_000
  const batchSize = positiveOr(await config.getNumber('TENJIN_FLUSH_BATCH_SIZE'), 200)
  const maxBatches = positiveOr(await config.getNumber('TENJIN_FLUSH_MAX_BATCHES'), 50)
  const leaseSeconds = positiveOr(await config.getNumber('TENJIN_FLUSH_LEASE_SECONDS'), 300)
  const retentionDays = positiveOr(await config.getNumber('TENJIN_BUFFER_RETENTION_DAYS'), 7)
  const reportCheckIntervalMs = (await config.getNumber('TENJIN_REPORT_CHECK_INTERVAL_MS')) ?? 900_000
  const pullHourUtc = (await config.getNumber('TENJIN_REPORT_PULL_HOUR_UTC')) ?? 3
  const spendLookbackDays = positiveOr(await config.getNumber('TENJIN_SPEND_LOOKBACK_DAYS'), 7)
  const skanLookbackDays = positiveOr(await config.getNumber('TENJIN_SKAN_LOOKBACK_DAYS'), 30)

  let flushTimer: NodeJS.Timeout | undefined
  let reportTimer: NodeJS.Timeout | undefined
  let flushing = false
  let pulling = false

  // ---- Flush ----

  async function flush(): Promise<FlushReport> {
    if (flushing) {
      return { ...emptyFlushReport(), skipped: 'busy' }
    }
    flushing = true
    try {
      return await runFlush()
    } finally {
      flushing = false
    }
  }

  function emptyFlushReport(): FlushReport {
    return { reclaimed: 0, batches: 0, sent: 0, failedBatches: 0, suppressionsSent: 0, purged: 0 }
  }

  async function runFlush(): Promise<FlushReport> {
    const report = emptyFlushReport()

    if (dwhEvents.isConfigured()) {
      report.reclaimed = await tenjinDb.reclaimStaleClaims(leaseSeconds)
      let consecutiveFailures = 0
      for (let i = 0; i < maxBatches; i++) {
        const rows = await tenjinDb.claimBatch(batchSize)
        if (rows.length === 0) {
          break
        }
        try {
          await dwhEvents.send('callbacks', {
            schema_version: SCHEMA_VERSION,
            env,
            batch_id: randomUUID(),
            sent_at: new Date().toISOString(),
            rows: rows.map(toWarehouseRow)
          })
          await tenjinDb.markFlushed(rows.map((row) => row.id))
          report.batches++
          report.sent += rows.length
          metrics.increment('tenjin_flush_rows_total', { result: 'sent' }, rows.length)
          consecutiveFailures = 0
        } catch (error) {
          // The rows stay claimed and return to the queue when the lease runs out. A send that
          // did land but was not marked is sent again later; the warehouse keeps the first row
          // per dedupe_key.
          report.failedBatches++
          metrics.increment('tenjin_flush_rows_total', { result: 'failed' }, rows.length)
          logger.warn('Tenjin flush batch failed', { rows: rows.length, error: (error as Error).message })
          if (++consecutiveFailures >= 2) {
            break
          }
        }
        if (rows.length < batchSize) {
          break
        }
      }
      report.suppressionsSent = await sendPendingSuppressions().catch((error) => {
        logger.warn('Tenjin suppressions not forwarded', { error: (error as Error).message })
        return 0
      })
    } else {
      report.skipped = 'sink_not_configured'
    }

    const purged = await tenjinDb.purge(retentionDays, MAX_UNFLUSHED_AGE_DAYS)
    report.purged = purged.flushed + purged.expired
    if (purged.expired > 0) {
      logger.warn('Tenjin buffer rows expired before they were flushed', { rows: purged.expired })
    }

    await watch()

    if (report.sent > 0 || report.failedBatches > 0 || report.reclaimed > 0) {
      logger.info('Tenjin flush', {
        sent: report.sent,
        batches: report.batches,
        failedBatches: report.failedBatches,
        reclaimed: report.reclaimed,
        purged: report.purged
      })
    }
    return report
  }

  /** What one buffered callback looks like in the warehouse: the raw values and their typed reading. */
  function toWarehouseRow(row: BufferedCallback) {
    return {
      dedupe_key: row.dedupeKey,
      kind: row.kind,
      event: row.event,
      platform: row.platform,
      bundle_id: row.bundleId,
      customer_user_id: row.customerUserId,
      analytics_installation_id: row.analyticsInstallationId,
      received_at: row.receivedAt.toISOString(),
      flush_attempts: row.flushAttempts,
      ...typedCallbackFields(row.params),
      params: row.params
    }
  }

  /** Gauges, and the two silences worth waking someone for. */
  async function watch(): Promise<void> {
    const status = await tenjinDb.bufferStatus()
    metrics.observe('tenjin_buffer_unflushed_rows', {}, status.unflushed)
    metrics.observe('tenjin_buffer_oldest_unflushed_seconds', {}, status.oldestUnflushedSeconds ?? 0)

    if (dwhEvents.isConfigured() && (status.oldestUnflushedSeconds ?? 0) > BUFFER_STALE_SECONDS) {
      await tenjinAlerts.alert(
        'buffer_stale',
        `${status.unflushed} callbacks have waited more than 2 h to reach the warehouse; the generic events API may be down.`
      )
    }

    // Only once installs have ever arrived: before go-live, silence is the normal state.
    const lastInstall = await tenjinDb.lastCallbackAt('install')
    if (lastInstall && Date.now() - lastInstall.getTime() > NO_INSTALLS_SECONDS * 1000) {
      await tenjinAlerts.alert(
        'no_installs',
        'No install callback from Tenjin for 12 h. Check Callback Health in the Tenjin dashboard and that the route answers.'
      )
    }
  }

  async function sendPendingSuppressions(): Promise<number> {
    if (!dwhEvents.isConfigured()) {
      return 0
    }
    const pending = await tenjinDb.unsentSuppressions(100)
    let sent = 0
    for (const suppression of pending) {
      await dwhEvents.send('suppression', {
        schema_version: SCHEMA_VERSION,
        env,
        suppression_id: suppression.id,
        customer_user_id: suppression.customerUserId,
        analytics_installation_id: suppression.analyticsInstallationId,
        reason: suppression.reason,
        created_at: suppression.createdAt.toISOString()
      })
      await tenjinDb.markSuppressionsSent([suppression.id])
      sent++
    }
    return sent
  }

  // ---- Report pull ----

  async function pullReports(
    trigger: PullReport['trigger'],
    options: PullOptions,
    pullId: string,
    today: string
  ): Promise<PullReport> {
    if (!tenjinApi.isConfigured()) {
      throw new TenjinRefusedError('TENJIN_API_TOKEN is not configured')
    }
    if (!dwhEvents.isConfigured()) {
      throw new TenjinRefusedError('ANALYTICS_API_TOKEN is not configured')
    }
    if (pulling) {
      throw new TenjinRefusedError('a report pull is already running')
    }
    pulling = true
    const started = Date.now()
    const pulledAt = new Date(started).toISOString()
    const result: PullReport = { pullId, trigger, pulledAt, durationMs: 0, reports: {} }

    try {
      for (const report of options.reports ?? REPORTS) {
        const window: DateWindow =
          options.from && options.to
            ? { start: options.from, end: options.to }
            : lookbackWindow(today, report === 'spend' ? spendLookbackDays : skanLookbackDays)
        const params = reportQuery(report, window, tenjinApi.appIds())
        try {
          const { pages, rows } = await tenjinApi.reportPages(report, params, async (pageRows, page) => {
            if (pageRows.length === 0) {
              return
            }
            await dwhEvents.send('report_rows', {
              schema_version: SCHEMA_VERSION,
              env,
              report,
              pull_id: pullId,
              pulled_at: pulledAt,
              window,
              params,
              page,
              rows: pageRows.map(normalizeReportRow)
            })
          })
          result.reports[report] = { window, pages, rows }
          metrics.increment('tenjin_report_pulls_total', { report, result: 'ok' })
          metrics.increment('tenjin_report_rows_total', { report }, rows)
        } catch (error) {
          metrics.increment('tenjin_report_pulls_total', { report, result: 'failed' })
          if (error instanceof TenjinApiError && error.isAuthFailure) {
            await tenjinAlerts.alert(
              'api_unauthorized',
              `Tenjin refused the API token (${error.status}). Create a new read-only token and update TENJIN_API_TOKEN.`
            )
          }
          throw error
        }
      }

      result.durationMs = Date.now() - started
      await dwhEvents.send('pull_run', {
        schema_version: SCHEMA_VERSION,
        env,
        pull_id: pullId,
        trigger,
        pulled_at: pulledAt,
        finished_at: new Date().toISOString(),
        duration_ms: result.durationMs,
        reports: result.reports
      })
      logger.info('Tenjin reports pulled', {
        pullId,
        trigger,
        durationMs: result.durationMs,
        rows: JSON.stringify(Object.fromEntries(Object.entries(result.reports).map(([k, v]) => [k, v?.rows ?? 0])))
      })
      return result
    } finally {
      pulling = false
    }
  }

  async function checkSchedule(now: Date = new Date()): Promise<ScheduleOutcome> {
    if (!tenjinApi.isConfigured() || !dwhEvents.isConfigured()) {
      return 'disabled'
    }
    if (now.getUTCHours() < pullHourUtc) {
      return 'not_due'
    }
    const period = utcDay(now)
    const attempt = await tenjinDb.claimJobRun(DAILY_JOB, period, {
      staleAfterMinutes: STALE_CLAIM_MINUTES,
      maxAttempts: MAX_PULL_ATTEMPTS
    })
    if (attempt === null) {
      return 'not_claimed'
    }
    try {
      // Windows are relative to the claimed day, even if the run crosses midnight.
      const report = await pullReports('scheduled', {}, randomUUID(), period)
      await tenjinDb.finishJobRun(DAILY_JOB, period, report)
      return 'pulled'
    } catch (error) {
      const message = (error as Error).message
      const attempts = await tenjinDb.failJobRun(DAILY_JOB, period, message)
      logger.error('Tenjin daily pull failed', { period, attempt: attempts, error: message })
      if (attempts >= MAX_PULL_ATTEMPTS) {
        await tenjinAlerts.alert(
          'pull_failed',
          `The daily report pull for ${period} failed ${attempts} times (last: ${message}). Re-pull it from the backoffice once fixed.`
        )
      }
      return 'failed'
    }
  }

  async function pullNow(options: PullOptions): Promise<PullReport> {
    const pullId = randomUUID()
    // Checked before the run is recorded, so a refusal leaves no failed run behind.
    if (!tenjinApi.isConfigured()) {
      throw new TenjinRefusedError('TENJIN_API_TOKEN is not configured')
    }
    if (!dwhEvents.isConfigured()) {
      throw new TenjinRefusedError('ANALYTICS_API_TOKEN is not configured')
    }
    if (pulling) {
      throw new TenjinRefusedError('a report pull is already running')
    }
    await tenjinDb.claimJobRun(MANUAL_JOB, pullId, { staleAfterMinutes: STALE_CLAIM_MINUTES, maxAttempts: 1 })
    try {
      const report = await pullReports('manual', options, pullId, utcDay(new Date()))
      await tenjinDb.finishJobRun(MANUAL_JOB, pullId, report)
      return report
    } catch (error) {
      await tenjinDb.failJobRun(MANUAL_JOB, pullId, (error as Error).message)
      throw error
    }
  }

  // ---- Lifecycle ----

  async function start() {
    // A non-positive interval disables a loop; the integration tests set both that way and
    // drive flush() and checkSchedule() by hand.
    if (flushIntervalMs > 0) {
      flushTimer = setInterval(async () => {
        try {
          await flush()
        } catch (error) {
          // The buffer is durable: whatever this pass missed is still there for the next one.
          logger.error('Tenjin flush failed', { error: (error as Error).message })
        }
      }, flushIntervalMs)
      flushTimer.unref()
    } else {
      logger.info('Tenjin flush timer disabled', { flushIntervalMs })
    }

    if (reportCheckIntervalMs > 0) {
      reportTimer = setInterval(async () => {
        try {
          await checkSchedule()
        } catch (error) {
          logger.error('Tenjin report schedule check failed', { error: (error as Error).message })
        }
      }, reportCheckIntervalMs)
      reportTimer.unref()
    } else {
      logger.info('Tenjin report timer disabled', { reportCheckIntervalMs })
    }
  }

  async function stop() {
    if (flushTimer) {
      clearInterval(flushTimer)
      flushTimer = undefined
    }
    if (reportTimer) {
      clearInterval(reportTimer)
      reportTimer = undefined
    }
  }

  return { start, stop, flush, checkSchedule, pullNow, sendPendingSuppressions }
}

/** A config number that is absent, empty or non-positive falls back rather than disabling. */
function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

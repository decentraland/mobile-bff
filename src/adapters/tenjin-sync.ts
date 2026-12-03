import { randomUUID } from 'node:crypto'
import { IBaseComponent } from '@well-known-components/interfaces'
import { AppComponents } from '../types'
import {
  DateWindow,
  REPORTS,
  ReportName,
  lookbackWindow,
  parseUtcTimeOfDay,
  reportQuery,
  utcDay,
  utcMinuteOfDay
} from '../logic/tenjin'
import { pullRunMessage, reportRowMessages } from '../logic/tenjin-segment'
import { TenjinApiError } from './tenjin-api'

/**
 * The Tenjin pipeline's background work, on one timer (every TENJIN_CHECK_INTERVAL_MS):
 *
 * - **Daily pull**: from TENJIN_REPORT_PULL_TIME_UTC on, one replica claims the day and re-reads
 *   spend (D-7…D-1) and SKAN (D-30…D-1) from Tenjin's Reporting API, every row as a Segment event
 *   plus one `Tenjin Pull Run` per report. Staging keeps the latest complete pull per day, so
 *   re-reading a window never double counts. The default 01:30 lands the rows in Segment's 03:05
 *   warehouse load, before the 04:00 dbt build.
 * - **Watchdog**: installs that stop arriving for 12 hours raise an alert.
 *
 * Callbacks do not go through here: the handler sends each one to Segment before answering.
 * Everything is dormant until configured, and the timer never throws.
 */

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
  /** The daily scheduler's check: claims and runs today's pull when it is due. */
  checkSchedule(now?: Date): Promise<ScheduleOutcome>
  /** Alerts when installs have stopped arriving. */
  watch(now?: Date): Promise<void>
  /** A pull outside the daily claim (backoffice re-pull), recorded as its own run. */
  pullNow(options: PullOptions): Promise<PullReport>
  /** When the daily pull starts, `HH:MM` UTC. */
  pullTimeUtc(): string
}

const DAILY_JOB = 'reports'
const MANUAL_JOB = 'reports-manual'
const STALE_CLAIM_MINUTES = 30
const MAX_PULL_ATTEMPTS = 3
const NO_INSTALLS_SECONDS = 12 * 60 * 60
const DEFAULT_PULL_TIME_UTC = '01:30'

export async function createTenjinSyncComponent({
  config,
  logs,
  metrics,
  tenjinDb,
  tenjinApi,
  tenjinSegment,
  tenjinAlerts
}: Pick<
  AppComponents,
  'config' | 'logs' | 'metrics' | 'tenjinDb' | 'tenjinApi' | 'tenjinSegment' | 'tenjinAlerts'
>): Promise<ITenjinSyncComponent> {
  const logger = logs.getLogger('tenjin-sync')
  const env = (await config.getString('ENV')) || 'local'
  const checkIntervalMs = (await config.getNumber('TENJIN_CHECK_INTERVAL_MS')) ?? 900_000
  const spendLookbackDays = positiveOr(await config.getNumber('TENJIN_SPEND_LOOKBACK_DAYS'), 7)
  const skanLookbackDays = positiveOr(await config.getNumber('TENJIN_SKAN_LOOKBACK_DAYS'), 30)

  const configuredPullTime = (await config.getString('TENJIN_REPORT_PULL_TIME_UTC')) || DEFAULT_PULL_TIME_UTC
  const validPullTime = parseUtcTimeOfDay(configuredPullTime) !== null
  if (!validPullTime) {
    logger.warn('TENJIN_REPORT_PULL_TIME_UTC is not HH:MM; using the default', {
      value: configuredPullTime,
      default: DEFAULT_PULL_TIME_UTC
    })
  }
  const pullTime = validPullTime ? configuredPullTime.trim() : DEFAULT_PULL_TIME_UTC
  const pullMinute = parseUtcTimeOfDay(pullTime) ?? 90

  let timer: NodeJS.Timeout | undefined
  let pulling = false

  function refusal(): string | null {
    if (!tenjinApi.isConfigured()) {
      return 'TENJIN_API_TOKEN is not configured'
    }
    if (!tenjinSegment.isConfigured()) {
      return 'TENJIN_SEGMENT_WRITE_KEY is not configured'
    }
    return pulling ? 'a report pull is already running' : null
  }

  async function pullReports(
    trigger: PullReport['trigger'],
    options: PullOptions,
    pullId: string,
    today: string
  ): Promise<PullReport> {
    const refused = refusal()
    if (refused) {
      throw new TenjinRefusedError(refused)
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
        const run = { report, pullId, trigger, pulledAt, window, env }
        try {
          const { pages, rows } = await tenjinApi.reportPages(
            report,
            reportQuery(report, window, tenjinApi.appIds()),
            async (pageRows, page) => {
              if (pageRows.length > 0) {
                await tenjinSegment.track(
                  reportRowMessages({ report, pullId, pulledAt, window, page, rows: pageRows, env })
                )
              }
            }
          )
          await tenjinSegment.track([
            pullRunMessage({ ...run, finishedAt: new Date().toISOString(), status: 'ok', pages, rows, error: null })
          ])
          result.reports[report] = { window, pages, rows }
          metrics.increment('tenjin_report_pulls_total', { report, result: 'ok' })
          metrics.increment('tenjin_report_rows_total', { report }, rows)
        } catch (error) {
          metrics.increment('tenjin_report_pulls_total', { report, result: 'failed' })
          // Best effort: tells staging not to trust this pull's partial rows. If Segment itself is
          // what failed, this fails too, and the missing run says the same thing.
          await tenjinSegment
            .track([
              pullRunMessage({
                ...run,
                finishedAt: new Date().toISOString(),
                status: 'failed',
                pages: 0,
                rows: 0,
                error: (error as Error).message.slice(0, 500)
              })
            ])
            .catch(() => undefined)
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
    if (!tenjinApi.isConfigured() || !tenjinSegment.isConfigured()) {
      return 'disabled'
    }
    if (utcMinuteOfDay(now) < pullMinute) {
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

  async function watch(now: Date = new Date()): Promise<void> {
    // Only once installs have ever arrived: before go-live, silence is the normal state.
    const lastInstall = await tenjinDb.lastCallbackAt('install')
    if (lastInstall && now.getTime() - lastInstall.getTime() > NO_INSTALLS_SECONDS * 1000) {
      await tenjinAlerts.alert(
        'no_installs',
        'No install callback from Tenjin for 12 h. Check Callback Health in the Tenjin dashboard and that the route answers.'
      )
    }
  }

  async function pullNow(options: PullOptions): Promise<PullReport> {
    const pullId = randomUUID()
    // Checked before the run is recorded, so a refusal leaves no failed run behind.
    const refused = refusal()
    if (refused) {
      throw new TenjinRefusedError(refused)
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

  async function tick() {
    try {
      await checkSchedule()
    } catch (error) {
      logger.error('Tenjin report schedule check failed', { error: (error as Error).message })
    }
    try {
      await watch()
    } catch (error) {
      logger.error('Tenjin watchdog failed', { error: (error as Error).message })
    }
  }

  async function start() {
    // A non-positive interval disables the timer; the integration tests set it that way and
    // drive checkSchedule() and watch() by hand.
    if (checkIntervalMs > 0) {
      timer = setInterval(tick, checkIntervalMs)
      timer.unref()
    } else {
      logger.info('Tenjin timer disabled', { checkIntervalMs })
    }
  }

  async function stop() {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  return { start, stop, checkSchedule, watch, pullNow, pullTimeUtc: () => pullTime }
}

/** A config number that is absent, empty or non-positive falls back rather than disabling. */
function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

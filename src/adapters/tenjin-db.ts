import SQL from 'sql-template-strings'
import { AppComponents } from '../types'
import { CallbackKind } from '../logic/tenjin'

/**
 * What the Tenjin pipeline keeps in Postgres. No callback and no user id: callbacks go straight to
 * Segment. Only two things need to outlive a process:
 *
 * - **Job runs**: the "once a day" claim of the report pull, so two replicas (a rolling deploy
 *   always overlaps two) pull once, and a failed day is retried a bounded number of times.
 * - **Heartbeats**: when the last callback of each kind arrived, per platform, so "no installs
 *   for 12 hours" can be noticed even across a deploy that broke the route.
 */

export type JobRun = {
  job: string
  period: string
  claimedAt: string
  finishedAt: string | null
  attempts: number
  lastError: string | null
  report: unknown
}

export type CallbackHeartbeat = { kind: string; platform: string; lastReceivedAt: string }

export type ITenjinDbComponent = {
  /** Records that a callback of this kind and platform has just been forwarded. */
  recordCallback(kind: CallbackKind, platform: string | null): Promise<void>
  callbackHeartbeats(): Promise<CallbackHeartbeat[]>
  /** The latest callback of a kind on any platform, or null if none ever arrived. */
  lastCallbackAt(kind: CallbackKind): Promise<Date | null>
  /**
   * Claims a scheduled run. Returns the attempt number when this caller owns it, or null when
   * it is finished, out of attempts, or claimed by someone else less than `staleAfterMinutes` ago.
   */
  claimJobRun(
    job: string,
    period: string,
    options: { staleAfterMinutes: number; maxAttempts: number }
  ): Promise<number | null>
  finishJobRun(job: string, period: string, report: unknown): Promise<void>
  /** Records a failed attempt and returns how many attempts the run has used. */
  failJobRun(job: string, period: string, error: string): Promise<number>
  recentJobRuns(limit: number): Promise<JobRun[]>
}

function iso(value: Date | string | null): string | null {
  if (value === null) {
    return null
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

export async function createTenjinDbComponent({ pg }: Pick<AppComponents, 'pg'>): Promise<ITenjinDbComponent> {
  async function recordCallback(kind: CallbackKind, platform: string | null): Promise<void> {
    // Tenjin sends `android` / `ios`; anything else is folded so the key space stays tiny.
    const key = platform === 'android' || platform === 'ios' ? platform : 'other'
    await pg.query(SQL`
      INSERT INTO tenjin_callback_heartbeats (kind, platform, last_received_at)
      VALUES (${kind}, ${key}, now())
      ON CONFLICT (kind, platform) DO UPDATE SET last_received_at = now()
    `)
  }

  async function callbackHeartbeats(): Promise<CallbackHeartbeat[]> {
    const result = await pg.query<{ kind: string; platform: string; last_received_at: Date }>(SQL`
      SELECT kind, platform, last_received_at FROM tenjin_callback_heartbeats ORDER BY kind, platform
    `)
    return result.rows.map((r) => ({ kind: r.kind, platform: r.platform, lastReceivedAt: iso(r.last_received_at)! }))
  }

  async function lastCallbackAt(kind: CallbackKind): Promise<Date | null> {
    const result = await pg.query<{ last: Date | null }>(SQL`
      SELECT max(last_received_at) AS last FROM tenjin_callback_heartbeats WHERE kind = ${kind}
    `)
    return result.rows[0]?.last ?? null
  }

  async function claimJobRun(
    job: string,
    period: string,
    options: { staleAfterMinutes: number; maxAttempts: number }
  ): Promise<number | null> {
    const result = await pg.query<{ attempts: number }>(SQL`
      INSERT INTO tenjin_job_runs (job, period, claimed_at) VALUES (${job}, ${period}, now())
      ON CONFLICT (job, period) DO UPDATE
        SET claimed_at = now(), attempts = tenjin_job_runs.attempts + 1, last_error = NULL
        WHERE tenjin_job_runs.finished_at IS NULL
          AND tenjin_job_runs.claimed_at < now() - (${options.staleAfterMinutes}::int * interval '1 minute')
          AND tenjin_job_runs.attempts < ${options.maxAttempts}::int
      RETURNING attempts
    `)
    return result.rows[0]?.attempts ?? null
  }

  async function finishJobRun(job: string, period: string, report: unknown): Promise<void> {
    await pg.query(SQL`
      UPDATE tenjin_job_runs
      SET finished_at = now(), last_error = NULL, report = ${JSON.stringify(report)}::jsonb
      WHERE job = ${job} AND period = ${period}
    `)
  }

  async function failJobRun(job: string, period: string, error: string): Promise<number> {
    const result = await pg.query<{ attempts: number }>(SQL`
      UPDATE tenjin_job_runs SET last_error = ${error.slice(0, 500)}
      WHERE job = ${job} AND period = ${period}
      RETURNING attempts
    `)
    return result.rows[0]?.attempts ?? 0
  }

  async function recentJobRuns(limit: number): Promise<JobRun[]> {
    const result = await pg.query<{
      job: string
      period: string
      claimed_at: Date
      finished_at: Date | null
      attempts: number
      last_error: string | null
      report: unknown
    }>(SQL`
      SELECT job, period, claimed_at, finished_at, attempts, last_error, report
      FROM tenjin_job_runs
      ORDER BY claimed_at DESC
      LIMIT ${limit}
    `)
    return result.rows.map((r) => ({
      job: r.job,
      period: r.period,
      claimedAt: iso(r.claimed_at)!,
      finishedAt: iso(r.finished_at),
      attempts: r.attempts,
      lastError: r.last_error,
      report: r.report
    }))
  }

  return {
    recordCallback,
    callbackHeartbeats,
    lastCallbackAt,
    claimJobRun,
    finishJobRun,
    failJobRun,
    recentJobRuns
  }
}

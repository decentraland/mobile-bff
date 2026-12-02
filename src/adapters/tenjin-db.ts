import SQL from 'sql-template-strings'
import { AppComponents } from '../types'
import { CallbackKind, CallbackParams, ParsedCallback } from '../logic/tenjin'

export type CallbackInsertResult = 'stored' | 'duplicate' | 'suppressed'

export type BufferedCallback = {
  id: string
  dedupeKey: string
  kind: CallbackKind
  event: string
  platform: string | null
  bundleId: string | null
  customerUserId: string | null
  analyticsInstallationId: string | null
  eventTime: Date | null
  params: CallbackParams
  receivedAt: Date
  flushAttempts: number
}

export type BufferStatus = {
  unflushed: number
  claimed: number
  flushedRetained: number
  oldestUnflushedSeconds: number | null
  /** Per kind and platform: the latest callback and how many arrived in the last 24 hours. */
  byKind: Array<{ kind: string; platform: string | null; lastReceivedAt: string; last24h: number }>
}

export type JobRun = {
  job: string
  period: string
  claimedAt: string
  finishedAt: string | null
  attempts: number
  lastError: string | null
  report: unknown
}

export type SuppressionReason = 'tenjin_request' | 'account_deletion' | 'manual'

export type Suppression = {
  id: string
  customerUserId: string | null
  analyticsInstallationId: string | null
  reason: SuppressionReason
  createdAt: Date
}

export type ITenjinDbComponent = {
  /** Idempotent: a retry of the same callback, or one for a suppressed person, stores nothing. */
  insertCallback(callback: ParsedCallback): Promise<CallbackInsertResult>
  /** Claimed rows older than the lease go back to the queue; their send was never confirmed. */
  reclaimStaleClaims(leaseSeconds: number): Promise<number>
  /** Claims up to `limit` unflushed rows, oldest first, safely across replicas. */
  claimBatch(limit: number): Promise<BufferedCallback[]>
  markFlushed(ids: string[]): Promise<void>
  /**
   * Deletes flushed rows past the retention, and any row older than `maxAgeDays` whether it was
   * flushed or not, so a sink that never comes back cannot make the buffer a second warehouse.
   */
  purge(retentionDays: number, maxAgeDays: number): Promise<{ flushed: number; expired: number }>
  bufferStatus(): Promise<BufferStatus>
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
  /** Stores the request and deletes the person's rows from the buffer, in one transaction. */
  addSuppression(input: {
    customerUserId: string | null
    analyticsInstallationId: string | null
    reason: SuppressionReason
    requestedBy: string
  }): Promise<{ suppression: Suppression; deletedRows: number }>
  unsentSuppressions(limit: number): Promise<Suppression[]>
  markSuppressionsSent(ids: string[]): Promise<void>
}

type CallbackRow = {
  id: string
  dedupe_key: string
  kind: CallbackKind
  event: string
  platform: string | null
  bundle_id: string | null
  customer_user_id: string | null
  analytics_installation_id: string | null
  event_time: Date | null
  params: CallbackParams
  received_at: Date
  flush_attempts: number
}

type SuppressionRow = {
  id: string
  customer_user_id: string | null
  analytics_installation_id: string | null
  reason: SuppressionReason
  created_at: Date
}

function toBufferedCallback(row: CallbackRow): BufferedCallback {
  return {
    id: row.id,
    dedupeKey: row.dedupe_key,
    kind: row.kind,
    event: row.event,
    platform: row.platform,
    bundleId: row.bundle_id,
    customerUserId: row.customer_user_id,
    analyticsInstallationId: row.analytics_installation_id,
    eventTime: row.event_time,
    params: row.params,
    receivedAt: row.received_at,
    flushAttempts: row.flush_attempts
  }
}

function toSuppression(row: SuppressionRow): Suppression {
  return {
    id: row.id,
    customerUserId: row.customer_user_id,
    analyticsInstallationId: row.analytics_installation_id,
    reason: row.reason,
    createdAt: row.created_at
  }
}

function iso(value: Date | string | null): string | null {
  if (value === null) {
    return null
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

export async function createTenjinDbComponent({ pg }: Pick<AppComponents, 'pg'>): Promise<ITenjinDbComponent> {
  async function insertCallback(callback: ParsedCallback): Promise<CallbackInsertResult> {
    // One statement, so the handler costs one round trip: the suppression check, the insert and
    // the duplicate check (ON CONFLICT) all happen inside it.
    const result = await pg.query<{ suppressed: boolean; inserted: boolean }>(SQL`
      WITH suppressed AS (
        SELECT 1
        FROM tenjin_suppressions s
        WHERE (s.customer_user_id IS NOT NULL AND s.customer_user_id = ${callback.customerUserId}::text)
           OR (s.analytics_installation_id IS NOT NULL
               AND s.analytics_installation_id = ${callback.analyticsInstallationId}::text)
        LIMIT 1
      ), inserted AS (
        INSERT INTO tenjin_callbacks (
          dedupe_key, kind, event, platform, bundle_id, customer_user_id,
          analytics_installation_id, event_time, params
        )
        SELECT ${callback.dedupeKey}::text, ${callback.kind}::text, ${callback.event}::text,
               ${callback.platform}::text, ${callback.bundleId}::text, ${callback.customerUserId}::text,
               ${callback.analyticsInstallationId}::text, ${callback.eventTime}::timestamptz,
               ${JSON.stringify(callback.params)}::jsonb
        WHERE NOT EXISTS (SELECT 1 FROM suppressed)
        ON CONFLICT (dedupe_key) DO NOTHING
        RETURNING 1
      )
      SELECT EXISTS (SELECT 1 FROM suppressed) AS suppressed, EXISTS (SELECT 1 FROM inserted) AS inserted
    `)
    const { suppressed, inserted } = result.rows[0]
    if (suppressed) {
      return 'suppressed'
    }
    return inserted ? 'stored' : 'duplicate'
  }

  async function reclaimStaleClaims(leaseSeconds: number): Promise<number> {
    const result = await pg.query(SQL`
      UPDATE tenjin_callbacks
      SET claimed_at = NULL
      WHERE flushed_at IS NULL
        AND claimed_at IS NOT NULL
        AND claimed_at < now() - (${leaseSeconds}::int * interval '1 second')
    `)
    return result.rowCount ?? 0
  }

  async function claimBatch(limit: number): Promise<BufferedCallback[]> {
    // The row lock dies with this statement's transaction and the send happens after it, so the
    // claim has to be written into the row (claimed_at) to keep a second replica off the batch.
    // Ordered by (received_at, id) so a batch is deterministic, not whatever the heap returns.
    const result = await pg.query<CallbackRow>(SQL`
      WITH claimed AS (
        SELECT id
        FROM tenjin_callbacks
        WHERE flushed_at IS NULL AND claimed_at IS NULL
        ORDER BY received_at, id
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      ), taken AS (
        UPDATE tenjin_callbacks c
        SET claimed_at = now(), flush_attempts = c.flush_attempts + 1
        FROM claimed
        WHERE c.id = claimed.id
        RETURNING c.id, c.dedupe_key, c.kind, c.event, c.platform, c.bundle_id, c.customer_user_id,
                  c.analytics_installation_id, c.event_time, c.params, c.received_at, c.flush_attempts
      )
      -- RETURNING has no order, and sorting in JS would compare Dates at millisecond precision
      -- where Postgres keeps microseconds; so the order is taken here.
      SELECT * FROM taken ORDER BY received_at, id
    `)
    return result.rows.map(toBufferedCallback)
  }

  async function markFlushed(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return
    }
    await pg.query(SQL`
      UPDATE tenjin_callbacks SET flushed_at = now() WHERE id = ANY(${ids}::uuid[])
    `)
  }

  async function purge(retentionDays: number, maxAgeDays: number): Promise<{ flushed: number; expired: number }> {
    const flushed = await pg.query(SQL`
      DELETE FROM tenjin_callbacks
      WHERE flushed_at IS NOT NULL AND flushed_at < now() - (${retentionDays}::int * interval '1 day')
    `)
    const expired = await pg.query(SQL`
      DELETE FROM tenjin_callbacks
      WHERE received_at < now() - (${maxAgeDays}::int * interval '1 day')
    `)
    return { flushed: flushed.rowCount ?? 0, expired: expired.rowCount ?? 0 }
  }

  async function bufferStatus(): Promise<BufferStatus> {
    const totals = await pg.query<{
      unflushed: string
      claimed: string
      flushed_retained: string
      oldest_unflushed_seconds: string | null
    }>(SQL`
      SELECT
        count(*) FILTER (WHERE flushed_at IS NULL) AS unflushed,
        count(*) FILTER (WHERE flushed_at IS NULL AND claimed_at IS NOT NULL) AS claimed,
        count(*) FILTER (WHERE flushed_at IS NOT NULL) AS flushed_retained,
        EXTRACT(EPOCH FROM now() - min(received_at) FILTER (WHERE flushed_at IS NULL)) AS oldest_unflushed_seconds
      FROM tenjin_callbacks
    `)
    const byKind = await pg.query<{
      kind: string
      platform: string | null
      last_received_at: Date
      last_24h: string
    }>(SQL`
      SELECT kind, platform, max(received_at) AS last_received_at,
             count(*) FILTER (WHERE received_at > now() - interval '24 hours') AS last_24h
      FROM tenjin_callbacks
      GROUP BY kind, platform
      ORDER BY kind, platform
    `)
    const row = totals.rows[0]
    return {
      unflushed: Number(row.unflushed),
      claimed: Number(row.claimed),
      flushedRetained: Number(row.flushed_retained),
      oldestUnflushedSeconds:
        row.oldest_unflushed_seconds === null ? null : Math.round(Number(row.oldest_unflushed_seconds)),
      byKind: byKind.rows.map((r) => ({
        kind: r.kind,
        platform: r.platform,
        lastReceivedAt: iso(r.last_received_at)!,
        last24h: Number(r.last_24h)
      }))
    }
  }

  async function lastCallbackAt(kind: CallbackKind): Promise<Date | null> {
    const result = await pg.query<{ last: Date | null }>(SQL`
      SELECT max(received_at) AS last FROM tenjin_callbacks WHERE kind = ${kind}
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

  async function addSuppression(input: {
    customerUserId: string | null
    analyticsInstallationId: string | null
    reason: SuppressionReason
    requestedBy: string
  }): Promise<{ suppression: Suppression; deletedRows: number }> {
    const client = await pg.getPool().connect()
    try {
      await client.query('BEGIN')
      const inserted = await client.query<SuppressionRow>(
        `INSERT INTO tenjin_suppressions (customer_user_id, analytics_installation_id, reason, requested_by)
         VALUES ($1, $2, $3, $4)
         RETURNING id, customer_user_id, analytics_installation_id, reason, created_at`,
        [input.customerUserId, input.analyticsInstallationId, input.reason, input.requestedBy]
      )
      const deleted = await client.query(
        `DELETE FROM tenjin_callbacks
         WHERE ($1::text IS NOT NULL AND customer_user_id = $1::text)
            OR ($2::text IS NOT NULL AND analytics_installation_id = $2::text)`,
        [input.customerUserId, input.analyticsInstallationId]
      )
      await client.query('COMMIT')
      return { suppression: toSuppression(inserted.rows[0]), deletedRows: deleted.rowCount ?? 0 }
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  async function unsentSuppressions(limit: number): Promise<Suppression[]> {
    const result = await pg.query<SuppressionRow>(SQL`
      SELECT id, customer_user_id, analytics_installation_id, reason, created_at
      FROM tenjin_suppressions
      WHERE sent_at IS NULL
      ORDER BY created_at
      LIMIT ${limit}
    `)
    return result.rows.map(toSuppression)
  }

  async function markSuppressionsSent(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return
    }
    await pg.query(SQL`UPDATE tenjin_suppressions SET sent_at = now() WHERE id = ANY(${ids}::uuid[])`)
  }

  return {
    insertCallback,
    reclaimStaleClaims,
    claimBatch,
    markFlushed,
    purge,
    bufferStatus,
    lastCallbackAt,
    claimJobRun,
    finishJobRun,
    failJobRun,
    recentJobRuns,
    addSuppression,
    unsentSuppressions,
    markSuppressionsSent
  }
}

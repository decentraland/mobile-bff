import { createDotEnvConfigComponent } from '@well-known-components/env-config-provider'
import { createLogComponent } from '@well-known-components/logger'
import { createMetricsComponent } from '@well-known-components/metrics'
import { IPgComponent } from '@well-known-components/pg-component'
import { metricDeclarations } from '../../src/metrics'
import { startPgWithMigrations } from '../utils/pg'
import { createTenjinDbComponent, ITenjinDbComponent } from '../../src/adapters/tenjin-db'
import { parseCallbackQuery, ParsedCallback } from '../../src/logic/tenjin'

const runDbTests = process.env.CI === 'true' || process.env.RUN_DB_TESTS === 'true'

export function callback(overrides: Record<string, string> = {}): ParsedCallback {
  const params = {
    v: '1',
    k: 'install',
    event: 'open',
    platform: 'android',
    bundle: 'org.decentraland.godotexplorer',
    cuid: 'user-1',
    iid: 'install-1',
    time_ms: '1764000000000',
    ...overrides
  }
  const result = parseCallbackQuery(new URLSearchParams(params).toString())
  if ('error' in result) {
    throw new Error(result.error)
  }
  return result.callback
}

;(runDbTests ? describe : describe.skip)('tenjin db', () => {
  let pg: IPgComponent
  let db: ITenjinDbComponent

  beforeAll(async () => {
    process.env.PG_COMPONENT_PSQL_DATABASE = 'mobile_test'
    const config = await createDotEnvConfigComponent({ path: ['.env.default', '.env'] })
    const metrics = await createMetricsComponent(metricDeclarations, { config })
    const logs = await createLogComponent({ metrics })
    pg = await startPgWithMigrations({ logs, config, metrics })
    db = await createTenjinDbComponent({ pg })
  })

  async function clean() {
    await pg.query('DELETE FROM tenjin_callbacks')
    await pg.query('DELETE FROM tenjin_job_runs')
    await pg.query('DELETE FROM tenjin_suppressions')
  }

  beforeEach(clean)

  afterAll(async () => {
    if (pg) {
      await clean()
      await pg.stop()
    }
  })

  describe('insertCallback', () => {
    it('stores a callback once, however many times Tenjin retries it', async () => {
      expect(await db.insertCallback(callback())).toBe('stored')
      expect(await db.insertCallback(callback())).toBe('duplicate')

      const rows = await pg.query('SELECT kind, event, customer_user_id, event_time, params FROM tenjin_callbacks')
      expect(rows.rows).toHaveLength(1)
      expect(rows.rows[0]).toMatchObject({ kind: 'install', event: 'open', customer_user_id: 'user-1' })
      expect(rows.rows[0].event_time.toISOString()).toBe('2025-11-24T16:00:00.000Z')
      expect(rows.rows[0].params).toMatchObject({ cuid: 'user-1', iid: 'install-1' })
    })

    it('two retries arriving at the same instant still store one row', async () => {
      const results = await Promise.all([db.insertCallback(callback()), db.insertCallback(callback())])

      expect(results.sort()).toEqual(['duplicate', 'stored'])
    })

    it('stores nothing for a suppressed person, by either identifier', async () => {
      await db.addSuppression({
        customerUserId: 'user-1',
        analyticsInstallationId: null,
        reason: 'manual',
        requestedBy: '0xabc'
      })
      await db.addSuppression({
        customerUserId: null,
        analyticsInstallationId: 'install-9',
        reason: 'manual',
        requestedBy: '0xabc'
      })

      expect(await db.insertCallback(callback())).toBe('suppressed')
      expect(await db.insertCallback(callback({ cuid: 'user-9', iid: 'install-9' }))).toBe('suppressed')
      expect(await db.insertCallback(callback({ cuid: 'user-2', iid: 'install-2' }))).toBe('stored')
    })

    it('stores a callback without identifiers (a hole is still an event that happened)', async () => {
      expect(await db.insertCallback(callback({ cuid: '', iid: '{{analytics_installation_id}}' }))).toBe('stored')
    })
  })

  describe('flush claims', () => {
    async function seed(n: number) {
      for (let i = 0; i < n; i++) {
        await db.insertCallback(callback({ iid: `install-${i}`, time_ms: String(1764000000000 + i) }))
      }
    }

    it('two replicas claiming at once get disjoint batches', async () => {
      await seed(30)

      const [a, b] = await Promise.all([db.claimBatch(20), db.claimBatch(20)])

      const ids = [...a, ...b].map((r) => r.id)
      expect(ids).toHaveLength(30)
      expect(new Set(ids).size).toBe(30)
    })

    it('claims oldest first and counts the attempt', async () => {
      await seed(3)

      const batch = await db.claimBatch(2)

      expect(batch.map((r) => r.analyticsInstallationId)).toEqual(['install-0', 'install-1'])
      expect(batch.every((r) => r.flushAttempts === 1)).toBe(true)
    })

    it('a claimed row is not claimed again until its lease runs out', async () => {
      await seed(1)
      await db.claimBatch(10)

      expect(await db.claimBatch(10)).toEqual([])
      expect(await db.reclaimStaleClaims(300)).toBe(0)

      await pg.query("UPDATE tenjin_callbacks SET claimed_at = now() - interval '10 minutes'")
      expect(await db.reclaimStaleClaims(300)).toBe(1)
      const again = await db.claimBatch(10)
      expect(again).toHaveLength(1)
      expect(again[0].flushAttempts).toBe(2)
    })

    it('a flushed row is never claimed again and is purged after the retention', async () => {
      await seed(2)
      const batch = await db.claimBatch(10)
      await db.markFlushed(batch.map((r) => r.id))

      expect(await db.claimBatch(10)).toEqual([])
      expect(await db.purge(7, 30)).toEqual({ flushed: 0, expired: 0 })

      await pg.query("UPDATE tenjin_callbacks SET flushed_at = now() - interval '8 days'")
      expect(await db.purge(7, 30)).toEqual({ flushed: 2, expired: 0 })
    })

    it('expires rows that were never flushed after the maximum age', async () => {
      await seed(1)
      await pg.query("UPDATE tenjin_callbacks SET received_at = now() - interval '31 days'")

      expect(await db.purge(7, 30)).toEqual({ flushed: 0, expired: 1 })
    })
  })

  it('reports the buffer without any user id', async () => {
    await db.insertCallback(callback())
    await db.insertCallback(callback({ k: 'event', event: 'eula_accepted', platform: 'ios' }))
    await db.claimBatch(1)

    const status = await db.bufferStatus()

    expect(status).toMatchObject({ unflushed: 2, claimed: 1, flushedRetained: 0 })
    expect(status.oldestUnflushedSeconds).toBeGreaterThanOrEqual(0)
    expect(status.byKind.map((k) => [k.kind, k.platform, k.last24h])).toEqual([
      ['event', 'ios', 1],
      ['install', 'android', 1]
    ])
    expect(JSON.stringify(status)).not.toContain('user-1')
    expect(await db.lastCallbackAt('install')).toBeInstanceOf(Date)
    expect(await db.lastCallbackAt('reattribution')).toBeNull()
  })

  describe('job runs', () => {
    const options = { staleAfterMinutes: 30, maxAttempts: 3 }

    it('two replicas claiming the same day: exactly one wins', async () => {
      const results = await Promise.all([
        db.claimJobRun('reports', '2026-12-10', options),
        db.claimJobRun('reports', '2026-12-10', options)
      ])

      expect(results.sort()).toEqual([1, null])
    })

    it('a finished run is never claimed again', async () => {
      await db.claimJobRun('reports', '2026-12-10', options)
      await db.finishJobRun('reports', '2026-12-10', { rows: 3 })
      await pg.query("UPDATE tenjin_job_runs SET claimed_at = now() - interval '1 hour'")

      expect(await db.claimJobRun('reports', '2026-12-10', options)).toBeNull()
    })

    it('a failed run is retried after 30 minutes, up to three attempts', async () => {
      expect(await db.claimJobRun('reports', '2026-12-10', options)).toBe(1)
      expect(await db.failJobRun('reports', '2026-12-10', 'boom')).toBe(1)

      expect(await db.claimJobRun('reports', '2026-12-10', options)).toBeNull()
      await pg.query("UPDATE tenjin_job_runs SET claimed_at = now() - interval '31 minutes'")
      expect(await db.claimJobRun('reports', '2026-12-10', options)).toBe(2)
      await db.failJobRun('reports', '2026-12-10', 'boom')
      await pg.query("UPDATE tenjin_job_runs SET claimed_at = now() - interval '31 minutes'")
      expect(await db.claimJobRun('reports', '2026-12-10', options)).toBe(3)
      await db.failJobRun('reports', '2026-12-10', 'boom')
      await pg.query("UPDATE tenjin_job_runs SET claimed_at = now() - interval '31 minutes'")
      expect(await db.claimJobRun('reports', '2026-12-10', options)).toBeNull()

      const [run] = await db.recentJobRuns(1)
      expect(run).toMatchObject({
        job: 'reports',
        period: '2026-12-10',
        attempts: 3,
        lastError: 'boom',
        finishedAt: null
      })
    })
  })

  describe('suppressions', () => {
    it("deletes the person's buffered rows and keeps the request until it is forwarded", async () => {
      await db.insertCallback(callback())
      await db.insertCallback(callback({ k: 'event', event: 'login_success' }))
      await db.insertCallback(callback({ cuid: 'user-2', iid: 'install-2' }))

      const { suppression, deletedRows } = await db.addSuppression({
        customerUserId: 'user-1',
        analyticsInstallationId: null,
        reason: 'tenjin_request',
        requestedBy: '0xabc'
      })

      expect(deletedRows).toBe(2)
      expect((await pg.query('SELECT count(*)::int AS n FROM tenjin_callbacks')).rows[0].n).toBe(1)
      expect((await db.unsentSuppressions(10)).map((s) => s.id)).toEqual([suppression.id])
      await db.markSuppressionsSent([suppression.id])
      expect(await db.unsentSuppressions(10)).toEqual([])
    })

    it('refuses a suppression without any identifier', async () => {
      await expect(
        db.addSuppression({
          customerUserId: null,
          analyticsInstallationId: null,
          reason: 'manual',
          requestedBy: '0xabc'
        })
      ).rejects.toThrow()
    })
  })
})

import { createDotEnvConfigComponent } from '@well-known-components/env-config-provider'
import { createLogComponent } from '@well-known-components/logger'
import { createMetricsComponent } from '@well-known-components/metrics'
import { IPgComponent } from '@well-known-components/pg-component'
import { metricDeclarations } from '../../src/metrics'
import { startPgWithMigrations } from '../utils/pg'
import { createTenjinDbComponent, ITenjinDbComponent } from '../../src/adapters/tenjin-db'

const runDbTests = process.env.CI === 'true' || process.env.RUN_DB_TESTS === 'true'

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
    await pg.query('DELETE FROM tenjin_callback_heartbeats')
    await pg.query('DELETE FROM tenjin_job_runs')
  }

  beforeEach(clean)

  afterAll(async () => {
    if (pg) {
      await clean()
      await pg.stop()
    }
  })

  it('keeps no callback and no user id: only the job runs and the heartbeats', async () => {
    const tables = await pg.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'tenjin%' ORDER BY table_name"
    )
    expect(tables.rows.map((r) => r.table_name)).toEqual(['tenjin_callback_heartbeats', 'tenjin_job_runs'])
  })

  describe('heartbeats', () => {
    it('keeps one row per kind and platform, with the latest time', async () => {
      await db.recordCallback('install', 'android')
      await pg.query("UPDATE tenjin_callback_heartbeats SET last_received_at = now() - interval '1 hour'")
      await db.recordCallback('install', 'android')
      await db.recordCallback('install', 'ios')
      await db.recordCallback('event', 'ios')

      const heartbeats = await db.callbackHeartbeats()
      expect(heartbeats.map((h) => [h.kind, h.platform])).toEqual([
        ['event', 'ios'],
        ['install', 'android'],
        ['install', 'ios']
      ])
      const android = heartbeats.find((h) => h.kind === 'install' && h.platform === 'android')!
      expect(Date.now() - Date.parse(android.lastReceivedAt)).toBeLessThan(60_000)
    })

    it('folds a missing or unexpected platform into one row', async () => {
      await db.recordCallback('install', null)
      await db.recordCallback('install', 'windows')

      expect((await db.callbackHeartbeats()).map((h) => h.platform)).toEqual(['other'])
    })

    it('tells the latest callback of a kind on any platform, or null before the first', async () => {
      expect(await db.lastCallbackAt('install')).toBeNull()

      await db.recordCallback('install', 'android')

      expect(await db.lastCallbackAt('install')).toBeInstanceOf(Date)
      expect(await db.lastCallbackAt('reattribution')).toBeNull()
    })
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
})

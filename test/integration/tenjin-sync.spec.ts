import { createDotEnvConfigComponent } from '@well-known-components/env-config-provider'
import { createLogComponent } from '@well-known-components/logger'
import { createMetricsComponent } from '@well-known-components/metrics'
import { IPgComponent } from '@well-known-components/pg-component'
import { metricDeclarations } from '../../src/metrics'
import { startPgWithMigrations } from '../utils/pg'
import { createTenjinDbComponent, ITenjinDbComponent } from '../../src/adapters/tenjin-db'
import { createTenjinSyncComponent, TenjinRefusedError } from '../../src/adapters/tenjin-sync'
import { IDwhEventsComponent } from '../../src/adapters/dwh-events'
import { ITenjinApiComponent, TenjinApiError } from '../../src/adapters/tenjin-api'
import { ITenjinAlertsComponent } from '../../src/adapters/tenjin-alerts'
import { callback } from './tenjin-db.spec'

const runDbTests = process.env.CI === 'true' || process.env.RUN_DB_TESTS === 'true'

type Sent = { event: string; body: any }
;(runDbTests ? describe : describe.skip)('tenjin sync', () => {
  let pg: IPgComponent
  let db: ITenjinDbComponent
  let config: any
  let logs: any
  let metrics: any

  beforeAll(async () => {
    process.env.PG_COMPONENT_PSQL_DATABASE = 'mobile_test'
    config = await createDotEnvConfigComponent({ path: ['.env.default', '.env'] })
    metrics = await createMetricsComponent(metricDeclarations, { config })
    logs = await createLogComponent({ metrics })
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

  function fakeSink(options: { configured?: boolean; fail?: (event: string, body: any) => boolean } = {}) {
    const sent: Sent[] = []
    const sink: IDwhEventsComponent = {
      isConfigured: () => options.configured ?? true,
      context: 'test-mobile_bff#tenjin',
      send: async (event, body) => {
        if (options.fail?.(event, body)) {
          throw new Error('DWH events API answered 500')
        }
        sent.push({ event, body })
      }
    }
    return { sink, sent }
  }

  function fakeApi(
    pages: Record<string, Array<Record<string, unknown>[]>> = {},
    options: { configured?: boolean; fail?: Error } = {}
  ) {
    const calls: Array<{ report: string; query: Record<string, string> }> = []
    const api: ITenjinApiComponent = {
      isConfigured: () => options.configured ?? true,
      appIds: () => ['android-app', 'ios-app'],
      reportPages: async (report, query, onPage) => {
        calls.push({ report, query })
        if (options.fail) {
          throw options.fail
        }
        let rows = 0
        const reportPages = pages[report] ?? []
        for (let i = 0; i < reportPages.length; i++) {
          rows += reportPages[i].length
          await onPage(reportPages[i], i + 1)
        }
        return { pages: reportPages.length, rows }
      }
    }
    return { api, calls }
  }

  function fakeAlerts() {
    const alerts: Array<{ kind: string; text: string }> = []
    const component: ITenjinAlertsComponent = {
      isConfigured: () => true,
      alert: async (kind, text) => {
        alerts.push({ kind, text })
      }
    }
    return { component, alerts }
  }

  async function sync(
    parts: { sink?: IDwhEventsComponent; api?: ITenjinApiComponent; alerts?: ITenjinAlertsComponent },
    numbers: Record<string, number> = {}
  ) {
    // Timers off: the suite drives flush() and checkSchedule() itself.
    const overridden = {
      ...config,
      getNumber: async (key: string) => numbers[key] ?? (key.endsWith('_INTERVAL_MS') ? 0 : undefined),
      getString: async (key: string) => (key === 'ENV' ? 'test' : config.getString(key))
    }
    return createTenjinSyncComponent({
      config: overridden,
      logs,
      metrics,
      tenjinDb: db,
      tenjinApi: parts.api ?? fakeApi().api,
      dwhEvents: parts.sink ?? fakeSink().sink,
      tenjinAlerts: parts.alerts ?? fakeAlerts().component
    } as any)
  }

  async function seed(n: number) {
    for (let i = 0; i < n; i++) {
      await db.insertCallback(callback({ iid: `install-${i}`, cuid: `user-${i}`, time_ms: String(1764000000000 + i) }))
    }
  }

  describe('flush', () => {
    it('sends buffered callbacks as `callbacks` events and marks them flushed', async () => {
      await seed(5)
      const { sink, sent } = fakeSink()
      const tenjinSync = await sync({ sink }, { TENJIN_FLUSH_BATCH_SIZE: 2 })

      const report = await tenjinSync.flush()

      expect(report).toMatchObject({ batches: 3, sent: 5, failedBatches: 0 })
      expect(sent.map((s) => [s.event, s.body.rows.length])).toEqual([
        ['callbacks', 2],
        ['callbacks', 2],
        ['callbacks', 1]
      ])
      const row = sent[0].body.rows[0]
      expect(sent[0].body).toMatchObject({ schema_version: 1, env: 'test' })
      expect(row).toMatchObject({
        kind: 'install',
        event: 'open',
        platform: 'android',
        customer_user_id: 'user-0',
        analytics_installation_id: 'install-0',
        event_time: '2025-11-24T16:00:00.000Z',
        params: expect.objectContaining({ iid: 'install-0' })
      })
      expect(row.dedupe_key).toMatch(/^[0-9a-f]{64}$/)
      expect((await db.bufferStatus()).unflushed).toBe(0)
    })

    it('two replicas flushing at once never send the same row twice', async () => {
      await seed(40)
      const first = fakeSink()
      const second = fakeSink()
      const a = await sync({ sink: first.sink }, { TENJIN_FLUSH_BATCH_SIZE: 5 })
      const b = await sync({ sink: second.sink }, { TENJIN_FLUSH_BATCH_SIZE: 5 })

      await Promise.all([a.flush(), b.flush()])

      const keys = [...first.sent, ...second.sent].flatMap((s) => s.body.rows.map((r: any) => r.dedupe_key))
      expect(keys).toHaveLength(40)
      expect(new Set(keys).size).toBe(40)
    })

    it('keeps the rows when the sink fails, stops after two failed batches, and sends them once it recovers', async () => {
      await seed(6)
      let down = true
      const { sink, sent } = fakeSink({ fail: () => down })
      const tenjinSync = await sync({ sink }, { TENJIN_FLUSH_BATCH_SIZE: 2, TENJIN_FLUSH_LEASE_SECONDS: 300 })

      const failed = await tenjinSync.flush()
      expect(failed).toMatchObject({ sent: 0, failedBatches: 2 })
      expect((await db.bufferStatus()).unflushed).toBe(6)

      // The lease returns the claimed rows; simulate it running out.
      await pg.query(
        "UPDATE tenjin_callbacks SET claimed_at = now() - interval '10 minutes' WHERE claimed_at IS NOT NULL"
      )
      down = false
      const recovered = await tenjinSync.flush()
      expect(recovered).toMatchObject({ reclaimed: 4, sent: 6 })
      expect(sent.flatMap((s) => s.body.rows)).toHaveLength(6)
    })

    it('without a sink it buffers, purges and reports, but sends nothing', async () => {
      await seed(2)
      const { sink, sent } = fakeSink({ configured: false })
      const tenjinSync = await sync({ sink })

      expect(await tenjinSync.flush()).toMatchObject({ skipped: 'sink_not_configured', sent: 0 })
      expect(sent).toEqual([])
      expect((await db.bufferStatus()).unflushed).toBe(2)
    })

    it('forwards pending suppressions', async () => {
      await db.addSuppression({
        customerUserId: 'user-1',
        analyticsInstallationId: null,
        reason: 'manual',
        requestedBy: '0xabc'
      })
      const { sink, sent } = fakeSink()
      const tenjinSync = await sync({ sink })

      expect((await tenjinSync.flush()).suppressionsSent).toBe(1)
      expect(sent.find((s) => s.event === 'suppression')?.body).toMatchObject({
        customer_user_id: 'user-1',
        analytics_installation_id: null,
        reason: 'manual'
      })
      expect(JSON.stringify(sent)).not.toContain('0xabc')
      expect((await tenjinSync.flush()).suppressionsSent).toBe(0)
    })

    it('alerts when the buffer has not drained for 2 hours, and when installs stopped for 12', async () => {
      await seed(1)
      await pg.query("UPDATE tenjin_callbacks SET received_at = now() - interval '13 hours'")
      const { sink } = fakeSink({ fail: () => true })
      const { component, alerts } = fakeAlerts()
      const tenjinSync = await sync({ sink, alerts: component })

      await tenjinSync.flush()

      expect(alerts.map((a) => a.kind).sort()).toEqual(['buffer_stale', 'no_installs'])
    })

    it('does not alert about installs before any install ever arrived', async () => {
      const { component, alerts } = fakeAlerts()
      const tenjinSync = await sync({ alerts: component })

      await tenjinSync.flush()

      expect(alerts).toEqual([])
    })
  })

  describe('daily report pull', () => {
    const spendRow = { date: '2026-12-09', campaign_id: 'c1', country: 'AR', spend: 12.5, icon_url: 'x' }

    it('is not due before the configured UTC hour, and disabled without a token or a sink', async () => {
      const tenjinSync = await sync({}, { TENJIN_REPORT_PULL_HOUR_UTC: 3 })
      expect(await tenjinSync.checkSchedule(new Date('2026-12-10T02:59:00Z'))).toBe('not_due')

      const noToken = await sync({ api: fakeApi({}, { configured: false }).api })
      expect(await noToken.checkSchedule(new Date('2026-12-10T04:00:00Z'))).toBe('disabled')

      const noSink = await sync({ sink: fakeSink({ configured: false }).sink })
      expect(await noSink.checkSchedule(new Date('2026-12-10T04:00:00Z'))).toBe('disabled')
    })

    it('pulls spend D-7…D-1 and SKAN D-30…D-1, one event per page plus a pull_run summary', async () => {
      const { api, calls } = fakeApi({
        spend: [[spendRow, spendRow], [spendRow]],
        skan_apple: [[]],
        skan_ad_network: []
      })
      const { sink, sent } = fakeSink()
      const tenjinSync = await sync({ api, sink }, { TENJIN_REPORT_PULL_HOUR_UTC: 3 })

      expect(await tenjinSync.checkSchedule(new Date('2026-12-10T03:15:00Z'))).toBe('pulled')

      expect(calls.map((c) => [c.report, c.query.start_date, c.query.end_date, c.query.app_ids])).toEqual([
        ['spend', '2026-12-03', '2026-12-09', 'android-app,ios-app'],
        ['skan_apple', '2026-11-10', '2026-12-09', 'android-app,ios-app'],
        ['skan_ad_network', '2026-11-10', '2026-12-09', 'android-app,ios-app']
      ])
      // An empty page sends nothing.
      expect(sent.map((s) => [s.event, s.body.report, s.body.page, s.body.rows?.length])).toEqual([
        ['report_rows', 'spend', 1, 2],
        ['report_rows', 'spend', 2, 1],
        ['pull_run', undefined, undefined, undefined]
      ])
      expect(sent[0].body.rows[0]).toEqual({ date: '2026-12-09', campaign_id: 'c1', country: 'AR', spend: 12.5 })
      expect(sent[2].body).toMatchObject({ trigger: 'scheduled', reports: { spend: { rows: 3, pages: 2 } } })
      expect(sent[0].body.pull_id).toBe(sent[2].body.pull_id)

      const [run] = await db.recentJobRuns(1)
      expect(run).toMatchObject({ job: 'reports', period: '2026-12-10', attempts: 1 })
      expect(run.finishedAt).not.toBeNull()
    })

    it('two replicas checking at the same time pull once', async () => {
      const first = fakeApi({ spend: [[spendRow]] })
      const second = fakeApi({ spend: [[spendRow]] })
      const a = await sync({ api: first.api })
      const b = await sync({ api: second.api })
      const at = new Date('2026-12-10T03:15:00Z')

      const outcomes = await Promise.all([a.checkSchedule(at), b.checkSchedule(at)])

      expect(outcomes.sort()).toEqual(['not_claimed', 'pulled'])
      expect(first.calls.length + second.calls.length).toBe(3)
      expect(await a.checkSchedule(new Date('2026-12-10T05:00:00Z'))).toBe('not_claimed')
    })

    it('a failed pull is retried after 30 minutes and alerts after the third failure', async () => {
      const { api } = fakeApi({}, { fail: new TenjinApiError('Tenjin spend answered 503', 503) })
      const { component, alerts } = fakeAlerts()
      const tenjinSync = await sync({ api, alerts: component })
      const at = new Date('2026-12-10T03:15:00Z')

      for (let attempt = 1; attempt <= 3; attempt++) {
        expect(await tenjinSync.checkSchedule(at)).toBe('failed')
        expect(await tenjinSync.checkSchedule(at)).toBe('not_claimed')
        await pg.query("UPDATE tenjin_job_runs SET claimed_at = now() - interval '31 minutes'")
      }
      expect(await tenjinSync.checkSchedule(at)).toBe('not_claimed')

      expect(alerts.map((a) => a.kind)).toEqual(['pull_failed'])
      expect(alerts[0].text).toContain('Tenjin spend answered 503')
    })

    it('alerts at once when Tenjin refuses the token', async () => {
      const { api } = fakeApi({}, { fail: new TenjinApiError('Tenjin spend answered 401: Unauthorized', 401) })
      const { component, alerts } = fakeAlerts()
      const tenjinSync = await sync({ api, alerts: component })

      expect(await tenjinSync.checkSchedule(new Date('2026-12-10T03:15:00Z'))).toBe('failed')
      expect(alerts.map((a) => a.kind)).toEqual(['api_unauthorized'])
    })

    it('a manual re-pull reads exactly the range asked for, outside the daily claim', async () => {
      const { api, calls } = fakeApi({ spend: [[spendRow]] })
      const { sink, sent } = fakeSink()
      const tenjinSync = await sync({ api, sink })

      const report = await tenjinSync.pullNow({ from: '2026-11-26', to: '2026-11-30', reports: ['spend'] })

      expect(calls.map((c) => [c.report, c.query.start_date, c.query.end_date])).toEqual([
        ['spend', '2026-11-26', '2026-11-30']
      ])
      expect(report).toMatchObject({ trigger: 'manual', reports: { spend: { rows: 1 } } })
      expect(sent.at(-1)?.event).toBe('pull_run')
      const [run] = await db.recentJobRuns(1)
      expect(run).toMatchObject({ job: 'reports-manual', period: report.pullId })
    })

    it('refuses a manual pull, recording nothing, while the token is missing', async () => {
      const tenjinSync = await sync({ api: fakeApi({}, { configured: false }).api })

      await expect(tenjinSync.pullNow({ from: '2026-11-26', to: '2026-11-30' })).rejects.toThrow(TenjinRefusedError)
      expect(await db.recentJobRuns(5)).toEqual([])
    })
  })
})

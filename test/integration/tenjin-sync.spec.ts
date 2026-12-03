import { createDotEnvConfigComponent } from '@well-known-components/env-config-provider'
import { createLogComponent } from '@well-known-components/logger'
import { createMetricsComponent } from '@well-known-components/metrics'
import { IPgComponent } from '@well-known-components/pg-component'
import { metricDeclarations } from '../../src/metrics'
import { startPgWithMigrations } from '../utils/pg'
import { createTenjinDbComponent, ITenjinDbComponent } from '../../src/adapters/tenjin-db'
import { createTenjinSyncComponent, TenjinRefusedError } from '../../src/adapters/tenjin-sync'
import { ISegmentComponent } from '../../src/adapters/segment'
import { ITenjinApiComponent, TenjinApiError } from '../../src/adapters/tenjin-api'
import { ITenjinAlertsComponent } from '../../src/adapters/tenjin-alerts'
import { SegmentTrack } from '../../src/logic/segment'

const runDbTests = process.env.CI === 'true' || process.env.RUN_DB_TESTS === 'true'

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

  function fakeSegment(options: { configured?: boolean; fail?: (messages: SegmentTrack[]) => boolean } = {}) {
    const sent: SegmentTrack[] = []
    const segment: ISegmentComponent = {
      isConfigured: () => options.configured ?? true,
      track: async (messages) => {
        if (options.fail?.(messages)) {
          throw new Error('Segment answered 500')
        }
        sent.push(...messages)
      },
      consecutiveFailures: () => 0
    }
    return { segment, sent }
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
    parts: { segment?: ISegmentComponent; api?: ITenjinApiComponent; alerts?: ITenjinAlertsComponent },
    strings: Record<string, string> = {}
  ) {
    // Timer off: the suite drives checkSchedule() and watch() itself.
    const overridden = {
      ...config,
      getNumber: async (key: string) => (key === 'TENJIN_CHECK_INTERVAL_MS' ? 0 : config.getNumber(key)),
      getString: async (key: string) => (key === 'ENV' ? 'test' : (strings[key] ?? config.getString(key)))
    }
    return createTenjinSyncComponent({
      config: overridden,
      logs,
      metrics,
      tenjinDb: db,
      tenjinApi: parts.api ?? fakeApi().api,
      tenjinSegment: parts.segment ?? fakeSegment().segment,
      tenjinAlerts: parts.alerts ?? fakeAlerts().component
    } as any)
  }

  describe('daily report pull', () => {
    const spendRow = { date: '2026-12-09', campaign_id: 'c1', country: 'AR', spend: 12.5, icon_url: 'x' }

    it('is not due before 01:30 UTC by default, and disabled without a token or Segment', async () => {
      const tenjinSync = await sync({})
      expect(tenjinSync.pullTimeUtc()).toBe('01:30')
      expect(await tenjinSync.checkSchedule(new Date('2026-12-10T01:29:00Z'))).toBe('not_due')

      const noToken = await sync({ api: fakeApi({}, { configured: false }).api })
      expect(await noToken.checkSchedule(new Date('2026-12-10T04:00:00Z'))).toBe('disabled')

      const noSegment = await sync({ segment: fakeSegment({ configured: false }).segment })
      expect(await noSegment.checkSchedule(new Date('2026-12-10T04:00:00Z'))).toBe('disabled')
    })

    it('takes its start time from TENJIN_REPORT_PULL_TIME_UTC, and falls back on a bad value', async () => {
      const late = await sync({}, { TENJIN_REPORT_PULL_TIME_UTC: '03:15' })
      expect(await late.checkSchedule(new Date('2026-12-10T03:14:00Z'))).toBe('not_due')

      const bad = await sync({}, { TENJIN_REPORT_PULL_TIME_UTC: 'noon' })
      expect(bad.pullTimeUtc()).toBe('01:30')
    })

    it('pulls spend D-7…D-1 and SKAN D-30…D-1: every row as an event, plus one pull run per report', async () => {
      const { api, calls } = fakeApi({
        spend: [[spendRow, spendRow], [spendRow]],
        skan_apple: [[]],
        skan_ad_network: []
      })
      const { segment, sent } = fakeSegment()
      const tenjinSync = await sync({ api, segment })

      expect(await tenjinSync.checkSchedule(new Date('2026-12-10T01:45:00Z'))).toBe('pulled')

      expect(calls.map((c) => [c.report, c.query.start_date, c.query.end_date, c.query.app_ids])).toEqual([
        ['spend', '2026-12-03', '2026-12-09', 'android-app,ios-app'],
        ['skan_apple', '2026-11-10', '2026-12-09', 'android-app,ios-app'],
        ['skan_ad_network', '2026-11-10', '2026-12-09', 'android-app,ios-app']
      ])
      // An empty page sends nothing.
      expect(sent.map((m) => [m.event, m.properties.report, m.properties.page ?? m.properties.status])).toEqual([
        ['Tenjin Spend Row', 'spend', 1],
        ['Tenjin Spend Row', 'spend', 1],
        ['Tenjin Spend Row', 'spend', 2],
        ['Tenjin Pull Run', 'spend', 'ok'],
        ['Tenjin Pull Run', 'skan_apple', 'ok'],
        ['Tenjin Pull Run', 'skan_ad_network', 'ok']
      ])
      expect(sent[0].properties).toMatchObject({
        env: 'test',
        report_date: '2026-12-09',
        campaign_id: 'c1',
        spend: 12.5
      })
      expect(sent[0].properties).not.toHaveProperty('icon_url')
      expect(sent[3].properties).toMatchObject({ trigger: 'scheduled', rows: 3, pages: 2 })
      expect(new Set(sent.map((m) => m.properties.pull_id)).size).toBe(1)
      expect(new Set(sent.map((m) => m.messageId)).size).toBe(sent.length)

      const [run] = await db.recentJobRuns(1)
      expect(run).toMatchObject({ job: 'reports', period: '2026-12-10', attempts: 1 })
      expect(run.finishedAt).not.toBeNull()
    })

    it('two replicas checking at the same time pull once', async () => {
      const first = fakeApi({ spend: [[spendRow]] })
      const second = fakeApi({ spend: [[spendRow]] })
      const a = await sync({ api: first.api })
      const b = await sync({ api: second.api })
      const at = new Date('2026-12-10T01:45:00Z')

      const outcomes = await Promise.all([a.checkSchedule(at), b.checkSchedule(at)])

      expect(outcomes.sort()).toEqual(['not_claimed', 'pulled'])
      expect(first.calls.length + second.calls.length).toBe(3)
      expect(await a.checkSchedule(new Date('2026-12-10T05:00:00Z'))).toBe('not_claimed')
    })

    it('a failed pull is retried after 30 minutes and alerts after the third failure', async () => {
      const { api } = fakeApi({}, { fail: new TenjinApiError('Tenjin spend answered 503', 503) })
      const { segment, sent } = fakeSegment()
      const { component, alerts } = fakeAlerts()
      const tenjinSync = await sync({ api, segment, alerts: component })
      const at = new Date('2026-12-10T01:45:00Z')

      for (let attempt = 1; attempt <= 3; attempt++) {
        expect(await tenjinSync.checkSchedule(at)).toBe('failed')
        expect(await tenjinSync.checkSchedule(at)).toBe('not_claimed')
        await pg.query("UPDATE tenjin_job_runs SET claimed_at = now() - interval '31 minutes'")
      }
      expect(await tenjinSync.checkSchedule(at)).toBe('not_claimed')

      expect(alerts.map((a) => a.kind)).toEqual(['pull_failed'])
      expect(alerts[0].text).toContain('Tenjin spend answered 503')
      // Each failed attempt tells staging not to trust it.
      expect(sent.map((m) => [m.event, m.properties.status, m.properties.error])).toEqual(
        Array(3).fill(['Tenjin Pull Run', 'failed', 'Tenjin spend answered 503'])
      )
    })

    it('fails the pull when Segment refuses a page', async () => {
      const { api } = fakeApi({ spend: [[spendRow]] })
      const { segment } = fakeSegment({ fail: () => true })
      const tenjinSync = await sync({ api, segment })

      expect(await tenjinSync.checkSchedule(new Date('2026-12-10T01:45:00Z'))).toBe('failed')
      const [run] = await db.recentJobRuns(1)
      expect(run).toMatchObject({ lastError: 'Segment answered 500', finishedAt: null })
    })

    it('alerts at once when Tenjin refuses the token', async () => {
      const { api } = fakeApi({}, { fail: new TenjinApiError('Tenjin spend answered 401: Unauthorized', 401) })
      const { component, alerts } = fakeAlerts()
      const tenjinSync = await sync({ api, alerts: component })

      expect(await tenjinSync.checkSchedule(new Date('2026-12-10T01:45:00Z'))).toBe('failed')
      expect(alerts.map((a) => a.kind)).toEqual(['api_unauthorized'])
    })

    it('a manual re-pull reads exactly the range asked for, outside the daily claim', async () => {
      const { api, calls } = fakeApi({ spend: [[spendRow]] })
      const { segment, sent } = fakeSegment()
      const tenjinSync = await sync({ api, segment })

      const report = await tenjinSync.pullNow({ from: '2026-11-26', to: '2026-11-30', reports: ['spend'] })

      expect(calls.map((c) => [c.report, c.query.start_date, c.query.end_date])).toEqual([
        ['spend', '2026-11-26', '2026-11-30']
      ])
      expect(report).toMatchObject({ trigger: 'manual', reports: { spend: { rows: 1 } } })
      expect(sent.at(-1)).toMatchObject({
        event: 'Tenjin Pull Run',
        properties: { trigger: 'manual', window_start: '2026-11-26', window_end: '2026-11-30' }
      })
      const [run] = await db.recentJobRuns(1)
      expect(run).toMatchObject({ job: 'reports-manual', period: report.pullId })
    })

    it.each([
      [{ api: { configured: false } }, 'TENJIN_API_TOKEN is not configured'],
      [{ segment: { configured: false } }, 'TENJIN_SEGMENT_WRITE_KEY is not configured']
    ])('refuses a manual pull, recording nothing, while a part is missing (%o)', async (missing, message) => {
      const tenjinSync = await sync({
        api: fakeApi({}, (missing as any).api ?? {}).api,
        segment: fakeSegment((missing as any).segment ?? {}).segment
      })

      const pull = tenjinSync.pullNow({ from: '2026-11-26', to: '2026-11-30' })
      await expect(pull).rejects.toThrow(TenjinRefusedError)
      await expect(pull).rejects.toThrow(message)
      expect(await db.recentJobRuns(5)).toEqual([])
    })
  })

  describe('watchdog', () => {
    it('alerts when installs stopped arriving for 12 hours', async () => {
      await db.recordCallback('install', 'android')
      await pg.query("UPDATE tenjin_callback_heartbeats SET last_received_at = now() - interval '13 hours'")
      const { component, alerts } = fakeAlerts()
      const tenjinSync = await sync({ alerts: component })

      await tenjinSync.watch()

      expect(alerts.map((a) => a.kind)).toEqual(['no_installs'])
    })

    it('stays quiet while installs arrive, and before any install ever arrived', async () => {
      const { component, alerts } = fakeAlerts()
      const tenjinSync = await sync({ alerts: component })

      await tenjinSync.watch()
      await db.recordCallback('install', 'ios')
      await tenjinSync.watch()

      expect(alerts).toEqual([])
    })
  })
})

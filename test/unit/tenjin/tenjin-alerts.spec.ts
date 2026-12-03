import { createTenjinAlertsComponent } from '../../../src/adapters/tenjin-alerts'
import { createConfigJestMockComponent } from '../../mocks/config-mock'
import { createLogsMockComponent } from '../../mocks/logs-mock'

async function setup(env: Record<string, string>) {
  let now = 1_000_000
  const fetch = { fetch: jest.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' }) }
  const logs = createLogsMockComponent()
  const alerts = await createTenjinAlertsComponent({ config: createConfigJestMockComponent(env), fetch, logs } as any, {
    now: () => now
  })
  return { alerts, fetch, logger: logs.getLogger('x'), advance: (ms: number) => (now += ms) }
}

describe('tenjin alerts', () => {
  it('posts to its own webhook, with the environment in the text', async () => {
    const { alerts, fetch } = await setup({ TENJIN_ALERT_SLACK_WEBHOOK_URL: 'https://hooks.slack.test/x', ENV: 'dev' })

    await alerts.alert('pull_failed', 'the pull failed')

    const [url, init] = fetch.fetch.mock.calls[0]
    expect(url).toBe('https://hooks.slack.test/x')
    expect(JSON.parse(init.body).text).toBe(':rotating_light: *Tenjin pipeline* (dev): the pull failed')
  })

  it('sends each kind at most once an hour, and other kinds independently', async () => {
    const { alerts, fetch, advance } = await setup({ TENJIN_ALERT_SLACK_WEBHOOK_URL: 'https://hooks.slack.test/x' })

    await alerts.alert('segment_failing', 'a')
    await alerts.alert('segment_failing', 'b')
    await alerts.alert('no_installs', 'c')
    advance(60 * 60 * 1000)
    await alerts.alert('segment_failing', 'd')

    expect(fetch.fetch.mock.calls.map(([, init]) => JSON.parse(init.body).text.slice(-1))).toEqual(['a', 'c', 'd'])
  })

  it('only logs while no webhook is configured', async () => {
    const { alerts, fetch, logger } = await setup({})

    await alerts.alert('no_installs', 'quiet')

    expect(alerts.isConfigured()).toBe(false)
    expect(fetch.fetch).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalled()
  })

  it('never throws when Slack is down', async () => {
    const { alerts, fetch, logger } = await setup({ TENJIN_ALERT_SLACK_WEBHOOK_URL: 'https://hooks.slack.test/x' })
    fetch.fetch.mockRejectedValue(new Error('ECONNRESET'))

    await expect(alerts.alert('pull_failed', 'x')).resolves.toBeUndefined()
    expect(logger.error).toHaveBeenCalled()
  })
})

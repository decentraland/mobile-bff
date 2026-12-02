import { IFetchComponent } from '@well-known-components/interfaces'
import { AppComponents } from '../types'

/**
 * Slack alerts for the Tenjin pipeline. The pipeline's main failure mode is silence — callbacks
 * that stop arriving, a buffer that stops draining, a pull that keeps failing — so these are
 * the only places it speaks up.
 *
 * Its own webhook (`TENJIN_ALERT_SLACK_WEBHOOK_URL`), not the account-deletion one. Each kind is
 * sent at most once an hour, and a failure to post is logged, never thrown.
 */

export type TenjinAlertKind = 'pull_failed' | 'buffer_stale' | 'no_installs' | 'api_unauthorized'

export type ITenjinAlertsComponent = {
  isConfigured(): boolean
  alert(kind: TenjinAlertKind, text: string): Promise<void>
}

const COOLDOWN_MS = 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 10_000

type FetchInit = Parameters<IFetchComponent['fetch']>[1] & { abortController?: AbortController }

export async function createTenjinAlertsComponent(
  { config, fetch, logs }: Pick<AppComponents, 'config' | 'fetch' | 'logs'>,
  options: { now?: () => number } = {}
): Promise<ITenjinAlertsComponent> {
  const logger = logs.getLogger('tenjin-alerts')
  const webhookUrl = (await config.getString('TENJIN_ALERT_SLACK_WEBHOOK_URL')) || ''
  const env = (await config.getString('ENV')) || 'local'
  const now = options.now ?? Date.now
  const lastSent = new Map<TenjinAlertKind, number>()

  async function alert(kind: TenjinAlertKind, text: string): Promise<void> {
    const last = lastSent.get(kind)
    if (last !== undefined && now() - last < COOLDOWN_MS) {
      return
    }
    lastSent.set(kind, now())

    if (!webhookUrl) {
      logger.warn('Tenjin alert (TENJIN_ALERT_SLACK_WEBHOOK_URL not configured)', { kind, text })
      return
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const init: FetchInit = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: `:rotating_light: *Tenjin pipeline* (${env}): ${text}` }),
        abortController: controller
      }
      const response = await fetch.fetch(webhookUrl, init)
      await response.text().catch(() => '')
      if (!response.ok) {
        logger.error('Tenjin alert could not be posted', { kind, status: response.status })
      }
    } catch (error) {
      logger.error('Tenjin alert could not be posted', { kind, error: (error as Error).message })
    } finally {
      clearTimeout(timeout)
    }
  }

  return { isConfigured: () => webhookUrl.length > 0, alert }
}

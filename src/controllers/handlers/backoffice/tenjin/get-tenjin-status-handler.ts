import { DecentralandSignatureContext } from '@dcl/crypto-middleware'
import { HandlerContextWithPath } from '../../../../types'
import { requireBackofficeUser } from '../push/shared'

/**
 * The pipeline at a glance: what is configured, the buffer (counts, oldest unflushed, latest
 * callback per kind and platform) and the last runs. No user id appears in it.
 */
export async function getTenjinStatusHandler(
  context: HandlerContextWithPath<
    'tenjinDb' | 'dwhEvents' | 'tenjinApi' | 'tenjinAlerts' | 'logs' | 'config',
    '/backoffice/tenjin/status'
  > &
    DecentralandSignatureContext<any>
) {
  const {
    components: { tenjinDb, dwhEvents, tenjinApi, tenjinAlerts, logs, config }
  } = context
  const auth = await requireBackofficeUser(config, context.verification)
  if ('response' in auth) {
    return auth.response
  }
  try {
    const secret = (await config.getString('TENJIN_CALLBACK_SECRET')) || ''
    const [buffer, runs] = await Promise.all([tenjinDb.bufferStatus(), tenjinDb.recentJobRuns(7)])
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          configured: {
            callbacks: secret.length >= 32,
            sink: dwhEvents.isConfigured(),
            reports: tenjinApi.isConfigured(),
            alerts: tenjinAlerts.isConfigured()
          },
          context: dwhEvents.context,
          appIds: tenjinApi.appIds(),
          buffer,
          runs
        }
      }
    }
  } catch (error) {
    logs.getLogger('tenjin-backoffice').error('Tenjin status failed', { error: (error as Error).message })
    return { status: 500, body: { ok: false, error: 'Internal server error' } }
  }
}

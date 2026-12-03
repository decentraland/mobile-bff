import { DecentralandSignatureContext } from '@dcl/crypto-middleware'
import { HandlerContextWithPath } from '../../../../types'
import { requireBackofficeUser } from '../push/shared'
import { MIN_CALLBACK_SECRET_LENGTH } from '../../../../logic/tenjin'

/**
 * The pipeline at a glance: what is configured, when the last callback of each kind arrived per
 * platform, when the daily pull starts, and the last runs. No user id appears in it.
 */
export async function getTenjinStatusHandler(
  context: HandlerContextWithPath<
    'tenjinDb' | 'tenjinSegment' | 'tenjinApi' | 'tenjinAlerts' | 'tenjinSync' | 'logs' | 'config',
    '/backoffice/tenjin/status'
  > &
    DecentralandSignatureContext<any>
) {
  const {
    components: { tenjinDb, tenjinSegment, tenjinApi, tenjinAlerts, tenjinSync, logs, config }
  } = context
  const auth = await requireBackofficeUser(config, context.verification)
  if ('response' in auth) {
    return auth.response
  }
  try {
    const secret = (await config.getString('TENJIN_CALLBACK_SECRET')) || ''
    const [callbacks, runs] = await Promise.all([tenjinDb.callbackHeartbeats(), tenjinDb.recentJobRuns(7)])
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          configured: {
            callbacks: secret.length >= MIN_CALLBACK_SECRET_LENGTH,
            segment: tenjinSegment.isConfigured(),
            reports: tenjinApi.isConfigured(),
            alerts: tenjinAlerts.isConfigured()
          },
          appIds: tenjinApi.appIds(),
          pullTimeUtc: tenjinSync.pullTimeUtc(),
          callbacks,
          runs
        }
      }
    }
  } catch (error) {
    logs.getLogger('tenjin-backoffice').error('Tenjin status failed', { error: (error as Error).message })
    return { status: 500, body: { ok: false, error: 'Internal server error' } }
  }
}

import { DecentralandSignatureContext } from '@dcl/crypto-middleware'
import { HandlerContextWithPath } from '../../../../types'
import { requireBackofficeUser } from '../push/shared'

/** Runs one flush of the Tenjin callback buffer now instead of waiting for the timer. */
export async function flushTenjinHandler(
  context: HandlerContextWithPath<'tenjinSync' | 'logs' | 'config', '/backoffice/tenjin/flush'> &
    DecentralandSignatureContext<any>
) {
  const auth = await requireBackofficeUser(context.components.config, context.verification)
  if ('response' in auth) {
    return auth.response
  }
  try {
    const report = await context.components.tenjinSync.flush()
    return { status: 200, body: { ok: true, data: report } }
  } catch (error) {
    context.components.logs.getLogger('tenjin-backoffice').error('Manual Tenjin flush failed', {
      error: (error as Error).message
    })
    return { status: 500, body: { ok: false, error: 'Internal server error' } }
  }
}

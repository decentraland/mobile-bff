import { DecentralandSignatureContext } from '@dcl/crypto-middleware'
import { HandlerContextWithPath } from '../../../../types'
import { requireBackofficeUser } from '../push/shared'
import { SuppressionReason } from '../../../../adapters/tenjin-db'

const SUPPRESSION_REASONS: readonly SuppressionReason[] = ['tenjin_request', 'account_deletion', 'manual']
const MAX_IDENTIFIER_LENGTH = 512

/**
 * A deletion request: stores the suppression (later callbacks for the person are not stored),
 * deletes their rows from the buffer, and forwards it to the warehouse, whose staging filters
 * the ids out. The raw rows in the shared warehouse table are deleted by data-platform; see
 * docs/tenjin.md.
 */
export async function createTenjinSuppressionHandler(
  context: HandlerContextWithPath<'tenjinDb' | 'tenjinSync' | 'logs' | 'config', '/backoffice/tenjin/suppressions'> &
    DecentralandSignatureContext<any>
) {
  const {
    components: { tenjinDb, tenjinSync, logs, config },
    request
  } = context
  const logger = logs.getLogger('tenjin-backoffice')
  const auth = await requireBackofficeUser(config, context.verification)
  if ('response' in auth) {
    return auth.response
  }

  let body: any
  try {
    body = await request.json()
  } catch {
    return { status: 400, body: { ok: false, error: 'Invalid JSON body' } }
  }
  const customerUserId = optionalIdentifier(body?.customer_user_id)
  const analyticsInstallationId = optionalIdentifier(body?.analytics_installation_id)
  if (customerUserId === false || analyticsInstallationId === false) {
    return {
      status: 400,
      body: { ok: false, error: `identifiers must be non-empty strings of at most ${MAX_IDENTIFIER_LENGTH} chars` }
    }
  }
  if (!customerUserId && !analyticsInstallationId) {
    return { status: 400, body: { ok: false, error: 'customer_user_id or analytics_installation_id is required' } }
  }
  if (!SUPPRESSION_REASONS.includes(body?.reason)) {
    return { status: 400, body: { ok: false, error: `reason must be one of ${SUPPRESSION_REASONS.join(', ')}` } }
  }

  try {
    const { suppression, deletedRows } = await tenjinDb.addSuppression({
      customerUserId,
      analyticsInstallationId,
      reason: body.reason,
      requestedBy: auth.address
    })
    // Best effort: if the warehouse cannot be reached now, the next flush forwards it.
    const forwarded = await tenjinSync.sendPendingSuppressions().catch((error) => {
      logger.warn('Tenjin suppression not forwarded yet', { error: (error as Error).message })
      return 0
    })
    logger.info('Tenjin suppression stored', {
      id: suppression.id,
      reason: suppression.reason,
      deletedRows,
      requestedBy: auth.address
    })
    return {
      status: 201,
      body: {
        ok: true,
        data: {
          id: suppression.id,
          reason: suppression.reason,
          deletedBufferRows: deletedRows,
          forwardedToWarehouse: forwarded > 0
        }
      }
    }
  } catch (error) {
    logger.error('Tenjin suppression failed', { error: (error as Error).message })
    return { status: 500, body: { ok: false, error: 'Internal server error' } }
  }
}

/** undefined/null → null; a valid string → itself; anything else → false. */
function optionalIdentifier(value: unknown): string | null | false {
  if (value === undefined || value === null) {
    return null
  }
  if (typeof value !== 'string') {
    return false
  }
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= MAX_IDENTIFIER_LENGTH ? trimmed : false
}

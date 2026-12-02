import { DecentralandSignatureContext } from '@dcl/crypto-middleware'
import { HandlerContextWithPath } from '../../../../types'
import { requireBackofficeUser } from '../push/shared'
import { TenjinRefusedError } from '../../../../adapters/tenjin-sync'
import { REPORTS, ReportName, isReportName, utcDay, validateReportRange } from '../../../../logic/tenjin'

/**
 * Re-pulls Tenjin reports for a date range (at most 90 days) now, outside the daily claim, and
 * sends them to the warehouse. The warehouse keeps the latest pull per key, so this is safe to
 * repeat: it is how a failed or late day is repaired.
 */
export async function pullTenjinReportsHandler(
  context: HandlerContextWithPath<'tenjinSync' | 'logs' | 'config', '/backoffice/tenjin/reports/pull'> &
    DecentralandSignatureContext<any>
) {
  const {
    components: { tenjinSync, logs, config },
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
  const invalidRange = validateReportRange(body?.from, body?.to, utcDay(new Date()))
  if (invalidRange) {
    return { status: 400, body: { ok: false, error: invalidRange } }
  }
  let reports: ReportName[] = [...REPORTS]
  if (body?.reports !== undefined) {
    if (!Array.isArray(body.reports) || body.reports.length === 0 || !body.reports.every(isReportName)) {
      return { status: 400, body: { ok: false, error: `reports must be a non-empty subset of ${REPORTS.join(', ')}` } }
    }
    reports = body.reports
  }

  try {
    const report = await tenjinSync.pullNow({ from: body.from, to: body.to, reports })
    logger.info('Manual Tenjin pull', {
      requestedBy: auth.address,
      from: body.from,
      to: body.to,
      pullId: report.pullId
    })
    return { status: 200, body: { ok: true, data: report } }
  } catch (error) {
    const message = (error as Error).message
    if (error instanceof TenjinRefusedError) {
      return { status: 409, body: { ok: false, error: message } }
    }
    logger.warn('Manual Tenjin pull failed', { requestedBy: auth.address, error: message })
    return { status: 502, body: { ok: false, error: 'report pull failed: see the service logs for the cause' } }
  }
}

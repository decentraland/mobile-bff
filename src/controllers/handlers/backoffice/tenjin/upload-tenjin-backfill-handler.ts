import { randomUUID } from 'node:crypto'
import { DecentralandSignatureContext } from '@dcl/crypto-middleware'
import { HandlerContextWithPath } from '../../../../types'
import { requireBackofficeUser } from '../push/shared'
import { MAX_EVENT_BYTES } from '../../../../adapters/dwh-events'
import { chunk, parseExportCsv } from '../../../../logic/tenjin'

// A raw export is ~700 bytes a row: this is ~20k rows per upload. The download tool splits
// bigger files, so one upload never holds more than this in memory next to the app's traffic.
export const MAX_BACKFILL_BYTES = 16 * 1024 * 1024
const BACKFILL_ROWS_PER_EVENT = 200

/**
 * Sends the rows of a Tenjin raw export (CSV body) to the warehouse as `export_rows` events. Used
 * for the history before the callbacks existed and to fill a gap if callbacks were lost. Denied
 * columns (ad ids, IPs, user agents, device model, referrer) are dropped before anything is sent.
 */
export async function uploadTenjinBackfillHandler(
  context: HandlerContextWithPath<'dwhEvents' | 'logs' | 'config', '/backoffice/tenjin/backfill'> &
    DecentralandSignatureContext<any>
) {
  const {
    components: { dwhEvents, logs, config },
    request,
    url
  } = context
  const logger = logs.getLogger('tenjin-backoffice')
  const auth = await requireBackofficeUser(config, context.verification)
  if ('response' in auth) {
    return auth.response
  }
  if (!dwhEvents.isConfigured()) {
    return { status: 409, body: { ok: false, error: 'ANALYTICS_API_TOKEN is not configured' } }
  }

  const declaredLength = Number(request.headers.get('content-length') ?? '0')
  if (declaredLength > MAX_BACKFILL_BYTES) {
    return {
      status: 413,
      body: { ok: false, error: `Upload is larger than ${MAX_BACKFILL_BYTES} bytes; split the file` }
    }
  }
  const text = await request.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_BACKFILL_BYTES) {
    return {
      status: 413,
      body: { ok: false, error: `Upload is larger than ${MAX_BACKFILL_BYTES} bytes; split the file` }
    }
  }

  const parsed = parseExportCsv(text)
  if ('error' in parsed) {
    return { status: 400, body: { ok: false, error: parsed.error } }
  }

  const uploadId = randomUUID()
  const source = (new URLSearchParams(url.search).get('source') ?? '').slice(0, 200) || null
  const env = (await config.getString('ENV')) || 'local'
  const parts = chunk(parsed.export.rows, BACKFILL_ROWS_PER_EVENT)
  let sentRows = 0
  try {
    for (let i = 0; i < parts.length; i++) {
      const body = {
        schema_version: 1,
        env,
        upload_id: uploadId,
        source,
        uploaded_at: new Date().toISOString(),
        part: i + 1,
        parts: parts.length,
        rows: parts[i]
      }
      if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_EVENT_BYTES) {
        return { status: 400, body: { ok: false, error: `part ${i + 1} is too large for one warehouse event` } }
      }
      await dwhEvents.send('export_rows', body)
      sentRows += parts[i].length
    }
  } catch (error) {
    logger.warn('Tenjin backfill upload failed', { uploadId, sentRows, error: (error as Error).message })
    // Re-uploading the same file is safe: the warehouse keeps one row per export uuid.
    return {
      status: 502,
      body: {
        ok: false,
        error: `the warehouse refused part of the upload after ${sentRows} rows; upload the file again`
      }
    }
  }

  logger.info('Tenjin backfill uploaded', { uploadId, rows: sentRows, requestedBy: auth.address })
  return {
    status: 200,
    body: {
      ok: true,
      data: { uploadId, rows: sentRows, events: parts.length, droppedColumns: parsed.export.droppedColumns }
    }
  }
}

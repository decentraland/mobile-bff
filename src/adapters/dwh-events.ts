import { IFetchComponent } from '@well-known-components/interfaces'
import { AppComponents } from '../types'

/**
 * Sender for Decentraland's generic DWH events API (decentraland/playbooks
 * `src/data/dwh-generic-events.md`): `POST` with header `x-token` and a body of exactly
 * `{ context, event, body }`. A Lambda stamps the receipt time and forwards it through Firehose
 * and Snowpipe into `SNOWPIPE.STREAM.GENERIC_TABLE`, 2–3 minutes later.
 *
 * Not `@dcl/analytics-component`, which posts the same shape: it swallows failures, and the
 * flush must know a batch did not land so it can keep the rows and retry them.
 *
 * This is the only file that knows where Tenjin rows go. A different sink (a loader-owned
 * Snowflake database) would replace this file and nothing else.
 */

export type DwhEventName = 'callbacks' | 'report_rows' | 'pull_run' | 'export_rows' | 'suppression'

export type IDwhEventsComponent = {
  isConfigured(): boolean
  /** The `context` every event is sent under, e.g. `mobile_bff#tenjin`. */
  context: string
  /** Throws unless the API accepted the event. Never logs the body. */
  send(event: DwhEventName, body: Record<string, unknown>): Promise<void>
}

// Firehose caps a record at 1,000 KiB. Callers split well below this; the check is the backstop
// that turns an oversized batch into an error here instead of a silent drop downstream.
export const MAX_EVENT_BYTES = 900 * 1024
const REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_URL = 'https://dwhgenericevents.decentraland.systems'
const DEFAULT_CONTEXT = 'dev-mobile_bff#tenjin'

type FetchInit = Parameters<IFetchComponent['fetch']>[1] & { abortController?: AbortController }

export class DwhEventsError extends Error {
  constructor(
    message: string,
    readonly status: number | null
  ) {
    super(message)
    this.name = 'DwhEventsError'
  }
}

export async function createDwhEventsComponent({
  config,
  fetch
}: Pick<AppComponents, 'config' | 'fetch'>): Promise<IDwhEventsComponent> {
  const url = (await config.getString('ANALYTICS_API_URL')) || DEFAULT_URL
  const token = (await config.getString('ANALYTICS_API_TOKEN')) || ''
  const context = (await config.getString('TENJIN_DWH_CONTEXT')) || DEFAULT_CONTEXT

  async function send(event: DwhEventName, body: Record<string, unknown>): Promise<void> {
    if (!token) {
      throw new DwhEventsError('ANALYTICS_API_TOKEN is not configured', null)
    }
    const payload = JSON.stringify({ context, event, body })
    const bytes = Buffer.byteLength(payload, 'utf8')
    if (bytes > MAX_EVENT_BYTES) {
      throw new DwhEventsError(`event ${event} is ${bytes} bytes, over the ${MAX_EVENT_BYTES}-byte cap`, null)
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const init: FetchInit = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-token': token },
        body: payload,
        abortController: controller
      }
      const response = await fetch.fetch(url, init)
      // Drained either way, so the socket goes back to the pool.
      await response.text().catch(() => '')
      if (!response.ok) {
        // A bad token answers 404 from the Lambda, not 401.
        throw new DwhEventsError(`DWH events API answered ${response.status}`, response.status)
      }
    } catch (error) {
      if (error instanceof DwhEventsError) {
        throw error
      }
      const reason = controller.signal.aborted ? `timed out after ${REQUEST_TIMEOUT_MS} ms` : (error as Error).message
      throw new DwhEventsError(`DWH events API unreachable: ${reason}`, null)
    } finally {
      clearTimeout(timeout)
    }
  }

  return {
    isConfigured: () => token.length > 0,
    context,
    send
  }
}

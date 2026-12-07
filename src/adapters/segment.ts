import { IFetchComponent } from '@well-known-components/interfaces'
import { SegmentTrack, segmentBatchBodies } from '../logic/segment'

/**
 * Sender for Segment's HTTP Tracking API (`POST /v1/batch`, the write key as the Basic-auth user),
 * the same endpoint godot-explorer's client posts to. Segment's warehouse sync loads what it
 * receives into Snowflake, one table per event under the source's schema.
 *
 * Not `@segment/analytics-node`, which queues in memory and flushes later: the callback handler
 * answers Tenjin only once Segment has the event, so a failure becomes a Tenjin retry instead of
 * a silent loss.
 *
 * Segment answers 200 to a write key it does not know and drops the events. Only Segment's
 * source debugger shows whether they arrive.
 */

export type ISegmentComponent = {
  isConfigured(): boolean
  /** Sends every message, in as few requests as fit. Throws unless Segment accepted them all. */
  track(messages: SegmentTrack[]): Promise<void>
  /** Sends that failed in a row; back to 0 on the first one that works. */
  consecutiveFailures(): number
}

export const DEFAULT_SEGMENT_BATCH_URL = 'https://api.segment.io/v1/batch'
const REQUEST_TIMEOUT_MS = 5_000
const LIBRARY = { name: 'mobile-bff', version: '1' }

type FetchInit = Parameters<IFetchComponent['fetch']>[1] & { abortController?: AbortController }

export class SegmentError extends Error {
  constructor(
    message: string,
    readonly status: number | null
  ) {
    super(message)
    this.name = 'SegmentError'
  }
}

export function createSegmentComponent(
  { fetch }: { fetch: IFetchComponent },
  options: { writeKey: string; url?: string; now?: () => Date }
): ISegmentComponent {
  const writeKey = options.writeKey.trim()
  const url = options.url || DEFAULT_SEGMENT_BATCH_URL
  const now = options.now ?? (() => new Date())
  const authorization = `Basic ${Buffer.from(`${writeKey}:`, 'utf8').toString('base64')}`
  let failures = 0

  async function post(body: string): Promise<void> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const init: FetchInit = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body,
        abortController: controller
      }
      const response = await fetch.fetch(url, init)
      // Drained either way, so the socket goes back to the pool.
      await response.text().catch(() => '')
      if (!response.ok) {
        throw new SegmentError(`Segment answered ${response.status}`, response.status)
      }
    } catch (error) {
      if (error instanceof SegmentError) {
        throw error
      }
      const reason = controller.signal.aborted ? `timed out after ${REQUEST_TIMEOUT_MS} ms` : (error as Error).message
      throw new SegmentError(`Segment unreachable: ${reason}`, null)
    } finally {
      clearTimeout(timeout)
    }
  }

  async function track(messages: SegmentTrack[]): Promise<void> {
    if (!writeKey) {
      throw new SegmentError('TENJIN_SEGMENT_WRITE_KEY is not configured', null)
    }
    try {
      for (const body of segmentBatchBodies(messages, { sentAt: now().toISOString(), library: LIBRARY })) {
        await post(body)
      }
      failures = 0
    } catch (error) {
      failures++
      throw error
    }
  }

  return {
    isConfigured: () => writeKey.length > 0,
    track,
    consecutiveFailures: () => failures
  }
}

/**
 * The pure half of sending to Segment's HTTP Tracking API: what a `track` message is and how a
 * list of them is cut into batch requests that fit the API's limits. Nothing here does I/O.
 */

/** One `track` call. Segment needs a `userId` or an `anonymousId`; the builders always set one. */
export type SegmentTrack = {
  event: string
  /** Segment drops a second message with the same id, so a retry never counts twice. */
  messageId: string
  userId?: string | null
  anonymousId?: string | null
  /** When it happened, ISO 8601. Segment uses the time it received the call when absent. */
  timestamp?: string
  properties: Record<string, unknown>
}

// Segment refuses a message over 32 KB and a batch request over 500 KB. Batches are cut with
// headroom for the envelope (`sentAt`, the brackets and commas).
export const MAX_MESSAGE_BYTES = 32 * 1000
export const MAX_BATCH_BYTES = 450 * 1000

export class SegmentPayloadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SegmentPayloadError'
  }
}

/**
 * The bodies of the `/v1/batch` requests that carry `messages`, in order. Throws on a message
 * over Segment's per-message limit instead of letting the API drop it after answering 200.
 */
export function segmentBatchBodies(
  messages: SegmentTrack[],
  options: { sentAt: string; library: { name: string; version: string } }
): string[] {
  const bodies: string[] = []
  let current: string[] = []
  let currentBytes = 0

  const close = () => {
    if (current.length > 0) {
      bodies.push(`{"sentAt":${JSON.stringify(options.sentAt)},"batch":[${current.join(',')}]}`)
      current = []
      currentBytes = 0
    }
  }

  for (const message of messages) {
    const item = JSON.stringify({
      type: 'track',
      event: message.event,
      messageId: message.messageId,
      ...(message.userId ? { userId: message.userId } : {}),
      ...(message.anonymousId ? { anonymousId: message.anonymousId } : {}),
      ...(message.timestamp ? { timestamp: message.timestamp } : {}),
      properties: message.properties,
      context: { library: options.library }
    })
    const bytes = Buffer.byteLength(item, 'utf8')
    if (bytes > MAX_MESSAGE_BYTES) {
      throw new SegmentPayloadError(`${message.event} is ${bytes} bytes, over Segment's ${MAX_MESSAGE_BYTES}`)
    }
    if (currentBytes + bytes + 1 > MAX_BATCH_BYTES) {
      close()
    }
    current.push(item)
    currentBytes += bytes + 1
  }
  close()
  return bodies
}

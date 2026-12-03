import { HandlerContextWithPath } from '../../../types'
import { CallbackKind, matchesCallbackSecret, parseCallbackQuery } from '../../../logic/tenjin'
import { callbackMessage } from '../../../logic/tenjin-segment'

// Exactly what the router answers for a path it does not know, so a wrong secret does not even
// confirm that the route exists.
const NOT_FOUND = { status: 404, body: 'Not found' }

// Send failures in a row before someone is told. One failure is Tenjin retrying; three in a row
// is Segment refusing or unreachable.
const FAILURES_BEFORE_ALERT = 3

/**
 * Tenjin S2S callbacks (installs, re-engagements, the four funnel events), one per event, from
 * Tenjin's servers. The path segment is a shared secret; Tenjin has no signing.
 *
 * The handler validates, sends the callback to Segment and only then answers 200, so nothing is
 * kept here. A retry of a callback that already landed carries the same `messageId` and Segment
 * drops it. Anything that did not reach Segment answers 5xx, which makes Tenjin retry.
 *
 * Never log the URL, the params or the secret: they carry the secret and user ids, and the
 * logger runs at every level in production.
 */
export async function tenjinCallbackHandler(
  context: HandlerContextWithPath<
    'tenjinSegment' | 'tenjinDb' | 'tenjinAlerts' | 'config' | 'logs' | 'metrics',
    '/tenjin/callback/:secret'
  >
) {
  const {
    components: { tenjinSegment, tenjinDb, tenjinAlerts, config, logs, metrics },
    params,
    url,
    request
  } = context

  const accepted = [
    await config.getString('TENJIN_CALLBACK_SECRET'),
    await config.getString('TENJIN_CALLBACK_SECRET_PREVIOUS')
  ]
  if (!matchesCallbackSecret(params.secret ?? '', accepted)) {
    metrics.increment('tenjin_callbacks_total', { kind: 'unknown', result: 'unauthorized' })
    return NOT_FOUND
  }

  const parsed = parseCallbackQuery(url.search.replace(/^\?/, ''))
  if ('error' in parsed) {
    metrics.increment('tenjin_callbacks_total', { kind: 'unknown', result: 'invalid' })
    return { status: 400, body: { ok: false, error: `invalid: ${parsed.error}` } }
  }
  const kind: CallbackKind = parsed.callback.kind

  // HEAD is answered by the GET route; a probe must not send anything.
  if (request.method === 'HEAD') {
    return { status: 200, body: { ok: true } }
  }

  if (!tenjinSegment.isConfigured()) {
    // Tenjin retries a 503, so callbacks that arrive before the write key is set are not lost
    // while its retries last.
    metrics.increment('tenjin_callbacks_total', { kind, result: 'not_configured' })
    return { status: 503, body: { ok: false, error: 'not ready' } }
  }

  const logger = logs.getLogger('tenjin-callback')
  try {
    const env = (await config.getString('ENV')) || 'local'
    await tenjinSegment.track([callbackMessage(parsed.callback, env)])
  } catch (error) {
    metrics.increment('tenjin_callbacks_total', { kind, result: 'error' })
    logger.error('Tenjin callback could not be sent to Segment', {
      kind,
      platform: parsed.callback.platform ?? 'unknown',
      error: (error as Error).message
    })
    if (tenjinSegment.consecutiveFailures() >= FAILURES_BEFORE_ALERT) {
      await tenjinAlerts.alert(
        'segment_failing',
        `${tenjinSegment.consecutiveFailures()} Tenjin callbacks in a row could not be sent to Segment (last: ${(error as Error).message}). Tenjin retries them for a while.`
      )
    }
    return { status: 502, body: { ok: false, error: 'Bad gateway' } }
  }
  metrics.increment('tenjin_callbacks_total', { kind, result: 'sent' })

  // The heartbeat only feeds the "no installs" alert and the status page: a failure here must
  // not make Tenjin send again what Segment already has.
  await tenjinDb.recordCallback(kind, parsed.callback.platform).catch((error) => {
    logger.warn('Tenjin callback heartbeat not recorded', { kind, error: (error as Error).message })
  })
  return { status: 200, body: { ok: true } }
}

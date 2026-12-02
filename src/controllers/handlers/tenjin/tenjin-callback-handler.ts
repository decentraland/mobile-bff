import { HandlerContextWithPath } from '../../../types'
import { CallbackKind, matchesCallbackSecret, parseCallbackQuery } from '../../../logic/tenjin'

// Exactly what the router answers for a path it does not know, so a wrong secret does not even
// confirm that the route exists.
const NOT_FOUND = { status: 404, body: 'Not found' }

/**
 * Tenjin S2S callbacks (installs, re-engagements, the four funnel events), one per event, from
 * Tenjin's servers. The path segment is a shared secret; Tenjin has no signing.
 *
 * The handler only validates and buffers: one insert, then 200. It answers 200 for a duplicate
 * or a suppressed person too, because anything else makes Tenjin retry something that is
 * already handled. Only a failed insert answers 500, which is exactly when a retry helps.
 *
 * Never log the URL, the params or the secret: they carry the secret and user ids, and the
 * logger runs at every level in production.
 */
export async function tenjinCallbackHandler(
  context: HandlerContextWithPath<'tenjinDb' | 'config' | 'logs' | 'metrics', '/tenjin/callback/:secret'>
) {
  const {
    components: { tenjinDb, config, logs, metrics },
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

  // HEAD is answered by the GET route; a probe must not store anything.
  if (request.method === 'HEAD') {
    return { status: 200, body: { ok: true } }
  }

  try {
    const result = await tenjinDb.insertCallback(parsed.callback)
    metrics.increment('tenjin_callbacks_total', { kind, result })
    return { status: 200, body: { ok: true } }
  } catch (error) {
    metrics.increment('tenjin_callbacks_total', { kind, result: 'error' })
    logs.getLogger('tenjin-callback').error('Tenjin callback could not be stored', {
      kind,
      platform: parsed.callback.platform ?? 'unknown',
      error: (error as Error).message
    })
    return { status: 500, body: { ok: false, error: 'Internal server error' } }
  }
}

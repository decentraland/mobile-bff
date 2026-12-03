/**
 * Creates or updates mobile-bff's S2S callbacks on one Tenjin app (godot-explorer#3403), from
 * the specs and the URL template in src/logic/tenjin.ts, so what Tenjin calls is reviewed code
 * and not hand-typed macros. Idempotent: a second run changes nothing. Callbacks are named after
 * the host they point at, so dev and prd ones can live side by side on the same app.
 *
 * Runs from a laptop with a Tenjin token whose role can manage callbacks (Developer cannot).
 * That token never goes into the service.
 *
 *   npx ts-node tools/tenjin/provision-callbacks.ts \
 *     --app <tenjin app id> --base-url https://mobile-bff.decentraland.zone \
 *     --token-file ~/.tenjin-admin-token --secret-file ~/.tenjin-callback-secret-dev \
 *     [--dry-run] [--deactivate]
 *
 * Without the -file flags it reads TENJIN_ADMIN_TOKEN and TENJIN_CALLBACK_SECRET.
 * --deactivate switches this host's callbacks off (the API has no DELETE).
 */
import {
  CALLBACK_SPECS,
  FUNNEL_EVENTS,
  MIN_CALLBACK_SECRET_LENGTH,
  S2SCallback,
  planCallbacks
} from '../../src/logic/tenjin'
import { fail, parseFlags, readSecret } from '../cli'

const API = process.env.TENJIN_API_BASE_URL || 'https://api.tenjin.com'

async function tenjin(token: string, method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const text = await response.text()
  if (!response.ok) {
    fail(`${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`)
  }
  return text ? JSON.parse(text) : {}
}

async function main() {
  const flags = parseFlags(process.argv.slice(2), ['dry-run', 'deactivate'])
  const app = flags.values.app
  const baseUrl = flags.values['base-url']
  if (!app || !baseUrl) {
    fail('usage: provision-callbacks.ts --app <tenjin app id> --base-url <https://host> [--dry-run] [--deactivate]')
  }
  if (!baseUrl.startsWith('https://')) {
    fail('--base-url must be https: the secret travels in the URL')
  }
  const token = readSecret(flags, 'token', 'TENJIN_ADMIN_TOKEN')
  const deactivate = flags.switches.has('deactivate')
  const secret = deactivate
    ? 'x'.repeat(MIN_CALLBACK_SECRET_LENGTH)
    : readSecret(flags, 'secret', 'TENJIN_CALLBACK_SECRET')
  if (secret.length < MIN_CALLBACK_SECRET_LENGTH) {
    fail(`the callback secret must be at least ${MIN_CALLBACK_SECRET_LENGTH} chars (openssl rand -hex 32)`)
  }
  const mask = (text: string) => text.split(secret).join('<secret>')

  if (!deactivate) {
    const events = await tenjin(token, 'GET', `/v2/apps/${app}/events?per_page=1000`)
    const known = new Set((events.data ?? []).map((e: any) => e.attributes?.event))
    const missing = FUNNEL_EVENTS.filter((e) => !known.has(e))
    if (missing.length > 0) {
      console.warn(
        `warning: Tenjin has never received ${missing.join(', ')} on this app; those callbacks cannot fire yet`
      )
    }
  }

  const listed = await tenjin(token, 'GET', `/v2/apps/${app}/s2s_callbacks?per_page=1000`)
  const existing: S2SCallback[] = (listed.data ?? []).map((item: any) => ({ id: item.id, ...item.attributes }))
  const plan = planCallbacks(existing, { baseUrl, secret, deactivate })

  console.log(
    `${CALLBACK_SPECS.length} callbacks for app ${app} → ${new URL(baseUrl).host}${flags.switches.has('dry-run') ? ' (dry run)' : ''}`
  )
  for (const step of plan) {
    switch (step.op) {
      case 'create':
        console.log(`  create     ${step.desired.name}\n             ${mask(step.desired.url)}`)
        break
      case 'update':
        console.log(`  update     ${step.desired.name} (${step.changed.join(', ')})`)
        break
      case 'unchanged':
        console.log(`  unchanged  ${step.desired.name}`)
        break
      case 'deactivate':
        console.log(`  deactivate ${step.name}`)
        break
    }
  }
  if (plan.length === 0) {
    console.log('  nothing to do')
  }
  if (flags.switches.has('dry-run')) {
    return
  }

  for (const step of plan) {
    if (step.op === 'create') {
      const created = await tenjin(token, 'POST', `/v2/apps/${app}/s2s_callbacks`, step.desired)
      console.log(`created ${step.desired.name} → ${created.data?.id}`)
    } else if (step.op === 'update') {
      await tenjin(token, 'PATCH', `/v2/apps/${app}/s2s_callbacks/${step.id}`, step.desired)
      console.log(`updated ${step.desired.name}`)
    } else if (step.op === 'deactivate') {
      await tenjin(token, 'PATCH', `/v2/apps/${app}/s2s_callbacks/${step.id}`, { active: false })
      console.log(`deactivated ${step.name}`)
    }
  }
  console.log('Check Callbacks → Callback Health in the Tenjin dashboard once events start flowing.')
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)))

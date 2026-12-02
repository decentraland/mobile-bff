/**
 * Downloads Tenjin raw data exports (user-level installs and custom events) for one app and a
 * date range, ready to upload to `POST /backoffice/tenjin/backfill` (godot-explorer#3403).
 *
 *   npx ts-node tools/tenjin/export-download.ts --app <tenjin app id> \
 *     --from 2026-11-26 --to 2026-12-10 --out ./tenjin-exports --token-file ~/.tenjin-admin-token \
 *     [--groups installs,custom_events]
 *
 * Without --token-file it reads TENJIN_ADMIN_TOKEN. One export per ≤30-day window, one at a
 * time (Tenjin refuses too many open exports), each downloaded right away (files expire 24 h
 * after creation). Files larger than the backfill endpoint accepts are split into parts that
 * repeat the header. The output holds ad ids and IPs until the upload drops them: keep it off
 * shared drives and delete it once uploaded.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { addDays, parseCsv, utcDay } from '../../src/logic/tenjin'
import { fail, parseFlags, readSecret } from '../cli'

const API = (process.env.TENJIN_API_BASE_URL || 'https://api.tenjin.com') + '/data_exports'
const MAX_DAYS_PER_EXPORT = 30
const POLL_MS = 15_000
const MAX_WAIT_MS = 60 * 60 * 1000
// Below the endpoint's 16 MiB cap with room to spare.
const MAX_PART_BYTES = 8 * 1024 * 1024

async function api(token: string, method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const text = await response.text()
  if (!response.ok) {
    fail(`${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`)
  }
  return JSON.parse(text)
}

/** The file's presigned S3 URL: the API path answers 303, and S3 must not get the bearer token. */
async function presignedUrl(token: string, exportId: string, file: { s3_uri: string; download_url?: string }) {
  const encoded = Buffer.from(file.s3_uri, 'utf8').toString('base64url')
  const candidates = [
    file.download_url?.startsWith('http') ? file.download_url : undefined,
    file.download_url?.startsWith('/') ? `https://api.tenjin.com${file.download_url}` : undefined,
    `${API}/v1/exports/${exportId}/files/${encoded}/download`
  ].filter((c): c is string => !!c)
  for (const candidate of candidates) {
    const response = await fetch(candidate, { headers: { Authorization: `Bearer ${token}` }, redirect: 'manual' })
    await response.text().catch(() => '')
    const location = response.headers.get('location')
    if (response.status === 303 && location) {
      return location
    }
  }
  fail(`no download link answered 303 for ${file.s3_uri}`)
}

function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

/** Splits a CSV on record boundaries (never inside a quoted newline), repeating the header. */
function splitCsv(text: string): string[] {
  const records = parseCsv(text)
  const header = records[0].map(csvField).join(',') + '\n'
  const parts: string[] = []
  let current = header
  for (const record of records.slice(1)) {
    const line = record.map(csvField).join(',') + '\n'
    if (current.length > header.length && Buffer.byteLength(current + line, 'utf8') > MAX_PART_BYTES) {
      parts.push(current)
      current = header
    }
    current += line
  }
  if (current.length > header.length) {
    parts.push(current)
  }
  return parts
}

async function main() {
  const flags = parseFlags(process.argv.slice(2))
  const { app, from, out } = flags.values
  let to = flags.values.to
  if (!app || !from || !to || !out) {
    fail(
      'usage: export-download.ts --app <id> --from YYYY-MM-DD --to YYYY-MM-DD --out <dir> [--groups installs,custom_events]'
    )
  }
  const yesterday = addDays(utcDay(new Date()), -1)
  if (to > yesterday) {
    console.warn(`--to is today or later; using ${yesterday} (an export ending today is limited and incomplete)`)
    to = yesterday
  }
  const token = readSecret(flags, 'token', 'TENJIN_ADMIN_TOKEN')
  const groups = (flags.values.groups || 'installs,custom_events').split(',')
  mkdirSync(out, { recursive: true })

  for (let start = from; start <= to; start = addDays(start, MAX_DAYS_PER_EXPORT)) {
    const end = [addDays(start, MAX_DAYS_PER_EXPORT - 1), to].sort()[0]
    const created = await api(token, 'POST', '/v1/exports', {
      app_id: app,
      start_date: start,
      end_date: end,
      event_type_groups: groups,
      ad_network_ids: [],
      limited_rows: false
    })
    console.log(`export ${created.id}: ${start} → ${end}, waiting…`)

    let current = created
    const deadline = Date.now() + MAX_WAIT_MS
    while (current.status !== 'completed') {
      if (current.status === 'failed') {
        fail(`export ${created.id} failed`)
      }
      if (Date.now() > deadline) {
        fail(`export ${created.id} still ${current.status} after an hour; rerun this window later`)
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS))
      current = await api(token, 'GET', `/v1/exports/${created.id}`)
    }

    for (const file of current.files ?? []) {
      const name = String(file.s3_uri).split('/').pop() ?? `${created.id}.csv`
      if (name.endsWith('_meta.csv')) {
        continue
      }
      const response = await fetch(await presignedUrl(token, created.id, file))
      if (!response.ok) {
        fail(`downloading ${name} answered ${response.status}`)
      }
      const parts = splitCsv(await response.text())
      parts.forEach((part, index) => {
        const partName = parts.length === 1 ? name : name.replace(/\.csv$/, `.part${index + 1}.csv`)
        writeFileSync(join(out, partName), part, { mode: 0o600 })
        console.log(`  ${join(out, partName)} (${Buffer.byteLength(part, 'utf8')} bytes)`)
      })
    }
  }
  console.log(
    'Upload each file with tools/backoffice-request.ts to POST /backoffice/tenjin/backfill, then delete them.'
  )
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)))

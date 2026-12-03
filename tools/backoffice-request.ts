/**
 * Sends one signed-fetch (ADR-44) request to a backoffice endpoint, signed by a wallet whose
 * address is in the target environment's ALLOWED_USERS. For driving endpoints that have no UI
 * in mobile-hub yet, e.g. the Tenjin ones.
 *
 *   npx ts-node tools/backoffice-request.ts --generate-key ~/.mobile-bff-backoffice-key
 *     → writes a new private key (mode 600) and prints its address, to add to ALLOWED_USERS
 *
 *   npx ts-node tools/backoffice-request.ts GET https://mobile-bff.decentraland.zone/backoffice/tenjin/status \
 *     --key-file ~/.mobile-bff-backoffice-key
 *   npx ts-node tools/backoffice-request.ts POST <url> --json '{"from":"2026-11-26","to":"2026-11-30"}'
 *   npx ts-node tools/backoffice-request.ts POST <url>?source=x.csv --file x.csv --content-type text/csv
 *
 * Without --key-file it reads BACKOFFICE_PRIVATE_KEY.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { secp256k1 } from 'ethereum-cryptography/secp256k1'
import { AUTH_CHAIN_HEADER_PREFIX, AUTH_METADATA_HEADER, AUTH_TIMESTAMP_HEADER, Authenticator } from '@dcl/crypto'
import { computeAddress, createUnsafeIdentity } from '@dcl/crypto/dist/crypto'
import { fail, parseFlags, readSecret } from './cli'

function identityFromKey(hexKey: string) {
  const privateKey = Buffer.from(hexKey.replace(/^0x/, ''), 'hex')
  if (privateKey.length !== 32) {
    fail('the private key must be 32 bytes of hex')
  }
  const publicKey = secp256k1.getPublicKey(privateKey, false).slice(1)
  return {
    privateKey: privateKey.toString('hex'),
    publicKey: Buffer.from(publicKey).toString('hex'),
    address: computeAddress(publicKey)
  }
}

async function main() {
  const flags = parseFlags(process.argv.slice(2))

  if (flags.values['generate-key']) {
    const fresh = createUnsafeIdentity()
    writeFileSync(flags.values['generate-key'].replace(/^~(?=\/)/, process.env.HOME ?? '~'), fresh.privateKey + '\n', {
      mode: 0o600,
      flag: 'wx'
    })
    console.log(`address: ${fresh.address}`)
    console.log('Add it to ALLOWED_USERS where you want to use it. The key file never leaves this machine.')
    return
  }

  const [method, target] = flags.positional
  if (!method || !target) {
    fail('usage: backoffice-request.ts <METHOD> <url> [--json <body> | --file <path> --content-type <type>]')
  }
  const url = new URL(target)
  const account = identityFromKey(readSecret(flags, 'key', 'BACKOFFICE_PRIVATE_KEY'))
  const ephemeral = createUnsafeIdentity()
  const identity = await Authenticator.initializeAuthChain(account.address, ephemeral, 10, async (message) =>
    Authenticator.createSignature(account, message)
  )

  // The signed payload: method, path and timestamp lowercased, then the metadata verbatim.
  const timestamp = Date.now()
  const metadata = '{}'
  const payload = [method.toLowerCase(), url.pathname.toLowerCase(), String(timestamp), metadata].join(':')
  const headers: Record<string, string> = {
    [AUTH_TIMESTAMP_HEADER]: String(timestamp),
    [AUTH_METADATA_HEADER]: metadata
  }
  Authenticator.signPayload(identity, payload).forEach((link, index) => {
    headers[`${AUTH_CHAIN_HEADER_PREFIX}${index}`] = JSON.stringify(link)
  })

  let body: string | Buffer | undefined
  if (flags.values.json !== undefined) {
    body = flags.values.json
    headers['content-type'] = 'application/json'
  } else if (flags.values.file) {
    body = readFileSync(flags.values.file)
    headers['content-type'] = flags.values['content-type'] || 'application/octet-stream'
  }

  const response = await fetch(url, { method: method.toUpperCase(), headers, body })
  const text = await response.text()
  console.log(`${response.status} ${response.statusText}`)
  try {
    console.log(JSON.stringify(JSON.parse(text), null, 2))
  } catch {
    console.log(text)
  }
  if (!response.ok) {
    process.exitCode = 1
  }
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)))

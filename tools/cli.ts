import { readFileSync } from 'node:fs'

/** Shared bits of the laptop tools: flag parsing and reading secrets without shell history. */

export type Flags = { positional: string[]; values: Record<string, string>; switches: Set<string> }

/** `--name value`, `--name=value` and bare `--switch` flags; everything else is positional. */
export function parseFlags(argv: string[], switchNames: string[] = []): Flags {
  const flags: Flags = { positional: [], values: {}, switches: new Set() }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      flags.positional.push(arg)
      continue
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2)
    if (switchNames.includes(name)) {
      flags.switches.add(name)
    } else if (inline !== undefined) {
      flags.values[name] = inline
    } else {
      flags.values[name] = argv[++i] ?? ''
    }
  }
  return flags
}

/** A secret from `--<flag>-file <path>` or, failing that, the environment variable. */
export function readSecret(flags: Flags, flag: string, envName: string): string {
  const file = flags.values[`${flag}-file`]
  const value = file ? readFileSync(file.replace(/^~(?=\/)/, process.env.HOME ?? '~'), 'utf8') : process.env[envName]
  const trimmed = (value ?? '').trim()
  if (!trimmed) {
    fail(`set ${envName} or pass --${flag}-file <path>`)
  }
  return trimmed
}

export function fail(message: string): never {
  console.error(`error: ${message}`)
  process.exit(1)
}

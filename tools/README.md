# Tools

Scripts run from a laptop, never by the service: `tsconfig.json` only compiles `src/`, so none
of this ships in the image. Run them with `npx ts-node tools/<path>.ts`; type-check them with
`npx tsc -p tools/tsconfig.json`.

Secrets are read from files (`--token-file`, `--secret-file`, `--key-file`) so they stay out of
shell history, or from the environment variable each script names.

| Script | What it does | Needs |
|---|---|---|
| `backoffice-request.ts` | Sends one signed-fetch (ADR-44) request to a backoffice endpoint. `--generate-key <file>` creates a wallet for it and prints the address to add to `ALLOWED_USERS` | A private key whose address is in the target's `ALLOWED_USERS` |
| `tenjin/provision-callbacks.ts` | Creates or updates the six S2S callbacks on a Tenjin app pointing at a host, from `src/logic/tenjin.ts`. `--dry-run` shows the plan, `--deactivate` switches that host's callbacks off | A Tenjin token whose role can manage callbacks; the callback secret of the target environment |
| `tenjin/export-download.ts` | Downloads Tenjin raw exports (installs + custom events) for an app and a date range, split for the backfill endpoint | A Tenjin token that can create raw exports |

How they fit together: [docs/tenjin.md](../docs/tenjin.md).

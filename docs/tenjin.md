# Tenjin → warehouse

Tenjin knows which ad brought each install of the mobile explorer and what each campaign cost;
Segment knows what the person did afterwards. This pipeline lands Tenjin's side in Snowflake so
the two can be joined (decentraland/godot-explorer#3403): CPA, D1 retention and the funnel by
channel and campaign.

```
Tenjin ─S2S callback (GET, secret in path)─▶ /tenjin/callback/:secret ─▶ tenjin_callbacks (Postgres buffer)
                                                                              │ flush, every 10 min
Tenjin Reporting API ◀─ daily pull, 03:00 UTC ─┐                              ▼
  (spend, skan_apple, skan_ad_network)         └──────────▶ generic DWH events API (context mobile_bff#tenjin)
                                                                              │ Firehose + Snowpipe, 2–3 min
                                                                              ▼
                                                      SNOWPIPE.STREAM.GENERIC_TABLE ─▶ dbt (dwh-next)
```

- **Callbacks.** Tenjin calls the service once per install (`open` / `ping_on_first`),
  re-engagement (`open` / `notify_on_reengagement`) and funnel event (`eula_accepted`,
  `login_success`, `first_move_in_world`, `first_social_action`), per app. The handler keeps an
  allow-list of values (no ad ids, IPs or user agents ever reach it: the URL template does not
  ask for them), dedupes Tenjin's retries and buffers the row.
- **Flush.** Every `TENJIN_FLUSH_INTERVAL_MS`, batches of buffered callbacks become `callbacks`
  events. Claims are written into the rows, so replicas never send the same batch; a batch whose
  send was not confirmed returns to the queue after the lease. Flushed rows are purged after
  `TENJIN_BUFFER_RETENTION_DAYS`, and any row after 30 days.
- **Daily pull.** From `TENJIN_REPORT_PULL_HOUR_UTC` on, one replica claims the day and re-reads
  spend for D-7…D-1 and SKAN for D-30…D-1, one `report_rows` event per page and one `pull_run`
  summary. The warehouse keeps the latest pull per key.
- **Events in the warehouse** (`event_name` in `stg_snowpipe_generic_table`, body in `event_body`):
  `callbacks`, `report_rows`, `pull_run`, `export_rows` (backfill), `suppression`. Every body has
  `schema_version` and `env`; dedupe on `dedupe_key` (callbacks) and `uuid` (export rows), never on
  the warehouse's own `event_id`, which changes when a row is re-sent.

Every part is dormant until configured. Configuration is in `.env.default` (Tenjin section);
secrets come from SSM through `decentraland/definitions`.

| Secret | SSM parameter | Without it |
|---|---|---|
| `TENJIN_CALLBACK_SECRET` | `ops-param-mobile-bff-tenjin-callback-secret` | The callback route answers 404 |
| `ANALYTICS_API_TOKEN` | `ops-param-dwh_generic_events_token` (shared) | Callbacks buffer; nothing is sent |
| `TENJIN_API_TOKEN` | `ops-param-mobile-bff-tenjin-api-token` | No report pull |
| `TENJIN_ALERT_SLACK_WEBHOOK_URL` | `ops-param-mobile-bff-tenjin-alerts-webhook` | Alerts are only logged |

Plain env per environment: `TENJIN_APP_IDS`, `TENJIN_DWH_CONTEXT` (`mobile_bff#tenjin` on prd,
`dev-mobile_bff#tenjin` on dev), `ANALYTICS_API_URL`.

## Tools

Backoffice endpoints need a signed fetch from a wallet in `ALLOWED_USERS`;
`tools/backoffice-request.ts` sends one. The Tenjin-side steps need a Tenjin token whose role
can manage callbacks and exports, used from a laptop only. See `tools/README.md`.

## Runbooks

### Check the pipeline

`GET /backoffice/tenjin/status`: what is configured, the buffer (unflushed rows, age of the
oldest, latest callback per kind and platform) and the last runs with their errors. Metrics:
`tenjin_callbacks_total{kind,result}`, `tenjin_flush_rows_total{result}`,
`tenjin_buffer_unflushed_rows`, `tenjin_buffer_oldest_unflushed_seconds`,
`tenjin_report_pulls_total{report,result}`, `tenjin_report_rows_total{report}`. In Tenjin:
Callbacks → Callback Health shows delivery errors per callback.

### Point callbacks at an environment

1. The environment has `TENJIN_CALLBACK_SECRET` and the route answers: a request with a wrong
   secret gets 404, one with the real secret and `?k=event&event=probe` gets 200 (`HEAD` stores
   nothing).
2. `tools/tenjin/provision-callbacks.ts --app <id> --base-url https://<host> --dry-run`, then
   without `--dry-run`, once per Tenjin app (Android and iOS are separate apps).
3. Watch status for rows per kind and platform; check Callback Health the next day.

Moving from dev to prd: provision prd, confirm rows arrive there, then run the same tool with
`--deactivate --base-url https://<dev host>`.

### Rotate the callback secret

1. Copy the current value to a new SSM parameter (e.g. `ops-param-mobile-bff-tenjin-callback-secret-previous`)
   and map it to `TENJIN_CALLBACK_SECRET_PREVIOUS` in `decentraland/definitions`; it is not wired by
   default.
2. Put the new value in `ops-param-mobile-bff-tenjin-callback-secret` and redeploy: ECS reads SSM
   only when a task starts. Both values are accepted now.
3. Re-run the provisioning tool with the new secret (it patches the URLs).
4. After 48 h, drop the `_PREVIOUS` mapping from definitions and delete that parameter.

### A daily pull failed

The pull retries every 30 minutes, three times, then alerts. Read `lastError` in status, fix the
cause (an expired or revoked token answers 401/403/498 and alerts at once; a Tenjin outage is a
5xx), then re-pull the missed days with `POST /backoffice/tenjin/reports/pull
{"from":"…","to":"…"}`. Re-pulling is always safe.

### The buffer is not draining

Alert "callbacks have waited more than 2 h": the generic events API is refusing or unreachable.
Rows wait in Postgres and go out on the next flush once it recovers; `POST
/backoffice/tenjin/flush` forces one. Check that `ANALYTICS_API_TOKEN` is the current shared token
(a bad token answers 404, not 401).

### No installs for 12 hours

Callbacks stopped: check Callback Health in Tenjin, that the route answers (a deploy that dropped
the secret answers 404), and that the callbacks are still active. Then recover the gap with a
backfill.

### Backfill, or recover lost callbacks

1. `tools/tenjin/export-download.ts --app <id> --from <day> --to <day> --out <dir>` per app.
2. Upload each file: `tools/backoffice-request.ts POST <host>/backoffice/tenjin/backfill?source=<file>
   --file <file> --content-type text/csv`.
3. Delete the files: they hold ad ids and IPs until the upload drops them.

Uploading a file twice is safe (one row per export `uuid` in the warehouse). Tenjin keeps
user-level raw data for a limited time (90–180 days), so backfill early.

### A deletion request

1. `POST /backoffice/tenjin/suppressions {"customer_user_id": "…", "reason": "tenjin_request"}`
   (or `analytics_installation_id`, or both). Buffered rows are deleted, later callbacks are not
   stored, and the warehouse staging filters the ids out once the `suppression` event lands.
2. Ask data-platform to delete the raw rows from `SNOWPIPE.STREAM.GENERIC_TABLE` (context
   `mobile_bff#tenjin`, matching ids in `event_body`): the table is shared and only they can.
3. If the request did not come from Tenjin, email privacy@tenjin.com with the identifiers so
   Tenjin erases its own copy.
4. Record the date of each step.

### Turn it off

SSM cannot hold an empty value, and the stack fails if a mapped parameter is missing, so "empty
the secret" is not an option where values come from SSM. In order of reach:

| To stop | Do | Takes effect |
|---|---|---|
| Callbacks arriving | `provision-callbacks.ts --deactivate --base-url https://<host>` | At once, no deploy |
| Callbacks being accepted | Set `ops-param-mobile-bff-tenjin-callback-secret` to `off` (any value under 32 chars counts as not configured) | Next deploy |
| Sending to the warehouse | `TENJIN_FLUSH_INTERVAL_MS: '0'` in definitions; rows stay buffered and expire after 30 days | Next deploy |
| The daily pull | `TENJIN_REPORT_CHECK_INTERVAL_MS: '0'` in definitions, or revoke the token in Tenjin (pulls then fail and alert) | Next deploy / at once |
| All of it | Remove the Tenjin mappings from `getSsmParameters` in definitions; the parameters can stay | Next deploy |

The three tables are additive and harmless to leave; the migration has a `down` if they must go.
What is already in the warehouse stays (see the deletion runbook).

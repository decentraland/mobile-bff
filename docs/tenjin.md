# Tenjin → Segment → warehouse

Tenjin knows which ad brought each install of the mobile explorer and what each campaign cost;
Segment knows what the person did afterwards. This pipeline sends Tenjin's side to a Segment
source of its own, so Segment's warehouse sync lands it in Snowflake next to the app's events
(decentraland/godot-explorer#3403): CPA, D1 retention and the funnel by channel and campaign.

```
Tenjin ─S2S callback (POST, secret in path)─▶ /tenjin/callback/:secret ──┐ one track per callback,
                                                                          │ before answering 200
Tenjin Reporting API ◀─ daily pull, 01:30 UTC ─▶ rows + pull runs ────────┤
  (spend, skan_apple, skan_ad_network)                                    ▼
                                              Segment source "mobile-bff Tenjin" (TENJIN_SEGMENT_WRITE_KEY)
                                                                          │ warehouse sync, every 2 h at ~:05 past odd UTC hours
                                                                          ▼
                                              SEGMENT.<source schema>, one table per event ─▶ dbt (dwh-next)
```

- **Callbacks.** Tenjin calls the service once per install (`open` / `ping_on_first`),
  re-engagement (`open` / `notify_on_reengagement`) and funnel event (`eula_accepted`,
  `login_success`, `first_move_in_world`, `first_social_action`), per app. The handler keeps an
  allow-list of values (no ad ids, IPs or user agents ever reach it: the URL template does not
  ask for them), sends one Segment `track` and answers 200 only once Segment accepted it. If
  Segment fails the answer is 502 and Tenjin retries; a retry carries the same `messageId`, so
  Segment keeps one copy. Nothing about a callback is stored in the service.
- **Daily pull.** From `TENJIN_REPORT_PULL_TIME_UTC` (01:30) on, one replica claims the day and
  re-reads spend for D-7…D-1 and SKAN for D-30…D-1: every row is one event, plus one
  `Tenjin Pull Run` per report. 01:30 and its retries (30 minutes apart, three attempts) land in
  Segment's 03:05 warehouse load, before the 04:00 UTC dbt build.
- **Watchdog.** No install callback for 12 hours raises an alert, once installs have ever
  arrived. It reads `tenjin_callback_heartbeats`: one row per kind and platform with the time
  of the latest callback, and no ids. That and the daily claims (`tenjin_job_runs`) are all the
  pipeline keeps in Postgres.

Every part is dormant until configured. Configuration is in `.env.default` (Tenjin section);
secrets come from SSM through `decentraland/definitions`.

## In the warehouse

Segment makes one table per event under the source's schema, one column per property, plus
its own (`id` = `messageId`, `user_id`, `anonymous_id`, `timestamp`, `received_at`…). Every
event has `env` (`dev`, `prd`) and `schema_version`. The builders are in
`src/logic/tenjin-segment.ts`.

| Event → table | Who | What |
|---|---|---|
| `Tenjin Install` → `tenjin_install`, `Tenjin Reattribution` → `tenjin_reattribution`, `Tenjin Event` → `tenjin_event` | `user_id` = `customer_user_id`, which the 1.x client sets to its own Segment `user_id`; `anonymous_id` = Tenjin's `analytics_installation_id` | One per callback. `tenjin_event` (`open`, `login_success`…), `platform`, `ad_network`, `campaign_id`, `tenjin_campaign_id`, `campaign_name`, `site_id`, `creative_name`, `is_organic`, `country`, `event_time`, `acquired_at`, `engaged_at`, `dedupe_key` |
| `Tenjin Spend Row` → `tenjin_spend_row`, `Tenjin SKAN Row` → `tenjin_skan_row` | `anonymous_id` = `tenjin-reports` | One per report row: Tenjin's columns as they come (`report_date` is Tenjin's `date`), plus `report`, `pull_id`, `window_start`, `window_end` |
| `Tenjin Pull Run` → `tenjin_pull_run` | `anonymous_id` = `tenjin-reports` | One per report and pull: `status` (`ok`/`failed`), `rows`, `pages`, the window, `error` |

For staging: dedupe callbacks on `id` (it is the `dedupe_key`). A pull re-reads days it already
sent, so for each report and `report_date` keep the rows of the latest `pull_id` whose
`tenjin_pull_run` for that report says `ok` and whose window covers the day.

## Configuration

| Secret | SSM parameter | Without it |
|---|---|---|
| `TENJIN_CALLBACK_SECRET` | `ops-param-mobile-bff-tenjin-callback-secret` | The callback route answers 404 |
| `TENJIN_SEGMENT_WRITE_KEY` | `ops-param-mobile-bff-tenjin-segment-write-key` | Callbacks answer 503 (Tenjin retries); no report pull |
| `TENJIN_API_TOKEN` | `ops-param-mobile-bff-tenjin-api-token` | No report pull |
| `TENJIN_ALERT_SLACK_WEBHOOK_URL` | `ops-param-mobile-bff-tenjin-alerts-webhook` (not mapped yet) | Alerts are only logged |

Plain env: `TENJIN_APP_IDS` (Android and iOS, comma-separated). `env` on every event comes from
`ENV`.

The Segment source is an **HTTP API** source in Decentraland's workspace, connected to the
Snowflake warehouse and to nothing else; its slug becomes the schema (e.g. `mobile_bff_tenjin`).
It is its own source, not the explorer's: separate key, separate schema, and no risk of feeding
the explorer's other destinations. dev and prd may share it (every event carries `env`) or have
one each. **Segment answers 200 to a write key it does not know and drops the events**: after
setting or rotating the key, check the source's Debugger in Segment.

## Tools

Backoffice endpoints need a signed fetch from a wallet in `ALLOWED_USERS`;
`tools/backoffice-request.ts` sends one. Provisioning the callbacks needs a Tenjin token whose
role can manage them, used from a laptop only. See `tools/README.md`.

## Runbooks

### Check the pipeline

`GET /backoffice/tenjin/status`: what is configured, when the last callback of each kind arrived
per platform, when the daily pull starts, and the last runs with their errors. Metrics:
`tenjin_callbacks_total{kind,result}` (`sent`, `invalid`, `unauthorized`, `not_configured`,
`error`), `tenjin_report_pulls_total{report,result}`, `tenjin_report_rows_total{report}`. In
Segment: the source's Debugger shows events as they arrive. In Tenjin: Callbacks → Callback
Health shows delivery errors per callback.

### Point callbacks at an environment

1. The environment has `TENJIN_CALLBACK_SECRET` and `TENJIN_SEGMENT_WRITE_KEY`, and the route
   answers: a request with a wrong secret gets 404;
   `HEAD /tenjin/callback/<secret>?k=event&event=probe` gets 200 and sends nothing.
2. `tools/tenjin/provision-callbacks.ts --app <id> --base-url https://<host> --dry-run`, then
   without `--dry-run`, once per Tenjin app (Android and iOS are separate apps).
3. Watch status and the Segment debugger for events per kind and platform; check Callback
   Health the next day.

Moving from dev to prd: provision prd, confirm events arrive with `env = prd`, then run the same
tool with `--deactivate --base-url https://<dev host>`.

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
5xx; `Segment answered …` is Segment), then re-pull the missed days with `POST
/backoffice/tenjin/reports/pull {"from":"…","to":"…"}`. Re-pulling is always safe.

### Segment is refusing callbacks

Alert "N Tenjin callbacks in a row could not be sent to Segment": callbacks answer 502 and
Tenjin retries them for a while (its docs do not say how long). Check Segment's status page and
that the write key is the current one. Callbacks Tenjin gave up retrying are not recovered:
their installs still show in the spend report's counts, not per person.

### No installs for 12 hours

Callbacks stopped: check Callback Health in Tenjin, that the route answers (a deploy that dropped
the secret answers 404, one without the write key 503), and that the callbacks are still active.

### A deletion request

1. Callbacks carry the person's Segment `user_id`, so the Segment user deletion that covers the
   app's own events (by `userId`, workspace-wide) covers these too. Ask data-platform to confirm
   it also removed the rows from this source's Snowflake schema.
2. If the request did not come from Tenjin, email privacy@tenjin.com with the identifiers so
   Tenjin erases its own copy.
3. Nothing to delete in mobile-bff: it keeps no callback and no id. Record the date of each
   step.

### Turn it off

SSM cannot hold an empty value, and the stack fails if a mapped parameter is missing, so "empty
the secret" is not an option where values come from SSM. In order of reach:

| To stop | Do | Takes effect |
|---|---|---|
| Callbacks arriving | `provision-callbacks.ts --deactivate --base-url https://<host>` | At once, no deploy |
| Rows reaching Snowflake | Disconnect the source from the warehouse in Segment | At once, no deploy |
| Callbacks being accepted | Set `ops-param-mobile-bff-tenjin-callback-secret` to `off` (any value under 32 chars counts as not configured) | Next deploy |
| The daily pull | `TENJIN_CHECK_INTERVAL_MS: '0'` in definitions (also stops the watchdog), or revoke the token in Tenjin (pulls then fail and alert) | Next deploy / at once |
| All of it | Remove the Tenjin mappings from `getSsmParameters` in definitions; the parameters can stay | Next deploy |

The two Postgres tables are tiny and hold no ids; the migrations have a `down` if they must go.
What is already in the warehouse stays (see the deletion runbook).

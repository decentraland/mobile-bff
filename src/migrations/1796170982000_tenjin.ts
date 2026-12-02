import { MigrationBuilder, ColumnDefinitions } from 'node-pg-migrate'

export const shorthands: ColumnDefinitions | undefined = undefined

// Tenjin attribution and ad spend into the warehouse (decentraland/godot-explorer#3403).
//
// tenjin_callbacks is a buffer, not a record: Tenjin's S2S callbacks land here so the public
// handler only does one insert, Tenjin's retries collapse on dedupe_key, and a flush job sends
// the rows to the warehouse in batches. Rows are purged a few days after they are flushed.
//
// tenjin_job_runs is the "once per period" claim for scheduled work. More than one replica can
// be up (a rolling deploy always overlaps two), and an in-process timer alone would pull the
// day's reports once per replica.
//
// tenjin_suppressions holds deletion requests, so a later callback for the same person is not
// stored again and the warehouse copy can be filtered and deleted.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable('tenjin_callbacks', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    dedupe_key: { type: 'text', notNull: true, unique: true },
    kind: { type: 'text', notNull: true },
    event: { type: 'text', notNull: true },
    platform: { type: 'text', notNull: false },
    bundle_id: { type: 'text', notNull: false },
    customer_user_id: { type: 'text', notNull: false },
    analytics_installation_id: { type: 'text', notNull: false },
    event_time: { type: 'timestamptz', notNull: false },
    // The allow-listed query parameters as received (empty and unfilled macros as null), so a
    // format change on Tenjin's side never loses a value the typed columns could not parse.
    params: { type: 'jsonb', notNull: true },
    received_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    // The flush lease: set when a batch is claimed, cleared again if it was never confirmed.
    claimed_at: { type: 'timestamptz', notNull: false },
    flush_attempts: { type: 'integer', notNull: true, default: 0 },
    flushed_at: { type: 'timestamptz', notNull: false }
  })
  pgm.addConstraint('tenjin_callbacks', 'tenjin_callbacks_kind_check', {
    check: "kind IN ('install', 'reattribution', 'event')"
  })
  // Claim order for the flush; only unflushed rows are ever scanned.
  pgm.createIndex('tenjin_callbacks', ['received_at', 'id'], {
    name: 'tenjin_callbacks_unflushed_index',
    where: 'flushed_at IS NULL'
  })
  // Deletion requests arrive by either identifier.
  pgm.createIndex('tenjin_callbacks', ['customer_user_id'], { name: 'tenjin_callbacks_customer_user_id_index' })
  pgm.createIndex('tenjin_callbacks', ['analytics_installation_id'], {
    name: 'tenjin_callbacks_analytics_installation_id_index'
  })

  pgm.createTable('tenjin_job_runs', {
    job: { type: 'text', notNull: true },
    period: { type: 'text', notNull: true },
    claimed_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    finished_at: { type: 'timestamptz', notNull: false },
    attempts: { type: 'integer', notNull: true, default: 1 },
    last_error: { type: 'text', notNull: false },
    report: { type: 'jsonb', notNull: false }
  })
  pgm.addConstraint('tenjin_job_runs', 'tenjin_job_runs_pkey', { primaryKey: ['job', 'period'] })

  pgm.createTable('tenjin_suppressions', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    customer_user_id: { type: 'text', notNull: false },
    analytics_installation_id: { type: 'text', notNull: false },
    reason: { type: 'text', notNull: true },
    requested_by: { type: 'text', notNull: true },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    // When the suppression was forwarded to the warehouse, which filters the id out in staging.
    sent_at: { type: 'timestamptz', notNull: false }
  })
  pgm.addConstraint('tenjin_suppressions', 'tenjin_suppressions_identifier_check', {
    check: 'customer_user_id IS NOT NULL OR analytics_installation_id IS NOT NULL'
  })
  pgm.addConstraint('tenjin_suppressions', 'tenjin_suppressions_reason_check', {
    check: "reason IN ('tenjin_request', 'account_deletion', 'manual')"
  })
  pgm.createIndex('tenjin_suppressions', ['customer_user_id'], { name: 'tenjin_suppressions_customer_user_id_index' })
  pgm.createIndex('tenjin_suppressions', ['analytics_installation_id'], {
    name: 'tenjin_suppressions_analytics_installation_id_index'
  })
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable('tenjin_suppressions')
  pgm.dropTable('tenjin_job_runs')
  pgm.dropTable('tenjin_callbacks')
}

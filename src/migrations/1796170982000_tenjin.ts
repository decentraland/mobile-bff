import { MigrationBuilder, ColumnDefinitions } from 'node-pg-migrate'

export const shorthands: ColumnDefinitions | undefined = undefined

// Tenjin attribution and ad spend into the warehouse (decentraland/godot-explorer#3403).
//
// tenjin_job_runs is the "once per period" claim for scheduled work. More than one replica can
// be up (a rolling deploy always overlaps two), and an in-process timer alone would pull the
// day's reports once per replica.
//
// An earlier version of this migration also created a callback buffer and a suppressions table;
// it ran on dev only, and 1796315033000_tenjin_segment drops them there.
export async function up(pgm: MigrationBuilder): Promise<void> {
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
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable('tenjin_job_runs')
}

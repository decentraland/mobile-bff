import { MigrationBuilder, ColumnDefinitions } from 'node-pg-migrate'

export const shorthands: ColumnDefinitions | undefined = undefined

// Tenjin callbacks go straight to Segment, so Postgres keeps no callback and no user id.
//
// The two drops only do something on dev, where an earlier version of 1796170982000_tenjin
// created a callback buffer and a suppressions table; everywhere else they never existed.
//
// tenjin_callback_heartbeats is the latest callback per kind and platform: one row each, no ids.
// It is what notices that installs stopped arriving, including after a deploy broke the route.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable('tenjin_callbacks', { ifExists: true })
  pgm.dropTable('tenjin_suppressions', { ifExists: true })

  pgm.createTable('tenjin_callback_heartbeats', {
    kind: { type: 'text', notNull: true },
    platform: { type: 'text', notNull: true },
    last_received_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  })
  pgm.addConstraint('tenjin_callback_heartbeats', 'tenjin_callback_heartbeats_pkey', {
    primaryKey: ['kind', 'platform']
  })
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable('tenjin_callback_heartbeats')
}

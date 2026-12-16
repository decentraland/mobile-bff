import { MigrationBuilder, ColumnDefinitions } from 'node-pg-migrate'

export const shorthands: ColumnDefinitions | undefined = undefined

// On: godot-explorer 1.x sends a new player with no campaign to boot into straight to Discover,
// instead of the FTUE carousel or its single place. A campaign target still wins. Off: today's FTUE.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    INSERT INTO feature_flags (name, enabled, description) VALUES
      ('ftue-skip-to-discover', false, 'New players with no campaign land on Discover instead of the FTUE carousel or its single place (godot-explorer 1.x, #3589)')
    ON CONFLICT (name) DO NOTHING
  `)
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DELETE FROM feature_flags WHERE name = 'ftue-skip-to-discover'`)
}

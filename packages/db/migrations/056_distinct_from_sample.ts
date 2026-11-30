import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 77: a large Snowflake table's distinct count is APPROX_COUNT_DISTINCT over its capped sample, and says so.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql('ALTER TABLE profiler.field_profiles ADD COLUMN distinct_from_sample boolean NOT NULL DEFAULT false');
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql('ALTER TABLE profiler.field_profiles DROP COLUMN distinct_from_sample');
}

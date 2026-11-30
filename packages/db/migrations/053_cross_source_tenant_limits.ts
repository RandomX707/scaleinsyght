import type { MigrationBuilder } from 'node-pg-migrate';

export function up(pgm: MigrationBuilder): void {
  pgm.sql("ALTER TABLE core.tenants ADD COLUMN cross_source_join_limits jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(cross_source_join_limits) = 'object'), ADD COLUMN cross_source_minimum_cell_size integer CHECK (cross_source_minimum_cell_size BETWEEN 1 AND 100000)");
}
export function down(pgm: MigrationBuilder): void {
  pgm.sql('ALTER TABLE core.tenants DROP COLUMN cross_source_join_limits, DROP COLUMN cross_source_minimum_cell_size');
}

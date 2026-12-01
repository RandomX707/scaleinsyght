import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 80 (K30): whether an identifier field's distinct values form an unbroken run of whole numbers. A yes/no flag
// only; no value, minimum, maximum or range is stored. Null until the field is fingerprinted again.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql('ALTER TABLE graph.id_fields ADD COLUMN unbroken_run boolean');
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql('ALTER TABLE graph.id_fields DROP COLUMN unbroken_run');
}

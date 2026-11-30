import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 76: a probable copy across connections is an optional Approval matrix finding.
export function up(pgm: MigrationBuilder): void {
  pgm.sql(`ALTER TABLE profiler.findings DROP CONSTRAINT findings_kind_check;
    ALTER TABLE profiler.findings ADD CONSTRAINT findings_kind_check
      CHECK (kind IN ('schema_change','data_anomaly','new_tables','probable_relationship','id_match','sensitive_column','probable_copy'));`);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(`DELETE FROM profiler.findings WHERE kind='probable_copy';
    ALTER TABLE profiler.findings DROP CONSTRAINT findings_kind_check;
    ALTER TABLE profiler.findings ADD CONSTRAINT findings_kind_check
      CHECK (kind IN ('schema_change','data_anomaly','new_tables','probable_relationship','id_match','sensitive_column'));`);
}

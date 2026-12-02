import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 84 (1), 2 Dec 2026: autovacuum settings per table, so statistics follow bulk profile writes sooner and the
// nightly fingerprint rewrite's dead rows are cleaned. On 4284 graph.id_fingerprints held 500,696 dead rows (18.6%),
// below the default vacuum trigger (20% + 50), and the 40,000-55,000-row graph and profile tables re-analysed only after
// 10% + 50 rows changed. Storage parameters only: no data, policy or grant changes.
const ANALYZE_SOONER = ['graph.assets', 'graph.relationships', 'graph.asset_versions', 'graph.assertions', 'graph.id_fields', 'profiler.field_profiles'];

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    ALTER TABLE graph.id_fingerprints SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 1000, autovacuum_analyze_scale_factor = 0.02);
    ${ANALYZE_SOONER.map((table) => `ALTER TABLE ${table} SET (autovacuum_analyze_scale_factor = 0.01, autovacuum_analyze_threshold = 500);`).join('\n    ')}
  `);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(`
    ALTER TABLE graph.id_fingerprints RESET (autovacuum_vacuum_scale_factor, autovacuum_vacuum_threshold, autovacuum_analyze_scale_factor);
    ${ANALYZE_SOONER.map((table) => `ALTER TABLE ${table} RESET (autovacuum_analyze_scale_factor, autovacuum_analyze_threshold);`).join('\n    ')}
  `);
}

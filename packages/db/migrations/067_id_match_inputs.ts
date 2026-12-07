import type { MigrationBuilder } from 'node-pg-migrate';

// Approved 7 Dec 2026: matching across connections is skipped when nothing it reads has changed since the last match
// (on 4284 each nightly after test_emr ran a ~4 minute match with the same result). Each identifier field records when
// its fingerprint set last changed, and each tenant keeps the signature of the inputs its last full match read.
const tenantPolicy = (table: string, name: string) => `
  ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
  CREATE POLICY ${name} ON ${table} USING (tenant_id=(SELECT current_setting('app.tenant_id',true))) WITH CHECK (tenant_id=(SELECT current_setting('app.tenant_id',true)));`;

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    ALTER TABLE graph.id_fields ADD COLUMN fingerprints_changed_at timestamptz;
    CREATE TABLE graph.id_match_state (
      tenant_id text NOT NULL PRIMARY KEY REFERENCES core.tenants(tenant_id),
      signature text NOT NULL,
      matches integer NOT NULL CHECK (matches >= 0),
      matched_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    ${tenantPolicy('graph.id_match_state', 'id_match_state_tenant')}
    GRANT SELECT, INSERT, UPDATE ON graph.id_match_state TO si_app, si_worker;
  `);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql('DROP TABLE graph.id_match_state; ALTER TABLE graph.id_fields DROP COLUMN fingerprints_changed_at;');
}

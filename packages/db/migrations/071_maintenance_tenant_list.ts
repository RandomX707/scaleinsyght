import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 95: maintenance run as the migration role (the fingerprint index rebuild, decision 86 (3)) must see every
// tenant to check that none is profiling. core.tenants forces row-level security on its owner too, so the migration
// role saw none. This policy lets it read tenants only, only inside a transaction that sets app.maintenance, as the
// worker's claim policies do with app.worker_claim. si_app and si_worker are unaffected.
export function up(pgm: MigrationBuilder): void {
  pgm.sql(`CREATE POLICY tenants_maintenance_list ON core.tenants FOR SELECT TO si_migrate
    USING (current_setting('app.maintenance', true) = 'list_tenants');`);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql('DROP POLICY tenants_maintenance_list ON core.tenants;');
}

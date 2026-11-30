import type { MigrationBuilder } from 'node-pg-migrate';

// Unactivated connection drafts older than 24 hours are removed by the worker. To find them across tenants the worker
// may read draft rows only, and only inside a claim (app.worker_claim), like nightly schedules and profile jobs; each
// draft is then deleted in its own tenant's transaction under the normal tenant policy. Activated connections are never
// visible to this policy.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE POLICY connections_worker_stale_drafts ON registry.connections FOR SELECT TO si_worker
      USING (current_setting('app.worker_claim', true) = 'enabled' AND status = 'draft' AND connector_agent_id IS NULL);
    CREATE INDEX IF NOT EXISTS connections_drafts_by_age ON registry.connections (created_at) WHERE status = 'draft';
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP INDEX IF EXISTS registry.connections_drafts_by_age;
    DROP POLICY IF EXISTS connections_worker_stale_drafts ON registry.connections;
  `);
}

import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 88 (5 Dec 2026): new objects and schemas are held by default, for every connection and every job type.
// - registry.connection_baselines: the objects each connection already knew, so anything else found by a profile is
//   recorded by name and type only and asked about. Saved Controls keep their own list, which takes precedence.
//   Existing connections start from their last COMPLETED profile's full inventory (never a failed or partial run).
// - profiler.findings gains kind 'new_objects' (one per schema), core.notifications type 'new_objects', and
//   profiler.jobs.only_objects: a profile limited to the objects a person chose to profile.
// The backfill must see every tenant, but these tables force row-level security even for their owner, so this migration's
// role gets read and write policies for the duration of the migration transaction only (as in 036); they are dropped at the end.
const touched = ['profiler.jobs', 'profiler.job_objects', 'registry.connection_baselines'];
const tenantPolicy = (table: string, name: string) => `
  ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
  CREATE POLICY ${name} ON ${table} USING (tenant_id=(SELECT current_setting('app.tenant_id',true))) WITH CHECK (tenant_id=(SELECT current_setting('app.tenant_id',true)));`;

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    CREATE TABLE registry.connection_baselines (
      tenant_id text NOT NULL,
      connection_id uuid NOT NULL,
      known_objects text[] NOT NULL,
      from_job_id uuid,
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (tenant_id, connection_id),
      FOREIGN KEY (tenant_id, connection_id) REFERENCES registry.connections(tenant_id, connection_id)
    );
    ${tenantPolicy('registry.connection_baselines', 'connection_baselines_tenant')}
    GRANT SELECT, INSERT, UPDATE ON registry.connection_baselines TO si_app, si_worker;

    ${touched.map((table, index) => `CREATE POLICY migration_backfill_${index} ON ${table} FOR ALL TO si_migrate USING (true) WITH CHECK (true);`).join('\n    ')}
    -- Each connection's last completed profile (a profile job, not a draft test): its whole inventory, including
    -- list-only, excluded and inaccessible objects. Connections with no completed profile get theirs at the first one.
    INSERT INTO registry.connection_baselines(tenant_id, connection_id, known_objects, from_job_id)
    SELECT j.tenant_id, j.connection_id, ARRAY(SELECT DISTINCT o.object_name FROM profiler.job_objects o WHERE o.tenant_id=j.tenant_id AND o.job_id=j.job_id ORDER BY 1), j.job_id
    FROM (SELECT DISTINCT ON (tenant_id, connection_id) tenant_id, connection_id, job_id FROM profiler.jobs
          WHERE state='COMPLETED' AND phase IS NOT NULL ORDER BY tenant_id, connection_id, updated_at DESC) j
    WHERE EXISTS (SELECT 1 FROM profiler.job_objects o WHERE o.tenant_id=j.tenant_id AND o.job_id=j.job_id);
    ${touched.map((table, index) => `DROP POLICY migration_backfill_${index} ON ${table};`).join('\n    ')}

    ALTER TABLE profiler.findings DROP CONSTRAINT findings_kind_check;
    ALTER TABLE profiler.findings ADD CONSTRAINT findings_kind_check
      CHECK (kind IN ('schema_change','data_anomaly','new_tables','probable_relationship','id_match','sensitive_column','probable_copy','new_objects'));
    ALTER TABLE core.notifications DROP CONSTRAINT notifications_notification_type_check;
    ALTER TABLE core.notifications ADD CONSTRAINT notifications_notification_type_check CHECK(notification_type IN ('discovery','nightly','report_impact','new_objects'));
    ALTER TABLE profiler.jobs ADD COLUMN only_objects text[];
  `);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(`
    ALTER TABLE profiler.jobs DROP COLUMN only_objects;
    DELETE FROM core.notifications WHERE notification_type='new_objects';
    ALTER TABLE core.notifications DROP CONSTRAINT notifications_notification_type_check;
    ALTER TABLE core.notifications ADD CONSTRAINT notifications_notification_type_check CHECK(notification_type IN ('discovery','nightly','report_impact'));
    DELETE FROM profiler.findings WHERE kind='new_objects';
    ALTER TABLE profiler.findings DROP CONSTRAINT findings_kind_check;
    ALTER TABLE profiler.findings ADD CONSTRAINT findings_kind_check
      CHECK (kind IN ('schema_change','data_anomaly','new_tables','probable_relationship','id_match','sensitive_column','probable_copy'));
    DROP TABLE registry.connection_baselines;
  `);
}

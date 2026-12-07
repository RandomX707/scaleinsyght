import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 88 (5 Dec 2026): new objects and schemas are held by default, for every connection and every job type.
// - registry.connection_baselines: the objects each connection already knew, so anything else found by a profile is
//   recorded by name and type only and asked about. Saved Controls keep their own list, which takes precedence.
//   Existing connections start from their last COMPLETED profile's full inventory (never a failed or partial run).
// - profiler.findings gains kind 'new_objects' (one per schema), core.notifications type 'new_objects', and
//   profiler.jobs.only_objects: a profile limited to the objects a person chose to profile.
// The backfill must see every tenant, but these tables force row-level security even for their owner, so this migration's
// role gets read and write policies for the duration of the migration transaction only (as in 036); they are dropped at the end.
const touched = ['profiler.jobs', 'profiler.job_objects', 'graph.definitions', 'registry.connection_baselines'];
const tenantPolicy = (table: string, name: string) => `
  ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
  CREATE POLICY ${name} ON ${table} USING (tenant_id=(SELECT current_setting('app.tenant_id',true))) WITH CHECK (tenant_id=(SELECT current_setting('app.tenant_id',true)));`;

/** Decision 88: each connection's known objects, from its profiles so far (run by up(), and by its contract test). */
export const BASELINE_BACKFILL_SQL = `
    -- Each connection's last completed profile (never a failed or partial run): its whole inventory, including list-only,
    -- excluded and inaccessible objects, is known. One exception, so a schema that appeared just before this change is
    -- alerted about once: a whole schema first seen after the connection's first completed profile and within the 7 days
    -- before this migration is left out; a new table in an existing schema stays known (decision 88 names the 4284
    -- cases). Connections with no completed profile get theirs at the first one.
    WITH last AS (SELECT DISTINCT ON (tenant_id, connection_id) tenant_id, connection_id, job_id FROM profiler.jobs
          WHERE state='COMPLETED' AND phase IS NOT NULL ORDER BY tenant_id, connection_id, updated_at DESC),
     first AS (SELECT DISTINCT ON (tenant_id, connection_id) tenant_id, connection_id, created_at FROM profiler.jobs
          WHERE state='COMPLETED' AND phase IS NOT NULL ORDER BY tenant_id, connection_id, created_at),
     seen AS (SELECT tenant_id, connection_id, schema_name, min(first_seen) AS first_seen FROM (
            SELECT j.tenant_id, j.connection_id, regexp_replace(o.object_name, '[.][^.]*$', '') AS schema_name, j.created_at AS first_seen
              FROM profiler.job_objects o JOIN profiler.jobs j USING (tenant_id, job_id)
            UNION ALL SELECT d.tenant_id, d.source_id, regexp_replace(split_part(d.qualified_name, '(', 1), '[.][^.]*$', ''), d.captured_at
              FROM graph.definitions d WHERE d.kind IN ('function','procedure')) x GROUP BY 1, 2, 3),
     recent AS (SELECT s.tenant_id, s.connection_id, s.schema_name FROM seen s JOIN first f USING (tenant_id, connection_id)
          WHERE s.first_seen > f.created_at AND s.first_seen > clock_timestamp() - interval '7 days')
    INSERT INTO registry.connection_baselines(tenant_id, connection_id, known_objects, from_job_id)
    SELECT l.tenant_id, l.connection_id,
      ARRAY(SELECT o.object_name FROM profiler.job_objects o WHERE o.tenant_id=l.tenant_id AND o.job_id=l.job_id
              AND NOT EXISTS (SELECT 1 FROM recent r WHERE r.tenant_id=l.tenant_id AND r.connection_id=l.connection_id AND r.schema_name=regexp_replace(o.object_name, '[.][^.]*$', ''))
            UNION
            -- Its functions and procedures known so far (decision 88: new ones are alerted too).
            SELECT d.qualified_name FROM graph.definitions d WHERE d.tenant_id=l.tenant_id AND d.source_id=l.connection_id AND d.active AND d.kind IN ('function','procedure')
              AND NOT EXISTS (SELECT 1 FROM recent r WHERE r.tenant_id=l.tenant_id AND r.connection_id=l.connection_id AND r.schema_name=regexp_replace(split_part(d.qualified_name, '(', 1), '[.][^.]*$', ''))
            ORDER BY 1), l.job_id
    FROM last l WHERE EXISTS (SELECT 1 FROM profiler.job_objects o WHERE o.tenant_id=l.tenant_id AND o.job_id=l.job_id);`;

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
    ${BASELINE_BACKFILL_SQL}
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

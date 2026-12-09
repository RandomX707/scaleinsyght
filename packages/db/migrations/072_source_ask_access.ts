import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 99 (10 Dec 2026, K44): who can ask about a source. Each connection says whether everyone in the workspace can
// ask about it ('workspace', the default for new and existing sources) or only the people chosen ('selected'). The
// setting is carried out through core.entitlements (contract 1): the read-only analytic capability on that one
// connection, held per person, so every check that already reads entitlements (the api, plan validation and the
// worker before each step) applies it unchanged, and a run acts with its starter's own entitlements. Asking never
// grants configuration. Each change is an activity event.
//
// Backfill: every member of every workspace may ask about every active source a question can read (database and Excel
// connections; dbt and BI tools are read for lineage, not asked), as the default says. The backfill must
// see every tenant, but these tables force row-level security even for their owner, so this migration's role gets
// policies for the duration of the migration transaction only; they are dropped at the end (as in migration 036).
const before = "'user_active','connector_activated','connector_retired','sso_provider_configured','sso_login_succeeded','sso_login_failed','member_invited','member_joined','dictionary_exported','connection_renamed','connection_credentials_replaced','connection_warehouse_changed'";
const touched = ['registry.connections', 'core.entitlements'];

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    ALTER TABLE registry.connections ADD COLUMN ask_access text NOT NULL DEFAULT 'workspace' CHECK (ask_access IN ('workspace','selected'));
    ALTER TABLE core.activity_events DROP CONSTRAINT activity_events_event_type_check;
    ALTER TABLE core.activity_events ADD CONSTRAINT activity_events_event_type_check CHECK (event_type IN (${before},'source_ask_access_changed'));
    ${touched.map((table, index) => `CREATE POLICY migration_ask_access_${index} ON ${table} FOR ALL TO si_migrate USING (true) WITH CHECK (true);`).join('\n    ')}
    INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,resource_id,allowed)
      SELECT c.tenant_id,m.principal_id,'analytic.read',c.connection_id::text,true
      FROM registry.connections c
      JOIN core.entitlements m ON m.tenant_id=c.tenant_id AND m.capability_id='tenant.member' AND m.allowed AND m.resource_id IS NULL
      WHERE c.status='active' AND c.connector_type IN ('postgres','sql_server','snowflake','databricks','excel')
        AND NOT EXISTS (SELECT 1 FROM core.entitlements e WHERE e.tenant_id=c.tenant_id AND e.principal_id=m.principal_id
          AND e.capability_id='analytic.read' AND e.resource_id=c.connection_id::text);
    ${touched.map((table, index) => `DROP POLICY migration_ask_access_${index} ON ${table};`).join('\n    ')}
  `);
}

export function down(pgm: MigrationBuilder): void {
  // The entitlements the backfill added are kept: they are indistinguishable from grants made since, and removing a
  // person's access on a rollback would be a change nobody chose.
  pgm.sql(`
    DELETE FROM core.activity_events WHERE event_type='source_ask_access_changed';
    ALTER TABLE core.activity_events DROP CONSTRAINT activity_events_event_type_check;
    ALTER TABLE core.activity_events ADD CONSTRAINT activity_events_event_type_check CHECK (event_type IN (${before}));
    ALTER TABLE registry.connections DROP COLUMN ask_access;
  `);
}

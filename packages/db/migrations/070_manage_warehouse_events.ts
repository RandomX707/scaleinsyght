import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 89, amended 7 Dec 2026: changing a dbt or Tableau connection's warehouse in Manage is audited (who, when,
// and the old and new warehouse connection ids; never a file or its contents).
const before = "'user_active','connector_activated','connector_retired','sso_provider_configured','sso_login_succeeded','sso_login_failed','member_invited','member_joined','dictionary_exported','connection_renamed','connection_credentials_replaced'";

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`ALTER TABLE core.activity_events DROP CONSTRAINT activity_events_event_type_check;
    ALTER TABLE core.activity_events ADD CONSTRAINT activity_events_event_type_check CHECK (event_type IN (${before},'connection_warehouse_changed'));`);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(`DELETE FROM core.activity_events WHERE event_type='connection_warehouse_changed';
    ALTER TABLE core.activity_events DROP CONSTRAINT activity_events_event_type_check;
    ALTER TABLE core.activity_events ADD CONSTRAINT activity_events_event_type_check CHECK (event_type IN (${before}));`);
}

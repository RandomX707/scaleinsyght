import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 89 (7 Dec 2026): the Manage panel's changes are audited as activity events, by who and when only (never a
// credential): a connection renamed, and its stored credential replaced after a passing connection test.
const before = "'user_active','connector_activated','connector_retired','sso_provider_configured','sso_login_succeeded','sso_login_failed','member_invited','member_joined','dictionary_exported'";

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`ALTER TABLE core.activity_events DROP CONSTRAINT activity_events_event_type_check;
    ALTER TABLE core.activity_events ADD CONSTRAINT activity_events_event_type_check CHECK (event_type IN (${before},'connection_renamed','connection_credentials_replaced'));`);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(`DELETE FROM core.activity_events WHERE event_type IN ('connection_renamed','connection_credentials_replaced');
    ALTER TABLE core.activity_events DROP CONSTRAINT activity_events_event_type_check;
    ALTER TABLE core.activity_events ADD CONSTRAINT activity_events_event_type_check CHECK (event_type IN (${before}));`);
}

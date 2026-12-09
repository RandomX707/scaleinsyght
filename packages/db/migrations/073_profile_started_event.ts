import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 103 (10 Dec 2026): Run profile now records who started the profile, as an activity event in the same
// transaction as the queued job ('profile_started', safe_details: jobId, jobState and, for an operator start, who ran it
// and on whose instruction). Found when Yashaswi asked Claude Code to start a profile on their behalf with a record of it.
const before = "'user_active','connector_activated','connector_retired','sso_provider_configured','sso_login_succeeded','sso_login_failed','member_invited','member_joined','dictionary_exported','connection_renamed','connection_credentials_replaced','connection_warehouse_changed','source_ask_access_changed'";

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    ALTER TABLE core.activity_events DROP CONSTRAINT activity_events_event_type_check;
    ALTER TABLE core.activity_events ADD CONSTRAINT activity_events_event_type_check CHECK (event_type IN (${before},'profile_started'));
  `);
}

// Rolling back removes what only this version can hold (as migration 068's down does).
export function down(pgm: MigrationBuilder): void {
  pgm.sql(`
    DELETE FROM core.activity_events WHERE event_type='profile_started';
    ALTER TABLE core.activity_events DROP CONSTRAINT activity_events_event_type_check;
    ALTER TABLE core.activity_events ADD CONSTRAINT activity_events_event_type_check CHECK (event_type IN (${before}));
  `);
}

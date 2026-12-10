import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 102 (10 Dec 2026): a failed or skipped profile is never silent. One Approval matrix alert per connection
// (finding kind 'profile_failing') stays open while profiles keep failing or being skipped, counting them, and closes
// itself ('resolved', with the time and no person) when a profile completes. Its first occurrence notifies the
// workspace admins and the source's owner ('profile_failed'; a night skipped because the window closed keeps decision
// 87's 'nightly_skipped'). A skipped night has no job, so this kind alone may have no job_id. At most one open alert per
// connection.
const KINDS = "'schema_change','data_anomaly','new_tables','probable_relationship','id_match','sensitive_column','probable_copy','new_objects'";
const TYPES = "'discovery','nightly','report_impact','new_objects','nightly_skipped'";

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    ALTER TABLE profiler.findings DROP CONSTRAINT findings_kind_check;
    ALTER TABLE profiler.findings ADD CONSTRAINT findings_kind_check CHECK (kind IN (${KINDS},'profile_failing'));
    ALTER TABLE profiler.findings DROP CONSTRAINT findings_status_check;
    ALTER TABLE profiler.findings ADD CONSTRAINT findings_status_check CHECK (status IN ('open','approved','rejected','resolved'));
    -- Resolved only by a completed profile: never by a person, and only for this kind.
    ALTER TABLE profiler.findings ADD CONSTRAINT findings_resolved_by_a_profile CHECK (status<>'resolved' OR (kind='profile_failing' AND decided_by IS NULL AND decided_at IS NOT NULL));
    ALTER TABLE profiler.findings ALTER COLUMN job_id DROP NOT NULL;
    ALTER TABLE profiler.findings ADD CONSTRAINT findings_job_required CHECK (job_id IS NOT NULL OR kind='profile_failing');
    CREATE UNIQUE INDEX profiler_findings_one_open_profile_alert ON profiler.findings(tenant_id,connection_id) WHERE kind='profile_failing' AND status='open';
    ALTER TABLE core.notifications DROP CONSTRAINT notifications_notification_type_check;
    ALTER TABLE core.notifications ADD CONSTRAINT notifications_notification_type_check CHECK(notification_type IN (${TYPES},'profile_failed'));
  `);
}

// Rolling back removes what only this version can hold (as migration 068's down does for its notifications).
export function down(pgm: MigrationBuilder): void {
  pgm.sql(`
    DELETE FROM core.notifications WHERE notification_type='profile_failed';
    ALTER TABLE core.notifications DROP CONSTRAINT notifications_notification_type_check;
    ALTER TABLE core.notifications ADD CONSTRAINT notifications_notification_type_check CHECK(notification_type IN (${TYPES}));
    DELETE FROM profiler.findings WHERE kind='profile_failing';
    DROP INDEX profiler.profiler_findings_one_open_profile_alert;
    ALTER TABLE profiler.findings DROP CONSTRAINT findings_job_required;
    ALTER TABLE profiler.findings ALTER COLUMN job_id SET NOT NULL;
    ALTER TABLE profiler.findings DROP CONSTRAINT findings_resolved_by_a_profile;
    ALTER TABLE profiler.findings DROP CONSTRAINT findings_status_check;
    ALTER TABLE profiler.findings ADD CONSTRAINT findings_status_check CHECK (status IN ('open','approved','rejected'));
    ALTER TABLE profiler.findings DROP CONSTRAINT findings_kind_check;
    ALTER TABLE profiler.findings ADD CONSTRAINT findings_kind_check CHECK (kind IN (${KINDS}));
  `);
}

import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 87, decided by Yashaswi on 3 Dec 2026: nightly refreshes run inside each tenant's night window (default
// 01:00 to 05:00 in the tenant's time zone, default Asia/Kolkata), at fixed slots spread evenly by activation order, and
// booked by calendar, not by claim time. A night missed because the worker was not running is skipped once the window
// has closed, with a notification and a line on the connector card; it never runs in the day.
//   profiler.night_slot(tenant, connection, after) is the one place a slot is computed: the first slot after `after`,
//   in local time (a daylight-saving change keeps the local time), with the end of that night's window.
export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    ALTER TABLE core.tenants
      ADD COLUMN night_window_start time NOT NULL DEFAULT '01:00',
      ADD COLUMN night_window_end time NOT NULL DEFAULT '05:00',
      ADD CONSTRAINT tenants_night_window_not_empty CHECK (night_window_start <> night_window_end);
    ALTER TABLE profiler.nightly_schedules
      ADD COLUMN window_end_at timestamptz,
      ADD COLUMN last_skipped_at timestamptz;

    CREATE FUNCTION profiler.night_slot(p_tenant text, p_connection uuid, p_after timestamptz)
    RETURNS TABLE(run_at timestamptz, window_end timestamptz) LANGUAGE sql STABLE AS $fn$
      WITH w AS (
        SELECT t.night_window_start AS s, t.time_zone AS tz,
          CASE WHEN t.night_window_end > t.night_window_start THEN t.night_window_end - t.night_window_start
               ELSE t.night_window_end - t.night_window_start + interval '24 hours' END AS len
        FROM core.tenants t WHERE t.tenant_id = p_tenant),
      o AS (
        SELECT ns.connection_id, (row_number() OVER (ORDER BY c.created_at, c.connection_id) - 1)::int AS k, (count(*) OVER ())::int AS n
        FROM profiler.nightly_schedules ns JOIN registry.connections c ON c.tenant_id = ns.tenant_id AND c.connection_id = ns.connection_id
        WHERE ns.tenant_id = p_tenant AND c.status = 'active'),
      me AS (SELECT coalesce((SELECT k FROM o WHERE connection_id = p_connection), (SELECT count(*)::int FROM o)) AS k,
                    greatest((SELECT count(*)::int FROM o) + CASE WHEN EXISTS (SELECT 1 FROM o WHERE connection_id = p_connection) THEN 0 ELSE 1 END, 1) AS n),
      d AS (SELECT generate_series((p_after AT TIME ZONE w.tz)::date - 1, (p_after AT TIME ZONE w.tz)::date + 2, interval '1 day')::date AS day FROM w)
      SELECT ((d.day + w.s) + w.len * me.k / me.n) AT TIME ZONE w.tz, ((d.day + w.s) + w.len) AT TIME ZONE w.tz
      FROM w, d, me
      WHERE ((d.day + w.s) + w.len * me.k / me.n) AT TIME ZONE w.tz > p_after
      ORDER BY 1 LIMIT 1
    $fn$;
    GRANT EXECUTE ON FUNCTION profiler.night_slot(text, uuid, timestamptz) TO si_app, si_worker;

    -- A skipped night has no profile job (job_id is already optional, as for report_impact since migration 012): its
    -- notification names the night instead, once per person and connection.
    ALTER TABLE core.notifications DROP CONSTRAINT notifications_notification_type_check;
    ALTER TABLE core.notifications ADD CONSTRAINT notifications_notification_type_check CHECK(notification_type IN ('discovery','nightly','report_impact','new_objects','nightly_skipped'));
    CREATE UNIQUE INDEX notifications_nightly_skipped_once ON core.notifications(tenant_id, user_id, connection_id, (safe_summary->>'windowEnd')) WHERE notification_type = 'nightly_skipped';

    -- Existing schedules are rebooked to their slots, each tenant under its own setting (row-level security).
    DO $do$
    DECLARE t record;
    BEGIN
      FOR t IN SELECT DISTINCT tenant_id FROM core.tenants LOOP
        PERFORM set_config('app.tenant_id', t.tenant_id, true);
        UPDATE profiler.nightly_schedules ns SET (next_run_at, window_end_at) = (SELECT s.run_at, s.window_end FROM profiler.night_slot(ns.tenant_id, ns.connection_id, clock_timestamp()) s)
          WHERE ns.tenant_id = t.tenant_id;
      END LOOP;
      PERFORM set_config('app.tenant_id', '', true);
    END $do$;
  `);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(`
    DELETE FROM core.notifications WHERE notification_type = 'nightly_skipped';
    DROP INDEX core.notifications_nightly_skipped_once;
    ALTER TABLE core.notifications DROP CONSTRAINT notifications_notification_type_check;
    ALTER TABLE core.notifications ADD CONSTRAINT notifications_notification_type_check CHECK(notification_type IN ('discovery','nightly','report_impact','new_objects'));
    DROP FUNCTION profiler.night_slot(text, uuid, timestamptz);
    ALTER TABLE profiler.nightly_schedules DROP COLUMN last_skipped_at, DROP COLUMN window_end_at;
    ALTER TABLE core.tenants DROP CONSTRAINT tenants_night_window_not_empty, DROP COLUMN night_window_end, DROP COLUMN night_window_start;
  `);
}

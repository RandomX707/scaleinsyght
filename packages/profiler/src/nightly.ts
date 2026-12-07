import type { Pool, PoolClient } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { queueProfileJob } from './discovery-jobs.js';

/**
 * Decision 87 (3 Dec 2026): nightly refreshes run at fixed slots inside the tenant's night window, booked by calendar.
 *   - Each connection with a nightly refresh has a slot: with n connections, slot k (activation order) starts at
 *     window start + k × (window length / n), in the tenant's time zone (profiler.night_slot).
 *   - On claim the next booking is the connection's slot on a later night than the one claimed, so a late start never
 *     moves a later night, and re-spreading slots never runs a connection twice in one night.
 *   - A night claimed after its window has closed (the worker was not running) is not run: it is recorded as skipped,
 *     with a notification, and the next night runs at its slot. A run still going at the window's end is never stopped.
 * Claimed with FOR UPDATE SKIP LOCKED so two workers never refresh the same connection at once.
 */
export type NightlyClaim = { tenantId: string; connectionId: string; skipped: boolean; windowEnd: string | null };

/** The next slot after a time, as a row subquery for SET (next_run_at, window_end_at) = (...). */
const NEXT_SLOT = (after: string) => `(SELECT s.run_at,s.window_end FROM profiler.night_slot(ns.tenant_id,ns.connection_id,${after}) s)`;

export async function claimDueNightly(pool: Pool): Promise<NightlyClaim | null> {
  const client = await pool.connect();
  try {
    await client.query('RESET app.tenant_id'); await client.query('BEGIN');
    await client.query("SELECT set_config('app.worker_claim','enabled',true)");
    const due = await client.query<{ tenant_id: string; connection_id: string; window_end_at: Date | null; skipped: boolean }>(
      `SELECT tenant_id,connection_id,window_end_at,(window_end_at IS NOT NULL AND clock_timestamp()>window_end_at) AS skipped FROM profiler.nightly_schedules
       WHERE next_run_at<=clock_timestamp() ORDER BY next_run_at,connection_id FOR UPDATE SKIP LOCKED LIMIT 1`);
    const row = due.rows[0];
    if (!row) { await client.query('COMMIT'); return null; }
    // The slot is read under the claimed tenant (its window, time zone and connections are tenant rows).
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [row.tenant_id]);
    await client.query(
      `UPDATE profiler.nightly_schedules ns SET (next_run_at,window_end_at)=${NEXT_SLOT('greatest(clock_timestamp(),coalesce(ns.window_end_at,clock_timestamp()))')},
         last_started_at=CASE WHEN $3 THEN ns.last_started_at ELSE clock_timestamp() END,last_skipped_at=CASE WHEN $3 THEN clock_timestamp() ELSE ns.last_skipped_at END
       WHERE ns.tenant_id=$1 AND ns.connection_id=$2`,
      [row.tenant_id, row.connection_id, row.skipped]);
    await client.query('COMMIT');
    return { tenantId: row.tenant_id, connectionId: row.connection_id, skipped: row.skipped, windowEnd: row.window_end_at?.toISOString() ?? null };
  } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
  finally { client.release(); }
}

/** A skipped night is never silent: each active person is notified once for that connection and night. */
async function notifySkipped(client: PoolClient, tenantId: string, connectionId: string, windowEnd: string | null): Promise<void> {
  const users = await client.query<{ user_id: string }>('SELECT user_id FROM core.users WHERE tenant_id=$1 AND is_active=true', [tenantId]);
  for (const user of users.rows) {
    await client.query("SELECT set_config('app.principal_id',$1,true)", [user.user_id]);
    await client.query(`INSERT INTO core.notifications(tenant_id,user_id,connection_id,job_id,notification_type,safe_summary) VALUES($1,$2,$3,NULL,'nightly_skipped',$4::jsonb)
      ON CONFLICT (tenant_id,user_id,connection_id,(safe_summary->>'windowEnd')) WHERE notification_type='nightly_skipped' DO NOTHING`,
      [tenantId, user.user_id, connectionId, JSON.stringify({ windowEnd })]);
  }
}

/** K10: claims one due nightly refresh and queues it as a background job, as the worker does every loop. Returns null
 * when nothing is due; queued is false when the connection already had a profile queued or running; skipped is true
 * when the night's window had closed (nothing is queued). */
export async function queueDueNightly(pool: Pool): Promise<{ tenantId: string; connectionId: string; jobId: string | null; state: string; queued: boolean; skipped: boolean } | null> {
  const due = await claimDueNightly(pool);
  if (!due) return null;
  if (due.skipped) {
    await withTenant(pool, due.tenantId, (client) => notifySkipped(client, due.tenantId, due.connectionId, due.windowEnd));
    return { tenantId: due.tenantId, connectionId: due.connectionId, jobId: null, state: 'SKIPPED', queued: false, skipped: true };
  }
  const job = await withTenant(pool, due.tenantId, (client) => queueProfileJob(client, due.tenantId, due.connectionId, 'nightly', true));
  return { tenantId: due.tenantId, connectionId: due.connectionId, jobId: job.jobId, state: job.state, queued: job.queued, skipped: false };
}

/** The first nightly refresh of a connection: its first slot at least 12 hours after its first profile finished. */
export async function bookFirstNightly(client: PoolClient, tenantId: string, connectionId: string): Promise<void> {
  await client.query(
    `INSERT INTO profiler.nightly_schedules(tenant_id,connection_id,next_run_at,window_end_at)
     SELECT $1,$2,s.run_at,s.window_end FROM profiler.night_slot($1,$2,clock_timestamp()+interval '12 hours') s
     WHERE EXISTS(SELECT 1 FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2 AND status='active') ON CONFLICT DO NOTHING`, [tenantId, connectionId]);
}

export type NightWindow = { start: string; end: string; timeZone: string; connections: Array<{ connectionId: string; name: string; nextRunAt: string | null; estimatedMinutes: number | null }> };

/** The tenant's night window with each scheduled connection's next slot and its last nightly run's length. */
export async function readNightWindow(client: PoolClient, tenantId: string): Promise<NightWindow> {
  const tenant = (await client.query<{ start: string; end: string; time_zone: string }>(
    "SELECT to_char(night_window_start,'HH24:MI') AS start,to_char(night_window_end,'HH24:MI') AS end,time_zone FROM core.tenants WHERE tenant_id=$1", [tenantId])).rows[0]!;
  const connections = await client.query<{ connection_id: string; name: string; next_run_at: Date | null; minutes: number | null }>(
    `SELECT c.connection_id,coalesce(nullif(c.display_name,''),c.connector_type) AS name,ns.next_run_at,
       (SELECT ceil(extract(epoch FROM j.updated_at-j.created_at)/60)::int FROM profiler.jobs j WHERE j.tenant_id=c.tenant_id AND j.connection_id=c.connection_id AND j.job_type='nightly' AND j.state IN ('COMPLETED','PARTIAL') ORDER BY j.created_at DESC LIMIT 1) AS minutes
     FROM profiler.nightly_schedules ns JOIN registry.connections c ON c.tenant_id=ns.tenant_id AND c.connection_id=ns.connection_id
     WHERE ns.tenant_id=$1 AND c.status='active' ORDER BY c.created_at,c.connection_id`, [tenantId]);
  return { start: tenant.start, end: tenant.end, timeZone: tenant.time_zone,
    connections: connections.rows.map((row) => ({ connectionId: row.connection_id, name: row.name, nextRunAt: row.next_run_at?.toISOString() ?? null, estimatedMinutes: row.minutes })) };
}

/** Sets the window and time zone and rebooks every scheduled connection to its slot, never twice in one night. */
export async function saveNightWindow(client: PoolClient, tenantId: string, input: { start: string; end: string; timeZone: string }): Promise<void> {
  await client.query('UPDATE core.tenants SET night_window_start=$2::time,night_window_end=$3::time,time_zone=$4 WHERE tenant_id=$1', [tenantId, input.start, input.end, input.timeZone]);
  await client.query(`UPDATE profiler.nightly_schedules ns SET (next_run_at,window_end_at)=${NEXT_SLOT("greatest(clock_timestamp(),coalesce(ns.last_started_at,'-infinity'::timestamptz)+interval '12 hours')")} WHERE ns.tenant_id=$1`, [tenantId]);
}

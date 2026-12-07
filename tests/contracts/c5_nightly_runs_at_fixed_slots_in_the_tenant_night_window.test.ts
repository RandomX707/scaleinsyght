import { afterAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer, hashPassword } from '@scaleinsyght/api/server';
import { activateConnection } from '@scaleinsyght/registry';
import { withTenant } from '@scaleinsyght/db';
import { bookFirstNightly, queueDueNightly, saveNightWindow } from '@scaleinsyght/profiler';

// Decision 87 (3 Dec 2026): nightly refreshes run at fixed slots inside the tenant's night window (default 01:00 to
// 05:00, Asia/Kolkata), spread evenly by activation order and booked by calendar. A late claim never moves a later
// night; a daylight-saving night keeps its local time; a night whose window closed before the worker claimed it is
// skipped with a notification, never run in the day; the first refresh is at least 12 hours after the first profile.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE' | 'DATABASE_URL_WORKER') => {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`);
  const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString();
};
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const workerPool = new Pool({ connectionString: url('DATABASE_URL_WORKER') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
afterAll(async () => { await appPool.end(); await workerPool.end(); await migratePool.end(); });

async function tenantWith(connections: number, timeZone = 'Asia/Kolkata') {
  const tenantId = `night-${randomUUID()}`;
  const userId = await withTenant(migratePool, tenantId, async (db) => {
    await db.query('INSERT INTO core.tenants(tenant_id,name,time_zone) VALUES($1,$1,$2)', [tenantId, timeZone]);
    return (await db.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id", [tenantId, `${tenantId}@synthetic.example`])).rows[0]!.user_id;
  });
  const ids: string[] = [];
  for (let index = 0; index < connections; index++) {
    const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
    await withTenant(appPool, tenantId, (db) => bookFirstNightly(db, tenantId, connectionId)); ids.push(connectionId);
  }
  return { tenantId, userId, ids };
}
const slot = (tenantId: string, connectionId: string, after: string, timeZone = 'Asia/Kolkata') => withTenant(appPool, tenantId, async (db) => (await db.query<{ local: string; utc: string; end_local: string }>(
  `SELECT to_char(run_at AT TIME ZONE $4,'YYYY-MM-DD HH24:MI') AS local,to_char(run_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI') AS utc,to_char(window_end AT TIME ZONE $4,'YYYY-MM-DD HH24:MI') AS end_local
   FROM profiler.night_slot($1,$2,$3::timestamptz)`, [tenantId, connectionId, after, timeZone])).rows[0]!);
const schedule = (tenantId: string, connectionId: string) => withTenant(migratePool, tenantId, async (db) => (await db.query<{ next_run_at: Date; window_end_at: Date; last_skipped_at: Date | null; local: string }>(
  "SELECT next_run_at,window_end_at,last_skipped_at,to_char(next_run_at AT TIME ZONE 'Asia/Kolkata','HH24:MI') AS local FROM profiler.nightly_schedules WHERE tenant_id=$1 AND connection_id=$2", [tenantId, connectionId])).rows[0]!);
async function claimFor(tenantId: string) {
  let due = await queueDueNightly(workerPool);
  while (due && due.tenantId !== tenantId) due = await queueDueNightly(workerPool);
  return due;
}

describe('decision 87 nightly refreshes at fixed slots in the night window', () => {
  it('c5_slots_spread_evenly_by_activation_order_across_the_window', async () => {
    const { tenantId, ids } = await tenantWith(4);
    const slots = await Promise.all(ids.map((id) => slot(tenantId, id, '2026-12-10T12:00:00+05:30')));
    expect(slots.map((item) => item.local)).toEqual(['2026-12-11 01:00', '2026-12-11 02:00', '2026-12-11 03:00', '2026-12-11 04:00']);
    expect(slots.every((item) => item.end_local === '2026-12-11 05:00')).toBe(true);
    // A window across midnight (22:00 to 02:00) is spread the same way.
    await withTenant(appPool, tenantId, (db) => saveNightWindow(db, tenantId, { start: '22:00', end: '02:00', timeZone: 'Asia/Kolkata' }));
    expect((await Promise.all(ids.map((id) => slot(tenantId, id, '2026-12-10T12:00:00+05:30')))).map((item) => item.local))
      .toEqual(['2026-12-10 22:00', '2026-12-10 23:00', '2026-12-11 00:00', '2026-12-11 01:00']);
  });

  it('c5_a_daylight_saving_night_keeps_the_local_time', async () => {
    // Europe/London leaves summer time at 02:00 on 25 Oct 2026 (01:00 that night happens twice, so it is not used): the
    // 01:00 slot is 00:00 UTC on 24 Oct and 01:00 UTC on 26 Oct.
    const { tenantId, ids } = await tenantWith(1, 'Europe/London');
    const before = await slot(tenantId, ids[0]!, '2026-10-23T12:00:00Z', 'Europe/London');
    const after = await slot(tenantId, ids[0]!, '2026-10-25T12:00:00Z', 'Europe/London');
    expect([before.local, before.utc]).toEqual(['2026-10-24 01:00', '2026-10-24 00:00']);
    expect([after.local, after.utc]).toEqual(['2026-10-26 01:00', '2026-10-26 01:00']);
  });

  it('c5_the_first_refresh_is_a_slot_in_the_window_at_least_12_hours_after_the_first_profile', async () => {
    const { tenantId, ids } = await tenantWith(1);
    const booked = await schedule(tenantId, ids[0]!);
    expect(booked.next_run_at.getTime() - Date.now()).toBeGreaterThanOrEqual(12 * 3600_000 - 60_000);
    expect(booked.next_run_at.getTime() - Date.now()).toBeLessThan(36 * 3600_000);
    expect(booked.local).toBe('01:00');
  });

  it('c5_a_late_claim_leaves_the_next_booking_unchanged', async () => {
    const { tenantId, ids } = await tenantWith(2);
    // Tonight's window is still open for both; one is claimed on time, the other three hours late.
    const windowEnd = await withTenant(migratePool, tenantId, async (db) => {
      for (const [id, late] of [[ids[0]!, '1 second'], [ids[1]!, '3 hours']] as const)
        await db.query("UPDATE profiler.nightly_schedules SET next_run_at=clock_timestamp()-$3::interval,window_end_at=clock_timestamp()+interval '1 hour' WHERE tenant_id=$1 AND connection_id=$2", [tenantId, id, late]);
      return (await db.query<{ at: Date }>('SELECT max(window_end_at) AS at FROM profiler.nightly_schedules WHERE tenant_id=$1', [tenantId])).rows[0]!.at;
    });
    const claimed = [await claimFor(tenantId), await claimFor(tenantId)];
    expect(claimed.map((item) => [item!.skipped, item!.queued])).toEqual([[false, true], [false, true]]);
    // Each is booked at its own slot on the next night, the same as an on-time claim: the first slot after tonight's window.
    for (const id of ids) {
      const booked = await schedule(tenantId, id);
      const expected = await withTenant(appPool, tenantId, async (db) => (await db.query<{ run_at: Date }>('SELECT run_at FROM profiler.night_slot($1,$2,$3)', [tenantId, id, windowEnd])).rows[0]!.run_at);
      expect(booked.next_run_at.toISOString()).toBe(expected.toISOString());
      expect(booked.next_run_at.getTime()).toBeGreaterThan(windowEnd.getTime());
    }
    expect([(await schedule(tenantId, ids[0]!)).local, (await schedule(tenantId, ids[1]!)).local]).toEqual(['01:00', '03:00']);
  });

  it('c5_a_night_missed_after_its_window_closed_is_skipped_with_a_notification_and_never_run_in_the_day', async () => {
    const { tenantId, userId, ids } = await tenantWith(1);
    await withTenant(migratePool, tenantId, (db) => db.query(
      "UPDATE profiler.nightly_schedules SET next_run_at=clock_timestamp()-interval '6 hours',window_end_at=clock_timestamp()-interval '1 hour' WHERE tenant_id=$1", [tenantId]));
    const due = await claimFor(tenantId);
    expect(due).toMatchObject({ tenantId, connectionId: ids[0], skipped: true, queued: false, jobId: null });
    const jobs = await withTenant(migratePool, tenantId, async (db) => (await db.query('SELECT 1 FROM profiler.jobs WHERE tenant_id=$1', [tenantId])).rowCount);
    expect(jobs).toBe(0);
    const after = await schedule(tenantId, ids[0]!);
    expect(after.last_skipped_at).not.toBeNull();
    expect(after.next_run_at.getTime()).toBeGreaterThan(Date.now()); expect(after.local).toBe('01:00');
    const notes = await withTenant(migratePool, tenantId, async (db) => { await db.query("SELECT set_config('app.principal_id',$1,true)", [userId]);
      return (await db.query<{ notification_type: string; job_id: string | null }>('SELECT notification_type,job_id FROM core.notifications WHERE tenant_id=$1 AND user_id=$2', [tenantId, userId])).rows; });
    expect(notes).toEqual([{ notification_type: 'nightly_skipped', job_id: null }]);
    // Nothing more is due for this tenant: the skipped night is not run later in the day.
    expect(await claimFor(tenantId)).toBeNull();
  });

  it('c5_changing_the_window_rebooks_each_source_without_a_second_run_that_night', async () => {
    const { tenantId, ids } = await tenantWith(2);
    await withTenant(migratePool, tenantId, (db) => db.query("UPDATE profiler.nightly_schedules SET last_started_at=clock_timestamp()-interval '1 hour' WHERE tenant_id=$1 AND connection_id=$2", [tenantId, ids[0]]));
    await withTenant(appPool, tenantId, (db) => saveNightWindow(db, tenantId, { start: '02:00', end: '04:00', timeZone: 'Asia/Kolkata' }));
    const [first, second] = [await schedule(tenantId, ids[0]!), await schedule(tenantId, ids[1]!)];
    expect([first.local, second.local]).toEqual(['02:00', '03:00']);
    // The source that ran an hour ago is not booked again within 12 hours of that run.
    expect(first.next_run_at.getTime() - Date.now()).toBeGreaterThan(11 * 3600_000 - 60_000);
  });
  it('c5_only_an_admin_changes_the_night_window_others_see_it', async () => {
    const { tenantId } = await tenantWith(1);
    const email = `member@${tenantId}.synthetic.example`; const password = 'night-window-member-password';
    await withTenant(migratePool, tenantId, (db) => db.query('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3)', [tenantId, email, hashPassword(password)]));
    const server = await buildServer({ pool: appPool, sessionSecret: randomUUID() + randomUUID(), testAccounts: [{ tenantId, email }] });
    try {
      const cookie = String((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password } })).headers['set-cookie']).split(';')[0]!;
      const seen = await server.inject({ method: 'GET', url: '/api/tenant/night-window', headers: { cookie } });
      expect(seen.statusCode).toBe(200); expect(seen.json()).toMatchObject({ start: '01:00', end: '05:00', timeZone: 'Asia/Kolkata', admin: false });
      const changed = await server.inject({ method: 'PUT', url: '/api/tenant/night-window', headers: { cookie }, payload: { start: '02:00', end: '04:00', timeZone: 'Asia/Kolkata' } });
      expect(changed.statusCode).toBe(403);
      expect((await server.inject({ method: 'GET', url: '/api/tenant/night-window', headers: { cookie } })).json()).toMatchObject({ start: '01:00', end: '05:00' });
    } finally { await server.close(); }
  });
});

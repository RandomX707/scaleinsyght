import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { hashPassword } from '@scaleinsyght/api/server';
import type { ReadOnlyConnector } from '@scaleinsyght/connectors';
import { bookFirstNightly, claimDiscovery, queueDueNightly, runNextDiscovery } from '@scaleinsyght/profiler';
import { buildTestServer } from '../support/test-api.js';
import { provisionTestTenant } from '../support/tenant.js';
import { createGoldenConnector, listGoldenSources } from '../support/golden-connectors.js';

// Decision 102 (10 Dec 2026): a profile that fails or is skipped is never silent. The first one opens one Approval
// matrix alert for its connection and notifies the workspace admins and the source's owner (not every member). Repeats,
// a nightly skipped because the warehouse is suspended or the night window closed included, update that alert (since
// when, how many times, the last reason) without notifying again. A completed profile closes it; a later failure opens a
// new one. The alert has no Approve or Reject: it closes itself. Found on 10 Dec 2026: test_emr_snowflake failed or was
// skipped nine times from 2 to 10 Dec with no notification or alert (K45).
config({ path: '.env' });
function testUrl(key: 'DATABASE_URL' | 'DATABASE_URL_WORKER' | 'DATABASE_URL_MIGRATE') {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; PostgreSQL contract tests are never skipped`);
  const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString();
}
const app = new Pool({ connectionString: testUrl('DATABASE_URL'), max: 4 });
const worker = new Pool({ connectionString: testUrl('DATABASE_URL_WORKER'), max: 4 });
const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE'), max: 2 });
const password = 'profile-alerts-password-2026';
let server: Awaited<ReturnType<typeof buildTestServer>>;
const golden = listGoldenSources().find((item) => item.type === 'postgres')!;

type Workspace = { tenantId: string; adminId: string; ownerId: string; bystanderId: string; admin: string; owner: string };
async function login(tenantId: string, email: string) {
  const response = await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password } });
  if (response.statusCode !== 200) throw new Error(`login for ${email} answered ${response.statusCode}`);
  return String(response.headers['set-cookie']).split(';')[0]!;
}
async function member(tenantId: string, name: string): Promise<string> {
  return withTenant(migrate, tenantId, async (db) => {
    const user = (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,display_name,password_hash) VALUES($1,$2,$3,$4) RETURNING user_id', [tenantId, `${name}@${tenantId}.example`, name, hashPassword(password)])).rows[0]!.user_id;
    await db.query("INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,allowed) VALUES($1,$2,'tenant.member',true)", [tenantId, user]);
    return user;
  });
}
async function workspace(): Promise<Workspace> {
  const tenantId = `alert-${randomUUID().slice(0, 8)}`;
  const { userId: adminId } = await provisionTestTenant(migrate, { tenantId, email: `admin@${tenantId}.example`, displayName: 'Admin', password });
  const ownerId = await member(tenantId, 'owner'); const bystanderId = await member(tenantId, 'bystander');
  return { tenantId, adminId, ownerId, bystanderId, admin: await login(tenantId, `admin@${tenantId}.example`), owner: await login(tenantId, `owner@${tenantId}.example`) };
}
/** The owner (a member, not an admin) adds the source, so the owner and the admin are different people. */
async function addSource(cookie: string): Promise<string> {
  const draft = await server.inject({ method: 'POST', url: '/api/connections', headers: { cookie }, payload: { sourceId: 'local-hospital' } });
  const connectionId = String(draft.json().connectionId);
  expect((await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/test`, headers: { cookie } })).statusCode).toBe(200);
  expect((await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/activate`, headers: { cookie }, payload: { scope: [] } })).statusCode).toBe(200);
  return connectionId;
}
const failing = (code: string) => async (): Promise<ReadOnlyConnector> => {
  const inner = createGoldenConnector(golden.id);
  return new Proxy(inner, { get: (target, key) => key === 'discover' ? async () => { throw new Error(code); }
    : (() => { const value = Reflect.get(target, key, target) as unknown; return typeof value === 'function' ? value.bind(target) : value; })() });
};
async function queueAndRun(ws: Workspace, connectionId: string, connectorFor: () => Promise<ReadOnlyConnector>) {
  const queued = await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/profile-jobs`, headers: { cookie: ws.owner } });
  expect([200, 201, 202]).toContain(queued.statusCode);
  while (await runNextDiscovery(worker, connectorFor, ws.tenantId)) { /* until none is queued */ }
}
async function notices(tenantId: string, userId: string) {
  return withTenant(migrate, tenantId, async (db) => {
    await db.query("SELECT set_config('app.principal_id',$1,true)", [userId]);
    return (await db.query<{ notification_type: string; safe_summary: Record<string, unknown> }>(
      "SELECT notification_type,safe_summary FROM core.notifications WHERE tenant_id=$1 AND user_id=$2 AND notification_type IN ('profile_failed','nightly_skipped') ORDER BY created_at", [tenantId, userId])).rows;
  });
}
async function alerts(tenantId: string, connectionId: string) {
  return withTenant(migrate, tenantId, async (db) => (await db.query<{ finding_id: string; status: string; detail: Record<string, unknown>; job_id: string | null }>(
    "SELECT finding_id,status,detail,job_id FROM profiler.findings WHERE tenant_id=$1 AND connection_id=$2 AND kind='profile_failing' ORDER BY found_at", [tenantId, connectionId])).rows);
}

describe('decision 102: failed or skipped profiles raise one alert until a profile completes', () => {
  beforeAll(async () => { process.env.ARTIFACT_MASTER_KEY ??= Buffer.alloc(32, 9).toString('base64'); server = await buildTestServer({ pool: app, sessionSecret: 'k'.repeat(64) }); }, 60_000);
  afterAll(async () => { await server.close(); await app.end(); await worker.end(); await migrate.end(); });

  it('c6_a_failed_profile_notifies_admins_and_the_owner_once_and_repeats_update_one_alert', async () => {
    const ws = await workspace(); const source = await addSource(ws.owner);
    await queueAndRun(ws, source, failing('source_unreachable'));
    const first = await alerts(ws.tenantId, source);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ status: 'open', detail: { count: 1, lastReason: 'source_unreachable', lastState: 'FAILED' } });
    expect(typeof first[0]!.detail.since).toBe('string');
    for (const person of [ws.adminId, ws.ownerId]) expect((await notices(ws.tenantId, person)).map((note) => [note.notification_type, note.safe_summary.reason])).toEqual([['profile_failed', 'source_unreachable']]);
    expect(await notices(ws.tenantId, ws.bystanderId)).toEqual([]);

    // A nightly skipped because the warehouse is suspended counts too; a job abandoned after too many claims counts too.
    await queueAndRun(ws, source, failing('source_warehouse_suspended'));
    await withTenant(migrate, ws.tenantId, (db) => db.query("INSERT INTO profiler.jobs(tenant_id,job_id,connection_id,job_type,state,phase,claim_token) VALUES($1,gen_random_uuid(),$2,'nightly','QUEUED','listing',1000)", [ws.tenantId, source]));
    expect(await claimDiscovery(worker, undefined, ws.tenantId)).toBeNull();
    const repeated = await alerts(ws.tenantId, source);
    expect(repeated).toHaveLength(1);
    expect(repeated[0]).toMatchObject({ finding_id: first[0]!.finding_id, status: 'open', detail: { count: 3, lastReason: 'discovery_abandoned', since: first[0]!.detail.since } });
    for (const person of [ws.adminId, ws.ownerId]) expect(await notices(ws.tenantId, person)).toHaveLength(1);

    // The Approval matrix lists it; it has no Approve or Reject, because it closes itself.
    const listed = (await server.inject({ method: 'GET', url: '/api/findings', headers: { cookie: ws.admin } })).json() as { findings: Array<{ findingId: string; kind: string; status: string; detail: Record<string, unknown> }> };
    expect(listed.findings.filter((finding) => finding.kind === 'profile_failing')).toMatchObject([{ findingId: first[0]!.finding_id, status: 'open', detail: { count: 3 } }]);
    const decided = await server.inject({ method: 'POST', url: `/api/findings/${first[0]!.finding_id}/decision`, headers: { cookie: ws.admin }, payload: { decision: 'approved' } });
    expect(decided.statusCode).toBe(409);
    expect((await alerts(ws.tenantId, source))[0]!.status).toBe('open');
  }, 180_000);

  it('c6_a_completed_profile_closes_the_alert_and_a_later_failure_opens_a_new_one', async () => {
    const ws = await workspace(); const source = await addSource(ws.owner);
    await queueAndRun(ws, source, failing('source_login_failed'));
    await queueAndRun(ws, source, async () => createGoldenConnector(golden.id));
    const closed = await alerts(ws.tenantId, source);
    expect(closed).toHaveLength(1); expect(closed[0]!.status).toBe('resolved');
    await queueAndRun(ws, source, failing('source_unreachable'));
    const reopened = await alerts(ws.tenantId, source);
    expect(reopened.map((alert) => alert.status)).toEqual(['resolved', 'open']);
    expect(reopened[1]!.detail).toMatchObject({ count: 1, lastReason: 'source_unreachable' });
    for (const person of [ws.adminId, ws.ownerId]) expect(await notices(ws.tenantId, person)).toHaveLength(2);
    expect(await notices(ws.tenantId, ws.bystanderId)).toEqual([]);
  }, 240_000);

  it('c6_a_night_skipped_because_the_window_closed_counts_and_reaches_admins_and_the_owner_only', async () => {
    const ws = await workspace(); const source = await addSource(ws.owner);
    await queueAndRun(ws, source, failing('source_unreachable'));
    await withTenant(app, ws.tenantId, (db) => bookFirstNightly(db, ws.tenantId, source));
    await withTenant(migrate, ws.tenantId, (db) => db.query(
      "UPDATE profiler.nightly_schedules SET next_run_at=clock_timestamp()-interval '6 hours',window_end_at=clock_timestamp()-interval '1 hour' WHERE tenant_id=$1", [ws.tenantId]));
    let due = await queueDueNightly(worker);
    while (due && due.tenantId !== ws.tenantId) due = await queueDueNightly(worker);
    expect(due).toMatchObject({ skipped: true });
    const alert = await alerts(ws.tenantId, source);
    expect(alert).toHaveLength(1);
    expect(alert[0]).toMatchObject({ status: 'open', detail: { count: 2, lastReason: 'night_window_closed', lastState: 'SKIPPED' } });
    // Already alerted: the skip updates the alert and notifies nobody again; the bystander is never notified.
    for (const person of [ws.adminId, ws.ownerId]) expect((await notices(ws.tenantId, person)).map((note) => note.notification_type)).toEqual(['profile_failed']);
    expect(await notices(ws.tenantId, ws.bystanderId)).toEqual([]);
  }, 180_000);
});

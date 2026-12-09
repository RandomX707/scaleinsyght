import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { createAnalyticPlan, startAnalyticRun } from '@scaleinsyght/analytic';
import { hashPassword } from '@scaleinsyght/api/server';
import { buildTestServer } from '../support/test-api.js';
import { provisionTestTenant } from '../support/tenant.js';

// Decision 99 (10 Dec 2026, K44), contract 1. Who can ask about a source: everyone in the workspace (the default) or only
// the people chosen. A member can ask when the source is shared with them and is refused when it is not; the setting
// grants asking only, never configuration; only an admin or the source's owner can change it, and each change is an
// activity event; a run acts with its starter's own entitlements, so an admin who may change the setting still cannot
// ask about a source not shared with them.
config({ path: '.env' });
function testUrl(key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; PostgreSQL contract tests are never skipped`);
  const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString();
}
const app = new Pool({ connectionString: testUrl('DATABASE_URL'), max: 4 });
const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE'), max: 2 });
const password = 'chosen-askers-password-2026';
let server: Awaited<ReturnType<typeof buildTestServer>>;

type Workspace = { tenantId: string; adminId: string; memberId: string; admin: string; member: string };
async function login(tenantId: string, email: string) {
  const response = await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password } });
  if (response.statusCode !== 200) throw new Error(`login for ${email} answered ${response.statusCode}`);
  return String(response.headers['set-cookie']).split(';')[0]!;
}
async function workspace(): Promise<Workspace> {
  const tenantId = `ask-${randomUUID().slice(0, 8)}`;
  const { userId: adminId } = await provisionTestTenant(migrate, { tenantId, email: `admin@${tenantId}.example`, displayName: 'Admin', password });
  const memberId = await withTenant(migrate, tenantId, async (db) => {
    const user = (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,display_name,password_hash) VALUES($1,$2,$3,$4) RETURNING user_id', [tenantId, `member@${tenantId}.example`, 'Member', hashPassword(password)])).rows[0]!.user_id;
    await db.query("INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,allowed) VALUES($1,$2,'tenant.member',true)", [tenantId, user]);
    return user;
  });
  return { tenantId, adminId, memberId, admin: await login(tenantId, `admin@${tenantId}.example`), member: await login(tenantId, `member@${tenantId}.example`) };
}
async function addSource(cookie: string): Promise<string> {
  const draft = await server.inject({ method: 'POST', url: '/api/connections', headers: { cookie }, payload: { sourceId: 'local-hospital' } });
  const connectionId = String(draft.json().connectionId);
  expect((await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/test`, headers: { cookie } })).statusCode).toBe(200);
  expect((await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/activate`, headers: { cookie }, payload: { scope: [] } })).statusCode).toBe(200);
  return connectionId;
}
const ask = async (cookie: string, connectionId: string) => server.inject({ method: 'POST', url: '/api/runs', headers: { cookie }, payload: { question: 'How many patients are there?', sourceIds: [connectionId] } });
const setAccess = async (cookie: string, connectionId: string, body: unknown) => server.inject({ method: 'PUT', url: `/api/connections/${connectionId}/ask-access`, headers: { cookie }, payload: body as Record<string, unknown> });

describe('contract 1: who can ask about a source (decision 99)', () => {
  beforeAll(async () => { server = await buildTestServer({ pool: app, sessionSecret: 'k'.repeat(64) }); });
  afterAll(async () => { await server.close(); await app.end(); await migrate.end(); });

  it('c1_a_member_can_ask_about_a_source_shared_with_the_workspace_including_one_who_joins_later', async () => {
    const ws = await workspace(); const source = await addSource(ws.admin);
    expect((await ask(ws.member, source)).statusCode).toBe(201);
    const manage = (await server.inject({ method: 'GET', url: `/api/connections/${source}/manage`, headers: { cookie: ws.member } })).json();
    expect(manage.askAccess).toMatchObject({ mode: 'workspace', canAsk: true, canChange: false, members: [], askers: [] });
    // Someone invited after the source was added can ask about it too.
    const invite = await server.inject({ method: 'POST', url: '/api/tenant/invites', headers: { cookie: ws.admin }, payload: { email: `later@${ws.tenantId}.example` } });
    const token = new URL(invite.json().inviteUrl).searchParams.get('token');
    expect((await server.inject({ method: 'POST', url: '/api/auth/invites/accept', payload: { tenantId: ws.tenantId, token, displayName: 'Later', password } })).statusCode).toBe(201);
    expect((await ask(await login(ws.tenantId, `later@${ws.tenantId}.example`), source)).statusCode).toBe(201);
  });

  it('c1_a_member_is_refused_when_not_chosen_and_sharing_never_grants_configuration', async () => {
    const ws = await workspace(); const source = await addSource(ws.admin);
    const restricted = await setAccess(ws.admin, source, { mode: 'selected', members: [] });
    expect(restricted.statusCode).toBe(200);
    expect(restricted.json()).toMatchObject({ mode: 'selected', askers: [ws.adminId], removed: [ws.memberId] }); // the owner keeps access
    const refused = await ask(ws.member, source);
    expect(refused.statusCode).toBe(403); expect(refused.json()).toEqual({ error: 'source_not_active_or_available' });
    // Neither the setting nor the source's configuration can be changed by a member who is not its owner.
    expect((await setAccess(ws.member, source, { mode: 'workspace' })).json()).toEqual({ error: 'ask_access_change_not_allowed' });
    expect((await server.inject({ method: 'PATCH', url: `/api/connections/${source}`, headers: { cookie: ws.member }, payload: { displayName: 'Renamed' } })).statusCode).toBe(403);
    // Chosen again: the member can ask, and still cannot configure it.
    expect((await setAccess(ws.admin, source, { mode: 'selected', members: [ws.memberId] })).json()).toMatchObject({ added: [ws.memberId], removed: [] });
    expect((await ask(ws.member, source)).statusCode).toBe(201);
    expect((await server.inject({ method: 'PATCH', url: `/api/connections/${source}`, headers: { cookie: ws.member }, payload: { displayName: 'Renamed' } })).statusCode).toBe(403);
    expect((await setAccess(ws.admin, source, { mode: 'selected', members: [randomUUID()] })).json()).toEqual({ error: 'ask_access_member_unknown' });
    // Every change is an activity event naming who made it and who gained or lost access.
    const events = await withTenant(app, ws.tenantId, (db) => db.query<{ principal_id: string; safe_details: { mode: string; added: string[]; removed: string[] } }>(
      "SELECT principal_id,safe_details FROM core.activity_events WHERE tenant_id=$1 AND event_type='source_ask_access_changed' AND connector_id=$2 ORDER BY occurred_at", [ws.tenantId, source]));
    expect(events.rows.map((row) => [row.principal_id, row.safe_details])).toEqual([
      [ws.adminId, { mode: 'selected', added: [], removed: [ws.memberId] }],
      [ws.adminId, { mode: 'selected', added: [ws.memberId], removed: [] }],
    ]);
  });

  it('c1_a_run_acts_with_its_starters_entitlements_and_an_admin_cannot_ask_about_a_source_not_shared_with_them', async () => {
    const ws = await workspace();
    const source = await addSource(ws.member); // the member owns it
    expect((await setAccess(ws.member, source, { mode: 'selected', members: [] })).statusCode).toBe(200);
    // The admin may change who can ask (configuration), but asking is refused: the admin right never grants data access.
    const manage = (await server.inject({ method: 'GET', url: `/api/connections/${source}/manage`, headers: { cookie: ws.admin } })).json();
    expect(manage.askAccess).toMatchObject({ mode: 'selected', canChange: true, canAsk: false, askers: [ws.memberId] });
    expect((await ask(ws.admin, source)).statusCode).toBe(403);
    // The same plan, started by each person, is validated against that person's entitlements only.
    const row = await withTenant(app, ws.tenantId, async (db) => (await db.query<{ agent_id: string; group_id: string; group_version: number }>(
      'SELECT connector_agent_id AS agent_id,source_group_id AS group_id,source_group_version AS group_version FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2', [ws.tenantId, source])).rows[0]!);
    const plan = await createAnalyticPlan({ runId: randomUUID(), question: 'How many patients are there?', sources: [{ sourceId: source, agentId: row.agent_id, groupId: row.group_id, groupVersion: row.group_version }] });
    await expect(startAnalyticRun(app, { tenantId: ws.tenantId, principalId: ws.adminId, plan })).rejects.toThrow('principal_not_entitled');
    await expect(startAnalyticRun(app, { tenantId: ws.tenantId, principalId: ws.memberId, plan })).resolves.toBeDefined();
    // Shared again with the whole workspace, the admin's own run is accepted.
    expect((await setAccess(ws.admin, source, { mode: 'workspace' })).json()).toMatchObject({ mode: 'workspace', added: [ws.adminId] });
    const second = await createAnalyticPlan({ runId: randomUUID(), question: 'How many patients are there?', sources: [{ sourceId: source, agentId: row.agent_id, groupId: row.group_id, groupVersion: row.group_version }] });
    await expect(startAnalyticRun(app, { tenantId: ws.tenantId, principalId: ws.adminId, plan: second })).resolves.toBeDefined();
  });
});

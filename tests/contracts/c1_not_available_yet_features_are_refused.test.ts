import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { bookFirstNightly, queueDueNightly } from '@scaleinsyght/profiler';
import { buildTestServer as buildServer } from '../support/test-api.js';
import { hashPassword } from '@scaleinsyght/api/server';

// v1 readiness A5 (9 Dec 2026; decision 97): what is not Real in the gap audit is not offered in v1. Snowflake and
// Databricks (built, not yet verified on a live account) and single sign-on setup (phase 6) are refused by the api, with
// nothing written, unless the deployment enables them (SI_ENABLE_NOT_YET_AVAILABLE). Existing connections keep working.
config({ path: '.env' });
function testUrl(key: 'DATABASE_URL' | 'DATABASE_URL_WORKER' | 'DATABASE_URL_MIGRATE') {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; PostgreSQL contract tests are never skipped`);
  const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString();
}
const appPool = new Pool({ connectionString: testUrl('DATABASE_URL'), max: 2 });
const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE'), max: 1 });
const worker = new Pool({ connectionString: testUrl('DATABASE_URL_WORKER'), max: 1 });
const tenantId = `notyet-${randomUUID()}`; const email = 'admin@notyet.example';
type Server = Awaited<ReturnType<typeof buildServer>>;
const servers: Server[] = [];
const build = async (enabled?: string) => { const server = await buildServer({ pool: appPool, sessionSecret: 's'.repeat(64), testAccounts: [], ...(enabled !== undefined ? { notYetAvailableEnabled: enabled } : {}) }); servers.push(server); return server; };
async function signIn(server: Server) {
  const login = await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password: 'right-password' } });
  expect(login.statusCode).toBe(200); return String(login.headers['set-cookie']).split(';')[0]!;
}
const drafts = () => withTenant(migrate, tenantId, async (db) => Number((await db.query<{ n: string }>("SELECT count(*) AS n FROM registry.connections WHERE tenant_id=$1 AND connector_type IN ('snowflake','databricks')", [tenantId])).rows[0]!.n));
const providers = () => withTenant(migrate, tenantId, async (db) => Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM core.oidc_providers WHERE tenant_id=$1', [tenantId])).rows[0]!.n));
const snowflake = { connectorType: 'snowflake', displayName: 'Aurora', snowflake: { account: 'xy12345', warehouse: 'WH', database: 'DB', role: 'R', username: 'U', authMethod: 'password', password: 'p' } };
const databricks = { connectorType: 'databricks', displayName: 'Lakehouse', databricks: { host: 'dbc.synthetic.invalid', httpPath: '/sql/1.0/warehouses/x', catalog: 'main', schemas: '', authMethod: 'pat', token: 't' } };
const sso = { issuer: 'https://issuer.synthetic.invalid/', clientId: 'client', clientSecretRef: 'OIDC_TEST_CLIENT_SECRET', allowedEmailDomains: ['notyet.example'], enabled: true };

describe('contract 1 features not available yet in v1', () => {
  beforeAll(async () => {
    await withTenant(migrate, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      const user = (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, email, hashPassword('right-password')])).rows[0]!.user_id;
      for (const capability of ['tenant.sso.configure', 'connector.manage']) await db.query('INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,allowed) VALUES($1,$2,$3,true)', [tenantId, user, capability]);
    });
  });
  afterAll(async () => { for (const server of servers) await server.close(); await appPool.end(); await migrate.end(); await worker.end(); });

  it('c1_snowflake_databricks_and_sso_setup_are_not_available_yet_and_nothing_is_written', async () => {
    const server = await build(''); const cookie = await signIn(server);
    expect((await server.inject({ method: 'GET', url: '/api/availability', headers: { cookie } })).json()).toEqual({ notYetAvailable: ['snowflake', 'databricks', 'sso_setup'] });
    for (const payload of [snowflake, databricks]) {
      const response = await server.inject({ method: 'POST', url: '/api/connections', headers: { cookie }, payload });
      expect(response.statusCode, payload.connectorType).toBe(403);
      expect(response.json()).toEqual({ error: 'not_available_yet' });
    }
    const setup = await server.inject({ method: 'POST', url: '/api/tenant/sso', headers: { cookie }, payload: sso });
    expect(setup.statusCode).toBe(403); expect(setup.json()).toEqual({ error: 'not_available_yet' });
    expect(await drafts()).toBe(0); expect(await providers()).toBe(0);
  });

  it('c1_a_deployment_can_enable_a_not_yet_available_feature_to_verify_it', async () => {
    const server = await build('databricks,sso_setup'); const cookie = await signIn(server);
    expect((await server.inject({ method: 'GET', url: '/api/availability', headers: { cookie } })).json()).toEqual({ notYetAvailable: ['snowflake'] });
    expect((await server.inject({ method: 'POST', url: '/api/connections', headers: { cookie }, payload: snowflake })).statusCode).toBe(403);
    expect((await server.inject({ method: 'POST', url: '/api/connections', headers: { cookie }, payload: databricks })).statusCode).not.toBe(403);
    expect((await server.inject({ method: 'POST', url: '/api/tenant/sso', headers: { cookie }, payload: sso })).statusCode).toBe(200);
    expect(await providers()).toBe(1);
  });

  it('c1_an_existing_snowflake_connection_keeps_working_while_snowflake_is_not_available_yet', async () => {
    // #189's promise, tested: the gate refuses only new Snowflake connections. One activated before the gate is listed,
    // opens in Manage and on the Profile page, can be renamed, Run profile now queues a job, and its nightly is queued.
    const server = await build(''); const cookie = await signIn(server);
    const userId = await withTenant(migrate, tenantId, async (db) => (await db.query<{ user_id: string }>('SELECT user_id FROM core.users WHERE tenant_id=$1 AND email=$2', [tenantId, email])).rows[0]!.user_id);
    await withTenant(migrate, tenantId, (db) => db.query("INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,allowed) VALUES($1,$2,'tenant.admin',true) ON CONFLICT DO NOTHING", [tenantId, userId]));
    const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'snowflake' });
    await withTenant(appPool, tenantId, (db) => bookFirstNightly(db, tenantId, connectionId));
    expect((await server.inject({ method: 'GET', url: '/api/availability', headers: { cookie } })).json()).toMatchObject({ notYetAvailable: expect.arrayContaining(['snowflake']) });

    const listed = (await server.inject({ method: 'GET', url: '/api/connections', headers: { cookie } })).json() as { connections: Array<{ connectionId: string }> };
    expect(listed.connections.map((connection) => connection.connectionId)).toContain(connectionId);
    for (const url of [`/api/connections/${connectionId}/manage`, `/api/connections/${connectionId}/profile`])
      expect((await server.inject({ method: 'GET', url, headers: { cookie } })).statusCode, url).toBe(200);
    expect((await server.inject({ method: 'PATCH', url: `/api/connections/${connectionId}`, headers: { cookie }, payload: { displayName: 'Aurora renamed' } })).statusCode).toBe(200);
    const queued = await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/profile-jobs`, headers: { cookie } });
    expect([200, 201, 202], queued.body).toContain(queued.statusCode);
    const jobs = () => withTenant(migrate, tenantId, async (db) => (await db.query<{ job_type: string; state: string }>("SELECT job_type,state FROM profiler.jobs WHERE tenant_id=$1 AND connection_id=$2 ORDER BY created_at", [tenantId, connectionId])).rows);
    expect((await jobs()).filter((job) => job.state === 'QUEUED')).toHaveLength(1);

    // The nightly: cancel the manual job so the connection is free, make the night due, and the scheduler queues it.
    await withTenant(migrate, tenantId, async (db) => {
      await db.query("UPDATE profiler.jobs SET state='CANCELLED' WHERE tenant_id=$1 AND connection_id=$2 AND state='QUEUED'", [tenantId, connectionId]);
      await db.query("UPDATE profiler.nightly_schedules SET next_run_at=clock_timestamp()-interval '1 minute',window_end_at=clock_timestamp()+interval '2 hours' WHERE tenant_id=$1 AND connection_id=$2", [tenantId, connectionId]);
    });
    let due = await queueDueNightly(worker);
    while (due && due.tenantId !== tenantId) due = await queueDueNightly(worker);
    expect(due).toMatchObject({ connectionId, queued: true, skipped: false });
    expect((await jobs()).at(-1)).toEqual({ job_type: 'nightly', state: 'QUEUED' });
  });

  it('c1_the_worker_and_profiler_never_read_the_availability_gate', () => {
    // The gate lives in the api alone, so nothing that discovers, profiles or runs nightly can refuse an existing source.
    const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : []; });
    const readers = ['apps/worker/src', 'packages/profiler/src', 'packages/connectors/src', 'packages/runner/src'].flatMap(files)
      .filter((path) => /SI_ENABLE_NOT_YET_AVAILABLE|not_available_yet|notYetAvailable|availability\.js/.test(readFileSync(path, 'utf8')));
    expect(readers).toEqual([]);
  });
});

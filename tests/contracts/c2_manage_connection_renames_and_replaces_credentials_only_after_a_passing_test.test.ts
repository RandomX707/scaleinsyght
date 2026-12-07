import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Client, Pool } from 'pg';
import { adminUrl, withTenant } from '@scaleinsyght/db';
import { hashPassword } from '@scaleinsyght/api/server';
import { buildTestServer } from '../support/test-api.js';

// Decision 89 (7 Dec 2026): Manage renames a connection and replaces its credential. Only the password, key, user and
// role may change; host, port, account and database may not ("Add a new connection instead"). A new credential is
// saved only if the connection test passes with it. Every change needs the tenant admin right and is audited.
config({ path: '.env' });
const database = process.env.SI_TEST_DATABASE ?? 'si_test';
const testUrl = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`); const url = new URL(value); url.pathname = `/${database}`; return url.toString(); };
const appPool = new Pool({ connectionString: testUrl('DATABASE_URL') }); const adminPool = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE') });
const roles = new Client({ connectionString: adminUrl(database) });
const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
const reader = `c2_manage_${nonce}`; const schema = `c2_manage_${nonce}`;
const tenantId = `manage-${randomUUID()}`; const adminEmail = `admin@${tenantId}.synthetic.invalid`; const memberEmail = `member@${tenantId}.synthetic.invalid`; const pass = 'manage-connection-test-password';
let server: Awaited<ReturnType<typeof buildTestServer>>; let adminCookie = ''; let memberCookie = '';
const host = new URL(testUrl('DATABASE_URL_MIGRATE'));

beforeAll(async () => {
  process.env.CONNECTION_SECRET_KEY = Buffer.alloc(32, 41).toString('base64');
  await roles.connect();
  await roles.query(`CREATE ROLE ${reader} LOGIN PASSWORD 'first-${nonce}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`);
  await adminPool.query(`GRANT CONNECT ON DATABASE ${database} TO ${reader}; CREATE SCHEMA ${schema}; GRANT USAGE ON SCHEMA ${schema} TO ${reader};
    CREATE TABLE ${schema}.accounts(id integer PRIMARY KEY); GRANT SELECT ON ${schema}.accounts TO ${reader};`);
  await withTenant(adminPool, tenantId, async (db) => {
    await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
    const admin = (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash,display_name) VALUES($1,$2,$3,$4) RETURNING user_id', [tenantId, adminEmail, hashPassword(pass), 'Admin'])).rows[0]!.user_id;
    await db.query('INSERT INTO core.users(tenant_id,email,password_hash,display_name) VALUES($1,$2,$3,$4)', [tenantId, memberEmail, hashPassword(pass), 'Member']);
    await db.query("INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,allowed) VALUES($1,$2,'tenant.admin',true)", [tenantId, admin]);
  });
  server = await buildTestServer({ pool: appPool, sessionSecret: 'decision-89-manage-connection-contract-secret-0123', testAccounts: [{ tenantId, email: adminEmail }, { tenantId, email: memberEmail }] });
  const login = async (email: string) => String((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: pass } })).headers['set-cookie']).split(';')[0]!;
  adminCookie = await login(adminEmail); memberCookie = await login(memberEmail);
});
afterAll(async () => {
  await server?.close();
  await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; REVOKE CONNECT ON DATABASE ${database} FROM ${reader}`).catch(() => undefined);
  await roles.query(`DROP ROLE IF EXISTS ${reader}`).catch(() => undefined); await roles.end().catch(() => undefined);
  await appPool.end(); await adminPool.end(); delete process.env.CONNECTION_SECRET_KEY;
});

it('c2_manage_renames_and_replaces_only_the_password_key_user_or_role_after_a_passing_test', async () => {
  const credential = { host: host.hostname, port: Number(host.port || 5432), database, username: reader, password: `first-${nonce}`, sslMode: 'disable' };
  const created = await server.inject({ method: 'POST', url: '/api/connections', headers: { cookie: adminCookie, 'content-type': 'application/json' }, payload: { connectorType: 'postgres', displayName: 'Keystone copy', credential } });
  expect(created.statusCode).toBe(201);
  const connectionId = created.json<{ connectionId: string }>().connectionId;
  expect((await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/activate`, headers: { cookie: adminCookie }, payload: { scope: [] } })).statusCode).toBe(200);
  const versions = async () => withTenant(adminPool, tenantId, async (db) => Number((await db.query<{ n: string }>('SELECT count(*)::text AS n FROM registry.connection_secrets WHERE tenant_id=$1 AND connection_id=$2', [tenantId, connectionId])).rows[0]!.n));
  const events = async () => withTenant(adminPool, tenantId, async (db) => (await db.query<{ event_type: string }>("SELECT event_type FROM core.activity_events WHERE tenant_id=$1 AND event_type IN ('connection_renamed','connection_credentials_replaced') ORDER BY occurred_at", [tenantId])).rows.map((row) => row.event_type));

  // What Manage shows: the source's identity without any secret, and which fields may change.
  const manage = await server.inject({ method: 'GET', url: `/api/connections/${connectionId}/manage`, headers: { cookie: memberCookie } });
  expect(manage.statusCode).toBe(200);
  expect(manage.json()).toMatchObject({ displayName: 'Keystone copy', connectorType: 'postgres', identity: { host: host.hostname, port: credential.port, database, username: reader, sslMode: 'disable' }, credentialFields: ['username', 'password'], admin: false });
  expect(manage.body).not.toContain(credential.password);

  // Only a tenant admin changes anything.
  expect((await server.inject({ method: 'PATCH', url: `/api/connections/${connectionId}`, headers: { cookie: memberCookie }, payload: { displayName: 'Renamed' } })).statusCode).toBe(403);
  expect((await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/credentials`, headers: { cookie: memberCookie }, payload: { change: { password: 'x' } } })).statusCode).toBe(403);

  // Rename: display only, audited.
  const renamed = await server.inject({ method: 'PATCH', url: `/api/connections/${connectionId}`, headers: { cookie: adminCookie }, payload: { displayName: '  Keystone reporting  ' } });
  expect(renamed.json()).toEqual({ connectionId, displayName: 'Keystone reporting' });

  // The host, port and database name the source: changing them is refused, nothing is tested or saved.
  for (const change of [{ host: 'elsewhere.example' }, { database: 'other' }, { port: '5433' }, { password: 'x', host: 'elsewhere.example' }]) {
    const refused = await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/credentials`, headers: { cookie: adminCookie }, payload: { change } });
    expect(refused.statusCode, JSON.stringify(change)).toBe(400); expect(refused.json()).toEqual({ error: 'connection_identity_fixed' });
  }
  // A credential that fails the connection test is not saved. (The local test server trusts local connections, so a
  // wrong password alone would pass; a login that does not exist fails everywhere.)
  const wrong = await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/credentials`, headers: { cookie: adminCookie }, payload: { change: { username: `missing_${nonce}`, password: 'not-the-password' } } });
  expect(wrong.statusCode).toBeGreaterThanOrEqual(400);
  expect(wrong.body).not.toContain('not-the-password');
  expect(await versions()).toBe(1);
  expect((await server.inject({ method: 'GET', url: `/api/connections/${connectionId}/manage`, headers: { cookie: adminCookie } })).json()).toMatchObject({ identity: { username: reader } });

  // The password is rotated in the source; the new one passes the test and replaces the stored credential.
  await roles.query(`ALTER ROLE ${reader} PASSWORD 'second-${nonce}'`);
  const replaced = await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/credentials`, headers: { cookie: adminCookie }, payload: { change: { password: `second-${nonce}` } } });
  expect(replaced.statusCode).toBe(200); expect(replaced.json()).toEqual({ status: 'replaced', readOnly: true });
  expect(replaced.body).not.toContain(`second-${nonce}`);
  expect(await versions()).toBe(2);
  // The connection now reads with the new credential (the cached connector with the old one was dropped).
  const catalog = await server.inject({ method: 'GET', url: `/api/connections/${connectionId}/catalog`, headers: { cookie: adminCookie } });
  expect(catalog.statusCode).toBe(200);
  expect(catalog.json<{ objects: Array<{ qualifiedName: string }> }>().objects.map((object) => object.qualifiedName)).toContain(`${schema}.accounts`);
  expect(await events()).toEqual(['connection_renamed', 'connection_credentials_replaced']);
}, 120_000);

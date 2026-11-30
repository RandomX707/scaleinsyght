import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer, hashPassword } from '@scaleinsyght/api/server';
import { withTenant } from '@scaleinsyght/db';
import { removeStaleDrafts } from '@scaleinsyght/profiler';
import { activateConnection, createConnectionDraft } from '@scaleinsyght/registry';

// Each failed connection test left a new draft behind (six on 4284 from two Snowflake attempts). A retry now reuses
// its draft, and the worker removes drafts never activated (no agent, no profile job, no asset) after 24 hours, in
// every tenant. An activated connection is never touched.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE' | 'DATABASE_URL_WORKER') => {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`);
  const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString();
};
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const workerPool = new Pool({ connectionString: url('DATABASE_URL_WORKER') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
const credential = (password: string) => ({ host: '127.0.0.1', port: 5432, database: 'keystone', username: 'reader', password, sslMode: 'disable' });

async function tenant(prefix: string) {
  const tenantId = `${prefix}-${randomUUID()}`; const email = `${tenantId}@synthetic.example`;
  const userId = await withTenant(migratePool, tenantId, async (db) => {
    await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
    return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, email, hashPassword('synthetic-password')])).rows[0]!.user_id;
  });
  return { tenantId, email, userId };
}
const age = (tenantId: string, connectionId: string, hours: number) => withTenant(migratePool, tenantId, (db) => db.query(`UPDATE registry.connections SET created_at=clock_timestamp()-make_interval(hours=>$3) WHERE tenant_id=$1 AND connection_id=$2`, [tenantId, connectionId, hours]));
const rows = (tenantId: string) => withTenant(migratePool, tenantId, async (db) => (await db.query<{ connection_id: string; status: string; secrets: number }>('SELECT c.connection_id,c.status,(SELECT count(*)::int FROM registry.connection_secrets s WHERE s.tenant_id=c.tenant_id AND s.connection_id=c.connection_id) AS secrets FROM registry.connections c WHERE c.tenant_id=$1', [tenantId])).rows);

describe('contract 2 unactivated drafts', () => {
  // Credentialed drafts are encrypted; CI has no key of its own, so the test sets a throwaway one (as the testbed tests do).
  const savedKey = process.env.CONNECTION_SECRET_KEY;
  beforeAll(() => { process.env.CONNECTION_SECRET_KEY = Buffer.alloc(32, 61).toString('base64'); });
  afterAll(async () => { if (savedKey === undefined) delete process.env.CONNECTION_SECRET_KEY; else process.env.CONNECTION_SECRET_KEY = savedKey; await appPool.end(); await workerPool.end(); await migratePool.end(); });

  it('c2_a_retry_reuses_its_draft_and_never_an_activated_connection', async () => {
    const { tenantId, email, userId } = await tenant('draft-reuse');
    const server = await buildServer({ pool: appPool, sessionSecret: randomUUID() + randomUUID(), testAccounts: [{ tenantId, email }] });
    try {
      const cookie = String((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password: 'synthetic-password' } })).headers['set-cookie']).split(';')[0]!;
      const create = (payload: Record<string, unknown>) => server.inject({ method: 'POST', url: '/api/connections', headers: { cookie }, payload }).then((reply) => { expect(reply.statusCode, reply.body).toBe(201); return reply.json<{ connectionId: string }>().connectionId; });
      const secretOf = async (id: string) => (await withTenant(migratePool, tenantId, (db) => db.query<{ ciphertext: Buffer }>('SELECT ciphertext FROM registry.connection_secrets WHERE tenant_id=$1 AND connection_id=$2', [tenantId, id]))).rows.map((row) => row.ciphertext.toString('base64'));
      const first = await create({ connectorType: 'postgres', displayName: 'Keystone', credential: credential('first-password') });
      const before = await secretOf(first);
      const retried = await create({ draftConnectionId: first, connectorType: 'postgres', displayName: 'Keystone again', credential: credential('second-password') });
      expect(retried).toBe(first);
      const after = await secretOf(first);
      expect(after).toHaveLength(1); expect(after).not.toEqual(before);
      // Another type, or an activated connection, is never reused.
      expect(await create({ draftConnectionId: first, connectorType: 'sql_server', displayName: 'Lumen', credential: { ...credential('x'), port: 1433, trustServerCertificate: true } })).not.toBe(first);
      const active = await createConnectionDraft(appPool, { tenantId, connectorType: 'postgres', sourceRef: `active-${randomUUID()}` });
      await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres', connectionId: active.connectionId });
      const activeRow = () => withTenant(migratePool, tenantId, async (db) => (await db.query<{ status: string; display_name: string }>('SELECT status,display_name FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2', [tenantId, active.connectionId])).rows[0]);
      const was = await activeRow();
      const other = await create({ draftConnectionId: active.connectionId, connectorType: 'postgres', displayName: 'Renamed', credential: credential('y') });
      expect(other).not.toBe(active.connectionId);
      expect(was?.status).toBe('active');
      expect(await activeRow()).toEqual(was);
      expect((await rows(tenantId)).filter((row) => row.status === 'draft')).toHaveLength(3);
    } finally { await server.close(); }
  }, 60_000);

  it('c2_unactivated_drafts_older_than_a_day_are_removed_in_every_tenant_and_activated_ones_never', async () => {
    const a = await tenant('draft-sweep-a'); const b = await tenant('draft-sweep-b');
    const draft = async (tenantId: string) => (await withTenant(appPool, tenantId, (db) => db.query<{ connection_id: string }>("INSERT INTO registry.connections(tenant_id,connector_type,status,display_name) VALUES($1,'snowflake','draft','Harbor cloud') RETURNING connection_id", [tenantId]))).rows[0]!.connection_id;
    const secret = (tenantId: string, id: string) => withTenant(appPool, tenantId, (db) => db.query("INSERT INTO registry.connection_secrets(tenant_id,connection_id,secret_version,ciphertext,nonce,auth_tag) VALUES($1,$2,1,'\\x00','\\x00','\\x00')", [tenantId, id]));
    const oldA = await draft(a.tenantId); await secret(a.tenantId, oldA); await age(a.tenantId, oldA, 25);
    const freshA = await draft(a.tenantId); await age(a.tenantId, freshA, 2);
    const profiledDraft = await draft(a.tenantId); await age(a.tenantId, profiledDraft, 48);
    await withTenant(migratePool, a.tenantId, (db) => db.query("INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state) VALUES($1,$2,'discovery','FAILED')", [a.tenantId, profiledDraft]));
    const activeA = await createConnectionDraft(appPool, { tenantId: a.tenantId, connectorType: 'postgres', sourceRef: `sweep-${randomUUID()}` });
    const activated = await activateConnection(appPool, { tenantId: a.tenantId, principalId: a.userId, connectorType: 'postgres', connectionId: activeA.connectionId });
    await age(a.tenantId, activated.connectionId, 72);
    const oldB = await draft(b.tenantId); await age(b.tenantId, oldB, 30);

    const swept = await removeStaleDrafts(workerPool, { limit: 10_000 });
    expect(swept.removed).toBeGreaterThanOrEqual(2);
    const left = (await rows(a.tenantId)).map((row) => row.connection_id).sort();
    expect(left).toEqual([freshA, profiledDraft, activated.connectionId].sort());
    expect((await rows(a.tenantId)).find((row) => row.connection_id === activated.connectionId)?.status).toBe('active');
    expect(await rows(b.tenantId)).toEqual([]);
    // The removed draft's secret went with it.
    expect(await withTenant(migratePool, a.tenantId, async (db) => (await db.query('SELECT 1 FROM registry.connection_secrets WHERE tenant_id=$1 AND connection_id=$2', [a.tenantId, oldA])).rowCount)).toBe(0);
    // The worker's cross-tenant read sees drafts only, and only inside a claim.
    const visible = await workerPool.connect();
    try {
      await visible.query('RESET app.tenant_id'); await visible.query('BEGIN'); await visible.query("SELECT set_config('app.worker_claim','enabled',true)");
      const seen = (await visible.query<{ status: string }>('SELECT DISTINCT status FROM registry.connections')).rows.map((row) => row.status);
      expect(seen.every((status) => status === 'draft')).toBe(true);
      await visible.query('ROLLBACK');
      expect((await visible.query('SELECT 1 FROM registry.connections')).rowCount).toBe(0);
    } finally { visible.release(); }
  }, 60_000);
});

import { afterAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer, hashPassword } from '@scaleinsyght/api/server';
import { withTenant } from '@scaleinsyght/db';
import { runNextDiscovery } from '@scaleinsyght/profiler';
import { createGoldenConnector, listGoldenSources } from '../support/golden-connectors.js';

// Finding 2 (4284, Snowflake): the card said "Profile queued" while the profile had completed. The list now carries
// the last completed profile beside the latest job, so a later queued, running or skipped run never hides it.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE' | 'DATABASE_URL_WORKER') => {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`);
  const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString();
};
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const workerPool = new Pool({ connectionString: url('DATABASE_URL_WORKER') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
const source = listGoldenSources().find((item) => item.type === 'postgres')!;

describe('contract 5 connector card status', () => {
  afterAll(async () => { await appPool.end(); await workerPool.end(); await migratePool.end(); });

  it('c5_connector_list_carries_the_last_completed_profile_beside_a_skipped_nightly_run', async () => {
    const tenantId = `card-status-${randomUUID()}`; const email = `${tenantId}@synthetic.example`; const password = 'synthetic-password';
    await withTenant(migratePool, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      await db.query('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3)', [tenantId, email, hashPassword(password)]);
    });
    const server = await buildServer({ pool: appPool, sessionSecret: randomUUID() + randomUUID(), testAccounts: [{ tenantId, email }],
      testSources: [{ id: source.id, type: source.type, name: source.name }], testConnectorFor: (id) => id === source.id ? createGoldenConnector(source.id) : null });
    try {
      const cookie = String((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password } })).headers['set-cookie']).split(';')[0]!;
      const connectionId = (await server.inject({ method: 'POST', url: '/api/connections', headers: { cookie }, payload: { sourceId: source.id } })).json<{ connectionId: string }>().connectionId;
      expect((await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/activate`, headers: { cookie }, payload: { scope: [] } })).statusCode).toBe(200);
      const card = async () => (await server.inject({ method: 'GET', url: '/api/connections', headers: { cookie } })).json<{ connections: Array<Record<string, unknown>> }>().connections.find((item) => item.connectionId === connectionId)!;
      expect(await card()).toMatchObject({ lastJobState: 'QUEUED', lastCompletedAt: null });
      expect(await runNextDiscovery(workerPool, async () => createGoldenConnector(source.id), tenantId)).toBe(true);
      const done = await card();
      expect(done).toMatchObject({ lastJobState: 'COMPLETED' });
      expect(done.lastCompletedAt).toBe(done.lastJobAt);
      // A later nightly run skipped on a suspended warehouse (decision 73) is the latest job; the completed profile stays.
      await withTenant(migratePool, tenantId, (db) => db.query("INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state,scheduled,failure_code) VALUES($1,$2,'nightly','CANCELLED',true,'source_warehouse_suspended')", [tenantId, connectionId]));
      expect(await card()).toMatchObject({ lastJobState: 'CANCELLED', lastJobFailure: 'source_warehouse_suspended', lastCompletedAt: done.lastCompletedAt });
    } finally { await server.close(); }
  }, 120_000);
});

import { afterAll, describe, expect, it, vi } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer, hashPassword } from '@scaleinsyght/api/server';
import { withTenant } from '@scaleinsyght/db';
import { connectionTestFailure, type ReadOnlyConnector } from '@scaleinsyght/connectors';
import { createGoldenConnector, listGoldenSources } from '../support/golden-connectors.js';

// Decision 75: a login that can create, change or own objects is a warning, not a refusal. Activation needs the person's
// "Connect anyway", records who chose it, when and why on the connection, and the connector list shows it. A failed test
// answers with its specific code and step, and its sanitized cause is logged on the server.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`);
  const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString();
};
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
const source = listGoldenSources().find((item) => item.type === 'postgres')!;

/** The golden source, with its test() replaced. */
function withTest(test: ReadOnlyConnector['test']): ReadOnlyConnector {
  const inner = createGoldenConnector(source.id);
  return { id: inner.id, type: inner.type, name: inner.name, modelRequests: inner.modelRequests, test,
    discover: (input) => inner.discover(input), profile: (key, scope, mode) => inner.profile(key, scope, mode) } as ReadOnlyConnector;
}

describe('contract 2 write-capable logins (decision 75)', () => {
  afterAll(async () => { await appPool.end(); await migratePool.end(); });

  it('c2_write_capable_login_needs_connect_anyway_and_is_recorded', async () => {
    const tenantId = `write-capable-${randomUUID()}`; const email = `${tenantId}@synthetic.example`; const password = 'synthetic-password';
    const userId = await withTenant(migratePool, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, email, hashPassword(password)])).rows[0]!.user_id;
    });
    let mode: 'write' | 'unexpected' | 'driver' = 'write';
    const test: ReadOnlyConnector['test'] = async () => {
      if (mode === 'unexpected') throw connectionTestFailure('connection_test_failed_checking_role', 'checking_role', '100183 odd failure');
      if (mode === 'driver') throw Object.assign(new Error('password authentication failed for user "svc_reader"'), { code: '28P01' });
      return { ok: true, capabilities: ['discover', 'profile'], readOnly: false, writeAccess: { reason: 'administrative_role' } };
    };
    const server = await buildServer({ pool: appPool, sessionSecret: randomUUID() + randomUUID(), testAccounts: [{ tenantId, email }],
      testSources: [{ id: source.id, type: source.type, name: source.name }], testConnectorFor: (id) => id === source.id ? withTest(test) : null });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const cookie = String((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password } })).headers['set-cookie']).split(';')[0]!;
      const draft = () => server.inject({ method: 'POST', url: '/api/connections', headers: { cookie }, payload: { sourceId: source.id } }).then((reply) => reply.json<{ connectionId: string }>().connectionId);

      // A failed test: its specific code and step; the cause goes to the server log only.
      mode = 'unexpected';
      const failing = await draft();
      const failed = await server.inject({ method: 'POST', url: `/api/connections/${failing}/test`, headers: { cookie } });
      expect([failed.statusCode, failed.json()]).toEqual([400, { error: 'connection_test_failed_checking_role', step: 'checking_role' }]);
      expect(logged).toHaveBeenLastCalledWith(`Connection test for ${failing} failed while checking the role: connection_test_failed_checking_role (100183 odd failure)`);
      // Another connector's driver error: a general code, and only its name and code are logged (its message may name the user).
      mode = 'driver';
      const driver = await server.inject({ method: 'POST', url: `/api/connections/${failing}/test`, headers: { cookie } });
      expect([driver.statusCode, driver.json()]).toEqual([400, { error: 'connection_test_failed' }]);
      expect(logged).toHaveBeenLastCalledWith(`Connection test for ${failing} failed unexpectedly: Error 28P01`);
      expect(JSON.stringify(logged.mock.calls)).not.toContain('svc_reader');

      // A write-capable login: the test passes with a warning; activation waits for "Connect anyway".
      mode = 'write';
      const connectionId = await draft();
      const tested = await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/test`, headers: { cookie } });
      expect(tested.json()).toEqual({ ok: true, capabilities: ['discover', 'profile'], readOnly: false, writeAccess: { reason: 'administrative_role' } });
      const unconfirmed = await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/activate`, headers: { cookie }, payload: { scope: [] } });
      expect([unconfirmed.statusCode, unconfirmed.json()]).toEqual([409, { error: 'connection_write_capable_unconfirmed', writeAccess: { reason: 'administrative_role' } }]);
      const stillDraft = await withTenant(migratePool, tenantId, (db) => db.query('SELECT status,write_capable_reason FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2', [tenantId, connectionId]));
      expect(stillDraft.rows[0]).toEqual({ status: 'draft', write_capable_reason: null });

      const accepted = await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/activate`, headers: { cookie }, payload: { scope: [], connectAnyway: true } });
      expect(accepted.statusCode).toBe(200);
      const row = (await withTenant(migratePool, tenantId, (db) => db.query<{ status: string; write_capable_reason: string; write_capable_accepted_by: string; accepted_recently: boolean }>(
        "SELECT status,write_capable_reason,write_capable_accepted_by,write_capable_accepted_at > now() - interval '1 minute' AS accepted_recently FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2", [tenantId, connectionId]))).rows[0];
      expect(row).toEqual({ status: 'active', write_capable_reason: 'administrative_role', write_capable_accepted_by: userId, accepted_recently: true });
      const created = await withTenant(migratePool, tenantId, (db) => db.query("SELECT safe_payload FROM registry.events WHERE tenant_id=$1 AND connection_id=$2 AND event_type='agent_created'", [tenantId, connectionId]));
      expect(created.rows[0]?.safe_payload).toMatchObject({ write_capable_login: 'administrative_role' });
      const listed = (await server.inject({ method: 'GET', url: '/api/connections', headers: { cookie } })).json<{ connections: Array<{ connectionId: string; writeCapableLogin: string | null }> }>();
      expect(listed.connections.find((item) => item.connectionId === connectionId)?.writeCapableLogin).toBe('administrative_role');
      // Recording a reason without who accepted it is impossible.
      await expect(withTenant(migratePool, tenantId, (db) => db.query("UPDATE registry.connections SET write_capable_accepted_by=NULL WHERE tenant_id=$1 AND connection_id=$2", [tenantId, connectionId]))).rejects.toThrow(/connections_write_capable_accepted/);
    } finally { logged.mockRestore(); await server.close(); }
  }, 60_000);
});

import { afterAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer, hashPassword } from '@scaleinsyght/api/server';
import { withTenant } from '@scaleinsyght/db';
import { runNextDiscovery } from '@scaleinsyght/profiler';
import type { ReadOnlyConnector } from '@scaleinsyght/connectors';
import { createGoldenConnector, listGoldenSources } from '../support/golden-connectors.js';

// Bug (4284, Snowflake): the add flow's "Choose scope" step showed one unticked box that nothing read, and activation
// always sent an empty scope, so everything was profiled. The step now lists the source's catalog before activation;
// activation stores the List only and Exclude choices; the profile then profiles only what was left on Profile and query.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE' | 'DATABASE_URL_WORKER') => {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`);
  const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString();
};
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const workerPool = new Pool({ connectionString: url('DATABASE_URL_WORKER') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
const source = listGoldenSources().find((item) => item.type === 'postgres')!;

describe('contract 2 scope step', () => {
  afterAll(async () => { await appPool.end(); await workerPool.end(); await migratePool.end(); });

  it('c2_scope_step_lists_the_catalog_and_profiles_only_chosen_objects', async () => {
    const tenantId = `scope-step-${randomUUID()}`; const email = `${tenantId}@synthetic.example`; const password = 'synthetic-password';
    await withTenant(migratePool, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      await db.query('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3)', [tenantId, email, hashPassword(password)]);
    });
    const profiled: string[] = [];
    const connectorFor = (): ReadOnlyConnector => {
      const inner = createGoldenConnector(source.id);
      return { ...inner, id: inner.id, type: inner.type, name: inner.name, modelRequests: inner.modelRequests, test: () => inner.test(), discover: (input) => inner.discover(input),
        profile: (key, scope, mode) => inner.profile(key, scope, mode).then((result) => { profiled.push(result.qualifiedName); return result; }),
        ...(inner.structuralReferences ? { structuralReferences: (scope) => inner.structuralReferences!(scope) } : {}) } as ReadOnlyConnector;
    };
    const server = await buildServer({ pool: appPool, sessionSecret: randomUUID() + randomUUID(), testAccounts: [{ tenantId, email }],
      testSources: [{ id: source.id, type: source.type, name: source.name }], testConnectorFor: (id) => id === source.id ? connectorFor() : null });
    try {
      const cookie = String((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password } })).headers['set-cookie']).split(';')[0]!;
      const connectionId = (await server.inject({ method: 'POST', url: '/api/connections', headers: { cookie }, payload: { sourceId: source.id } })).json<{ connectionId: string }>().connectionId;

      // The draft's catalog: names and types, before anything is activated or profiled.
      const listed = await server.inject({ method: 'GET', url: `/api/connections/${connectionId}/catalog`, headers: { cookie } });
      expect(listed.statusCode).toBe(200);
      const objects = listed.json<{ objects: Array<{ qualifiedName: string; type: string }> }>().objects;
      const tables = objects.filter((object) => object.type === 'table');
      expect(tables.length).toBeGreaterThan(2);
      expect(profiled).toEqual([]);

      // Keep one table on Profile and query; one List only; everything else Exclude.
      const [kept, listedOnly, ...rest] = objects;
      const scope = [{ qualifiedName: listedOnly!.qualifiedName, objectType: listedOnly!.type, scopeMode: 'list_only' }, ...rest.map((object) => ({ qualifiedName: object.qualifiedName, objectType: object.type, scopeMode: 'exclude' }))];
      const activated = await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/activate`, headers: { cookie }, payload: { scope } });
      expect(activated.statusCode).toBe(200);
      const stored = await withTenant(migratePool, tenantId, (db) => db.query<{ scope_mode: string; n: string }>('SELECT scope_mode,count(*)::text AS n FROM registry.connection_scopes WHERE tenant_id=$1 AND connection_id=$2 GROUP BY 1 ORDER BY 1', [tenantId, connectionId]));
      expect(stored.rows).toEqual([{ scope_mode: 'exclude', n: String(rest.length) }, { scope_mode: 'list_only', n: '1' }]);

      expect(await runNextDiscovery(workerPool, async () => connectorFor(), tenantId)).toBe(true);
      expect(profiled).toEqual([kept!.qualifiedName]);
    } finally { await server.close(); }
  }, 120_000);
});

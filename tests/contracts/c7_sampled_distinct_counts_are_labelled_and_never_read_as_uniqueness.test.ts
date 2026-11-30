import { afterAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { buildServer, hashPassword } from '@scaleinsyght/api/server';
import { withTenant } from '@scaleinsyght/db';
import { runNextDiscovery } from '@scaleinsyght/profiler';
import type { ReadOnlyConnector } from '@scaleinsyght/connectors';
import { createGoldenConnector, listGoldenSources } from '../support/golden-connectors.js';

// Decision 77 (finding 3: Snowflake showed "—" for Distinct on every column of its large tables). A large table's
// distinct count is measured on its capped sample, stored with distinct_from_sample, shown as a sample's count, and
// never used where a table-wide count is meant: the Markdown export and the planner's uniqueness facts read it as unknown.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE' | 'DATABASE_URL_WORKER') => {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`);
  const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString();
};
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const workerPool = new Pool({ connectionString: url('DATABASE_URL_WORKER') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
const source = listGoldenSources().find((item) => item.type === 'postgres')!;

/** The golden source, with every measured column's distinct count reported as a sample's count. */
function sampled(): ReadOnlyConnector {
  const inner = createGoldenConnector(source.id);
  return { ...inner, id: inner.id, type: inner.type, name: inner.name, modelRequests: inner.modelRequests, test: () => inner.test(), discover: (input) => inner.discover(input),
    profile: async (key, scope, mode) => { const result = await inner.profile(key, scope, mode);
      return { ...result, columns: result.columns.map((column) => column.statistics.distinctCount === null ? column : { ...column, statistics: { ...column.statistics, estimated: true, distinctCount: 7, distinctFromSample: true } }) }; } } as ReadOnlyConnector;
}

describe('contract 7 sampled distinct counts (decision 77)', () => {
  afterAll(async () => { await appPool.end(); await workerPool.end(); await migratePool.end(); });

  it('c7_sampled_distinct_counts_are_labelled_and_never_read_as_uniqueness', async () => {
    const tenantId = `sampled-distinct-${randomUUID()}`; const email = `${tenantId}@synthetic.example`; const password = 'synthetic-password';
    await withTenant(migratePool, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      await db.query('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3)', [tenantId, email, hashPassword(password)]);
    });
    const server = await buildServer({ pool: appPool, sessionSecret: randomUUID() + randomUUID(), testAccounts: [{ tenantId, email }],
      testSources: [{ id: source.id, type: source.type, name: source.name }], testConnectorFor: (id) => id === source.id ? sampled() : null });
    try {
      const cookie = String((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password } })).headers['set-cookie']).split(';')[0]!;
      const connectionId = (await server.inject({ method: 'POST', url: '/api/connections', headers: { cookie }, payload: { sourceId: source.id } })).json<{ connectionId: string }>().connectionId;
      expect((await server.inject({ method: 'POST', url: `/api/connections/${connectionId}/activate`, headers: { cookie }, payload: { scope: [] } })).statusCode).toBe(200);
      expect(await runNextDiscovery(workerPool, async () => sampled(), tenantId)).toBe(true);

      const stored = await withTenant(migratePool, tenantId, (db) => db.query<{ sampled: string; total: string }>('SELECT count(*) FILTER (WHERE distinct_from_sample)::text AS sampled, count(distinct_count)::text AS total FROM profiler.field_profiles WHERE tenant_id=$1', [tenantId]));
      expect(Number(stored.rows[0]!.sampled)).toBeGreaterThan(0);
      expect(stored.rows[0]!.sampled).toBe(stored.rows[0]!.total);

      const table = (await withTenant(migratePool, tenantId, (db) => db.query<{ qualified_name: string }>("SELECT d.qualified_name FROM graph.assets d JOIN profiler.field_profiles p ON p.tenant_id=d.tenant_id JOIN graph.relationships r ON r.tenant_id=d.tenant_id AND r.from_asset_id=d.asset_id AND r.to_asset_id=p.asset_id AND r.relationship_type='CONTAINS' WHERE d.tenant_id=$1 AND p.distinct_from_sample LIMIT 1", [tenantId]))).rows[0]!.qualified_name;
      const object = (await server.inject({ method: 'GET', url: `/api/connections/${connectionId}/dictionary/object?name=${encodeURIComponent(table)}`, headers: { cookie } })).json<{ columns: Array<{ distinctCount: number | null; distinctFromSample?: boolean }> }>();
      expect(object.columns.some((column) => column.distinctCount === 7 && column.distinctFromSample === true)).toBe(true);

      // Where a table-wide count is meant, a sample's count is unknown.
      const markdown = (await server.inject({ method: 'GET', url: `/api/connections/${connectionId}/dictionary/export?format=markdown&object=${encodeURIComponent(table)}`, headers: { cookie } })).body;
      expect(markdown).not.toMatch(/\| 7 \|/);
      // The planner's uniqueness facts (distinct count equal to row count) read a sample's count as unknown.
      expect(readFileSync('apps/api/src/live-planner.ts', 'utf8')).toMatch(/CASE WHEN distinct_from_sample THEN NULL ELSE distinct_count END AS distinct_count/);
    } finally { await server.close(); }
  }, 120_000);
});

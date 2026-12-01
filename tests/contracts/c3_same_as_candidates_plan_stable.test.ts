import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { runProfile } from '@scaleinsyght/profiler';
import { createPostgresConnector, type ReadOnlyConnector } from '@scaleinsyght/connectors';
import { hashPassword } from '@scaleinsyght/api/server';
import { SAME_AS_CANDIDATES_SQL } from '../../apps/api/src/live-planner.js';
import { SAME_AS_CANDIDATES_BEFORE_K31 } from '../support/same-as-candidates-before-k31.js';

// K31 stall (1 Dec 2026): the SAME_AS candidate query ran 89-113 s when it was planned from statistics that had not seen
// the tenant yet (its rows bulk-written after the last ANALYZE): PostgreSQL estimated one asset and cross-joined the
// tenant's 5,898 fields. Here the statistics are made stale on purpose: another tenant is profiled and the graph tables
// analysed, autovacuum is switched off on them (in this test database only, restored afterwards), then the 4284-shaped
// tenant is bulk-loaded. The old query must exceed a 5 s detection limit (the condition is reproduced) and the rewritten
// one must finish within it; after a fresh ANALYZE both must return exactly the same rows in the same order.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`); const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString(); };
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
const tag = randomUUID().replaceAll('-', '').slice(0, 8); const tenantId = `k31plan-${tag}`; const fillerTenant = `k31fill-${tag}`;
const small = [`k31ppg_${tag}`, `k31pms_${tag}`]; const large = [`k31psf_${tag}`, `k31pem_${tag}`]; const filler = `k31pfl_${tag}`;
const FORCED = [['graph.assets', 'tenant_id'], ['graph.assets', 'source_id'], ['graph.relationships', 'tenant_id'], ['graph.assertions', 'tenant_id'], ['graph.id_fields', 'tenant_id']] as const;
const GRAPH = ['graph.assets', 'graph.relationships', 'graph.assertions', 'graph.id_fields', 'graph.evidence', 'graph.id_fingerprints'];
let selected: string[] = [];
const only = (name: string): ReadOnlyConnector => {
  const real = createPostgresConnector({ connectionString: url('DATABASE_URL_MIGRATE'), statementTimeoutMs: 20_000 });
  return new Proxy(real, { get: (target, key) => {
    if (key === 'discover') return async (input: Parameters<ReadOnlyConnector['discover']>[0]) => {
      const found = await target.discover(input); const mine = found.objects.filter((object) => object.qualifiedName.startsWith(`${name}.`));
      return { ...found, objects: mine, unchangedObjects: [], listOnlyObjects: [], excludedObjects: [], inaccessibleObjects: [], coverage: { listed: mine.length, accessible: mine.length, inaccessible: 0 } };
    };
    if (key === 'viewDefinitions' || key === 'routines') return async () => [];
    const value = Reflect.get(target, key, target) as unknown; return typeof value === 'function' ? value.bind(target) : value;
  } }) as ReadOnlyConnector;
};

const columns = (count: number) => Array.from({ length: count }, (_, index) => `attribute_${String(index).padStart(2, '0')} text`).join(', ');
async function tenantWith(id: string): Promise<string> {
  return withTenant(migratePool, id, async (db) => {
    await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [id]);
    return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [id, `${id}@synthetic.example`, hashPassword('synthetic-password')])).rows[0]!.user_id;
  });
}
async function profile(id: string, userId: string, schema: string): Promise<string> {
  const { connectionId } = await activateConnection(appPool, { tenantId: id, principalId: userId, connectorType: 'postgres' });
  await runProfile(appPool, { tenantId: id, connectionId, connector: only(schema), jobType: 'discovery' });
  return connectionId;
}
/** Runs a candidate query for the tenant with a 5 s detection limit; the rows, or 'too_slow'. */
const candidates = (sql: string) => withTenant(appPool, tenantId, async (db) => {
  await db.query("SET LOCAL statement_timeout = '5s'");
  try { return (await db.query(sql, [tenantId, selected])).rows; } catch (error) { if ((error as { code?: string }).code === '57014') return 'too_slow' as const; throw error; }
});

describe('contract 3 SAME_AS candidates do not depend on fresh statistics (K31)', () => {
  beforeAll(async () => {
    process.env.ARTIFACT_MASTER_KEY ??= Buffer.alloc(32, 9).toString('base64');
    // The stall's condition, made certain: statistics that estimate about one row for the tenant and its sources (as for a
    // tenant or source not yet seen by ANALYZE in a shared database), and no autovacuum to refresh them during the test.
    // Test database only; afterAll restores the column settings, autovacuum and fresh statistics.
    await migratePool.query(`CREATE SCHEMA ${filler}`);
    for (let index = 0; index < 3; index++) await migratePool.query(`CREATE TABLE ${filler}.area_${index}(${columns(10)})`);
    await profile(fillerTenant, await tenantWith(fillerTenant), filler);
    for (const [table, column] of FORCED) await migratePool.query(`ALTER TABLE ${table} ALTER COLUMN ${column} SET (n_distinct = -1)`);
    await migratePool.query(`ANALYZE ${GRAPH.join(', ')}`);
    for (const table of GRAPH) await migratePool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
    for (const schema of small) {
      await migratePool.query(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.encounters(encounter_id integer PRIMARY KEY, department_id integer, ${columns(10)});
        CREATE TABLE ${schema}.orders(order_id integer PRIMARY KEY, encounter_id integer REFERENCES ${schema}.encounters(encounter_id), ${columns(10)});
        COMMENT ON COLUMN ${schema}.encounters.encounter_id IS 'sensitivity:identifier'; COMMENT ON COLUMN ${schema}.orders.encounter_id IS 'sensitivity:identifier';
        INSERT INTO ${schema}.encounters(encounter_id, department_id) SELECT n, n % 5 FROM generate_series(1, 300) n;
        INSERT INTO ${schema}.orders(order_id, encounter_id) SELECT n, 1 + n % 250 FROM generate_series(1, 600) n;`);
      for (const table of ['patients', 'providers', 'departments', 'claims', 'visits']) await migratePool.query(`CREATE TABLE ${schema}.${table}(${table}_key integer, order_note text, encounter_note text, ${columns(22)})`);
    }
    for (const schema of large) {
      await migratePool.query(`CREATE SCHEMA ${schema}`);
      for (let index = 0; index < 40; index++) await migratePool.query(`CREATE TABLE ${schema}.subject_area_${String(index).padStart(2, '0')}(order_status text, encounter_ref text, ${columns(68)})`);
    }
    const userId = await tenantWith(tenantId);
    const ids: string[] = [];
    for (const schema of [...small, ...large]) ids.push(await profile(tenantId, userId, schema));
    selected = ids.slice(0, 2);
  }, 900_000);
  afterAll(async () => {
    // Column settings, autovacuum and fresh statistics are restored on every graph table, whatever happened above.
    for (const [table, column] of FORCED) await migratePool.query(`ALTER TABLE ${table} ALTER COLUMN ${column} RESET (n_distinct)`);
    for (const table of GRAPH) await migratePool.query(`ALTER TABLE ${table} RESET (autovacuum_enabled)`);
    await migratePool.query(`ANALYZE ${GRAPH.join(', ')}`);
    for (const schema of [...small, ...large, filler]) await migratePool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await appPool.end(); await migratePool.end();
  });

  it('c3_same_as_candidates_stay_fast_with_statistics_that_have_not_seen_the_tenant', async () => {
    // The condition of the stall is reproduced: the query before the rewrite exceeds the limit.
    expect(await candidates(SAME_AS_CANDIDATES_BEFORE_K31)).toBe('too_slow');
    const rows = await candidates(SAME_AS_CANDIDATES_SQL);
    expect(rows).not.toBe('too_slow');
    expect((rows as unknown[]).length).toBeGreaterThan(0);
  }, 120_000);

  it('c3_same_as_candidates_are_exactly_the_same_rows_in_the_same_order_as_before_the_rewrite', async () => {
    for (const [table, column] of FORCED) await migratePool.query(`ALTER TABLE ${table} ALTER COLUMN ${column} RESET (n_distinct)`);
    await migratePool.query(`ANALYZE ${GRAPH.join(', ')}`);
    const before = await candidates(SAME_AS_CANDIDATES_BEFORE_K31); const after = await candidates(SAME_AS_CANDIDATES_SQL);
    expect(before).not.toBe('too_slow');
    expect((before as unknown[]).length).toBeGreaterThan(0);
    expect(after).toEqual(before);
  }, 120_000);
});

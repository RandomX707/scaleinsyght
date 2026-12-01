import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { runProfile } from '@scaleinsyght/profiler';
import { createPostgresConnector, type ReadOnlyConnector } from '@scaleinsyght/connectors';
import { hashPassword } from '@scaleinsyght/api/server';
import { planLiveQuestion, type PlanningSource } from '../../apps/api/src/live-planner.js';
import { PROVIDER_ENUM_LIMIT, countEnumValues } from '../../apps/api/src/catalog-selection.js';

// K31 (4284, 1 Dec 2026): with two small sources ticked (7 tables each) the planner schema reached 1,013 enum values
// (catalog, linked names and eight SAME_AS candidates repeating their columns) and with all sources 11,082, so questions
// failed with "Too many tables at once". Narrowing kept five tables in every selected source. Now, when still over, only
// the tables the question names in each selected source count, then fewer candidates. The shape of 4284: two small
// sources with matching identifiers and two large wide ones. No model is called: replay mode with no recordings writes the
// request the planner would send, and the test reads it.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`); const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString(); };
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
const tag = randomUUID().replaceAll('-', '').slice(0, 8); const tenantId = `k31-${tag}`;
const small = [`k31pg_${tag}`, `k31ms_${tag}`]; const large = [`k31sf_${tag}`, `k31em_${tag}`];
const sources = new Map<string, PlanningSource>();
const MODEL_KEYS = ['MODEL_REPLAY', 'MODEL_REPLAY_DIR', 'MODEL_REPLAY_MISSES_DIR', 'MODEL_REPLAY_MISSES_FILE', 'OPENAI_API_KEY', 'MODEL_BASE_URL', 'MODEL_CHEAP', 'MODEL_DEFAULT',
  'MODEL_PLANNING', 'MODEL_DAILY_COST_CAP_USD', 'MODEL_DAILY_USER_COST_CAP_USD', 'IDENTIFIER_FINGERPRINT_KEY', 'MODEL_PRICING_JSON'] as const;
const saved = new Map<string, string | undefined>();
const misses = mkdtempSync(join(tmpdir(), 'k31-misses-')); const replay = mkdtempSync(join(tmpdir(), 'k31-replay-'));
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
/** The planner request for a question over some sources, or the error that ended planning before any request. */
async function plan(question: string, names: string[]) {
  for (const file of readdirSync(misses)) rmSync(join(misses, file));
  const error = await planLiveQuestion(appPool, tenantId, question, names.map((name) => sources.get(name)!), []).then(() => null, (failure: Error) => failure.message);
  const file = readdirSync(misses).find((name) => name.endsWith('.json'));
  const request = file ? (JSON.parse(readFileSync(join(misses, file), 'utf8')) as { request?: { response_format: unknown; messages: Array<{ role: string; content: string }> }; response_format?: unknown; messages?: Array<{ role: string; content: string }> }) : null;
  const body = request?.request ?? request;
  const tables = body ? (JSON.parse(body.messages!.find((message) => message.role === 'user')!.content) as { metadata: { structural: { sources: Array<{ assets: Array<{ qualified_name: string }> }> } } }).metadata.structural.sources.map((source) => source.assets.map((asset) => asset.qualified_name)) : [];
  return { error, enums: body ? countEnumValues(body.response_format) : null, tables };
}

describe('contract 3 planner schema counts only the named tables of the selected sources (K31)', () => {
  beforeAll(async () => {
    process.env.ARTIFACT_MASTER_KEY ??= Buffer.alloc(32, 9).toString('base64');
    // Synthetic model settings, never a real key or address (as c7_model_gateway_contract): the test must not depend on a
    // developer's .env, and replay mode never reaches the network. Restored afterwards.
    for (const key of MODEL_KEYS) saved.set(key, process.env[key]);
    Object.assign(process.env, { MODEL_REPLAY: 'replay', MODEL_REPLAY_DIR: replay, MODEL_REPLAY_MISSES_DIR: misses, MODEL_REPLAY_MISSES_FILE: join(misses, 'misses.log'),
      OPENAI_API_KEY: 'synthetic-test-key-never-real', MODEL_BASE_URL: 'https://gateway.invalid/v1', MODEL_CHEAP: 'test-cheap', MODEL_DEFAULT: 'test-strong', MODEL_PLANNING: 'test-strong',
      MODEL_DAILY_COST_CAP_USD: '2', MODEL_DAILY_USER_COST_CAP_USD: '2', IDENTIFIER_FINGERPRINT_KEY: 'f'.repeat(48),
      MODEL_PRICING_JSON: JSON.stringify({ 'test-cheap': { inputPerMillionUsd: 0.2, outputPerMillionUsd: 0.8 }, 'test-strong': { inputPerMillionUsd: 2, outputPerMillionUsd: 10 } }) });
    // Two small systems: encounters and orders keyed by the same encounter numbers, and five more tables whose columns
    // the question's words match (as on 4284), so ordinary narrowing keeps them.
    for (const schema of small) {
      await migratePool.query(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.encounters(encounter_id integer PRIMARY KEY, department_id integer, ${columns(10)});
        CREATE TABLE ${schema}.orders(order_id integer PRIMARY KEY, encounter_id integer REFERENCES ${schema}.encounters(encounter_id), ${columns(10)});
        COMMENT ON COLUMN ${schema}.encounters.encounter_id IS 'sensitivity:identifier'; COMMENT ON COLUMN ${schema}.orders.encounter_id IS 'sensitivity:identifier';
        INSERT INTO ${schema}.encounters(encounter_id, department_id) SELECT n, n % 5 FROM generate_series(1, 300) n;
        INSERT INTO ${schema}.orders(order_id, encounter_id) SELECT n, 1 + n % 250 FROM generate_series(1, 600) n;`);
      for (const table of ['patients', 'providers', 'departments', 'claims', 'visits']) await migratePool.query(`CREATE TABLE ${schema}.${table}(${table}_key integer, order_note text, encounter_note text, ${columns(22)})`);
    }
    // Two large systems: 40 wide tables of 70 columns whose names the question does not use but whose columns it matches
    // (order and encounter fields, as in test_emr and Snowflake on 4284); unselected in the first question.
    for (const schema of large) {
      await migratePool.query(`CREATE SCHEMA ${schema}`);
      for (let index = 0; index < 40; index++) await migratePool.query(`CREATE TABLE ${schema}.subject_area_${String(index).padStart(2, '0')}(order_status text, encounter_ref text, ${columns(68)})`);
    }
    const userId = await withTenant(migratePool, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, `${tenantId}@synthetic.example`, hashPassword('synthetic-password')])).rows[0]!.user_id;
    });
    for (const schema of [...small, ...large]) {
      const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
      await runProfile(appPool, { tenantId, connectionId, connector: only(schema), jobType: 'discovery' });
      const row = (await withTenant(migratePool, tenantId, (db) => db.query<PlanningSource>(`SELECT connection_id AS source_id,connector_agent_id AS agent_id,source_group_id AS group_id,source_group_version AS group_version,display_name,connector_type FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2`, [tenantId, connectionId]))).rows[0]!;
      sources.set(schema, { ...row, display_name: schema });
    }
  }, 600_000);
  afterAll(async () => {
    for (const schema of [...small, ...large]) await migratePool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(misses, { recursive: true, force: true }); rmSync(replay, { recursive: true, force: true }); await appPool.end(); await migratePool.end();
  });

  it('c3_two_small_selected_sources_fit_by_counting_only_the_tables_the_question_names', async () => {
    const result = await plan('How many orders have a matching encounter in the other system?', small);
    // Planning reached the model gateway, which recorded the request it would have sent (no model in replay).
    expect(result.error).toBe('model_replay_missing');
    expect(result.enums).not.toBeNull(); expect(result.enums!).toBeLessThanOrEqual(PROVIDER_ENUM_LIMIT);
    // The tables the question names are in, in both selected sources; the large unselected sources are not.
    for (const [index, schema] of small.entries()) expect(result.tables[index]).toEqual(expect.arrayContaining([`${schema}.encounters`, `${schema}.orders`]));
    expect(result.tables).toHaveLength(2);
  }, 120_000);

  it('c3_all_sources_selected_still_fit_the_large_unnamed_ones_contribute_no_tables', async () => {
    const result = await plan('How many orders have a matching encounter in the other system?', [...small, ...large]);
    expect(result.error).toBe('model_replay_missing');
    expect(result.enums!).toBeLessThanOrEqual(PROVIDER_ENUM_LIMIT);
    expect(result.tables[2]).toEqual([]); expect(result.tables[3]).toEqual([]);
  }, 120_000);
});

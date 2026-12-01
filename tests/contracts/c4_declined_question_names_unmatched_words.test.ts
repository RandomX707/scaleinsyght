import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { runProfile } from '@scaleinsyght/profiler';
import { createPostgresConnector, type ReadOnlyConnector } from '@scaleinsyght/connectors';
import { buildServer, hashPassword } from '@scaleinsyght/api/server';

// K26: when the planner has declined a question (analytic_query_unsupported), the run detail names the question's
// words that match no table or column in the sources asked about, and the closest real tables. Shown to the asker only;
// nothing is stored; other outcomes are unchanged.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`); const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString(); };
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
const tag = randomUUID().replaceAll('-', '').slice(0, 8);
const schema = `k26_${tag}`; const tenantId = `k26-${tag}`; const password = 'Decline-Finding-Password-A1!';
const owner = `owner-${tag}@example.invalid`; const member = `member-${tag}@example.invalid`;
let server: Awaited<ReturnType<typeof buildServer>>; let sourceId = '';
const only = (name: string): ReadOnlyConnector => {
  const real = createPostgresConnector({ connectionString: url('DATABASE_URL_MIGRATE'), statementTimeoutMs: 10_000 });
  return new Proxy(real, { get: (target, key) => {
    if (key === 'discover') return async (input: Parameters<ReadOnlyConnector['discover']>[0]) => {
      const found = await target.discover(input); const mine = found.objects.filter((object) => object.qualifiedName.startsWith(`${name}.`));
      return { ...found, objects: mine, unchangedObjects: [], listOnlyObjects: [], excludedObjects: [], inaccessibleObjects: [], coverage: { listed: mine.length, accessible: mine.length, inaccessible: 0 } };
    };
    if (key === 'structuralReferences' || key === 'viewDefinitions' || key === 'routines') return async () => [];
    const value = Reflect.get(target, key, target) as unknown; return typeof value === 'function' ? value.bind(target) : value;
  } }) as ReadOnlyConnector;
};
const login = async (email: string) => String((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password } })).headers['set-cookie']).split(';')[0]!;
async function declined(question: string, reason = 'analytic_query_unsupported') {
  const cookie = await login(owner);
  const created = await server.inject({ method: 'POST', url: '/api/runs', headers: { cookie }, payload: { question, sourceIds: [sourceId] } });
  expect(created.statusCode).toBe(201);
  const runId = created.json<{ runId: string }>().runId;
  // The planning worker's outcome, written as it writes it: state and terminal event in one transaction.
  await withTenant(migratePool, tenantId, async (db) => {
    const next = Number((await db.query<{ n: string }>('SELECT coalesce(max(sequence),0)+1 AS n FROM runs.events WHERE tenant_id=$1 AND run_id=$2', [tenantId, runId])).rows[0]!.n);
    await db.query("UPDATE runs.runs SET state='FAILED',state_version=state_version+1 WHERE tenant_id=$1 AND run_id=$2", [tenantId, runId]);
    await db.query("INSERT INTO runs.events(tenant_id,run_id,sequence,event_type,safe_payload) VALUES($1,$2,$3,'run_terminal',$4::jsonb)", [tenantId, runId, next, JSON.stringify({ state: 'FAILED', reason })]);
  });
  return { runId, cookie };
}

describe('contract 4 declined question names unmatched words (K26)', () => {
  beforeAll(async () => {
    process.env.ARTIFACT_MASTER_KEY ??= Buffer.alloc(32, 9).toString('base64');
    await migratePool.query(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.encounters(encounter_id text, department_id integer, admitted_at date);
      CREATE TABLE ${schema}.orders(order_id text, encounter_id text, order_type text, amount numeric); CREATE TABLE ${schema}.departments(department_id integer, department_name text);`);
    const userIds = await withTenant(migratePool, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      await db.query("INSERT INTO registry.capabilities(tenant_id,capability_id,active_version,effect_class,effect_safety,enabled) VALUES($1,'analytic.read',1,'READ','not_applicable',true)", [tenantId]);
      const ids: string[] = [];
      for (const email of [owner, member]) ids.push((await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash,display_name) VALUES($1,$2,$3,$4) RETURNING user_id', [tenantId, email, hashPassword(password), 'Person'])).rows[0]!.user_id);
      return ids;
    });
    const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userIds[0]!, connectorType: 'postgres' });
    sourceId = connectionId;
    await runProfile(appPool, { tenantId, connectionId, connector: only(schema), jobType: 'discovery' });
    await withTenant(migratePool, tenantId, (db) => db.query("INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,resource_id) VALUES($1,$2,'analytic.read',$3)", [tenantId, userIds[0], sourceId]));
    server = await buildServer({ pool: appPool, sessionSecret: 'k26-decline-finding-session-secret-0123456789',
      // No test planner: the question is queued for the planning worker (runs.planning_requests), as in the product.
      testAccounts: [{ tenantId, email: owner }, { tenantId, email: member }] });
  }, 120_000);
  afterAll(async () => { await server?.close(); await migratePool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await appPool.end(); await migratePool.end(); });

  it('c4_a_declined_question_names_the_word_that_matches_no_table_and_the_closest_tables', async () => {
    const { runId, cookie } = await declined('How many charges were linked to encounters by department?');
    const detail = (await server.inject({ method: 'GET', url: `/api/runs/${runId}`, headers: { cookie } })).json<{ terminal: { reason: string; finding: { terms: string[]; closest: string[]; message: string } } }>();
    expect(detail.terminal.reason).toBe('analytic_query_unsupported');
    expect(detail.terminal.finding.terms).toEqual(['charges']);
    expect(detail.terminal.finding.closest[0]).toBe(`${schema}.encounters`);
    expect(detail.terminal.finding.message).toMatch(/^No table or column in .+ matches "charges"\. Closest tables: /);
    // Nothing is stored: the terminal event holds only the planner's outcome.
    const stored = await withTenant(migratePool, tenantId, (db) => db.query<{ safe_payload: Record<string, unknown> }>("SELECT safe_payload FROM runs.events WHERE tenant_id=$1 AND run_id=$2 AND event_type='run_terminal'", [tenantId, runId]));
    expect(Object.keys(stored.rows[0]!.safe_payload).sort()).toEqual(['reason', 'state']);
    // Another person in the tenant cannot read the run.
    expect((await server.inject({ method: 'GET', url: `/api/runs/${runId}`, headers: { cookie: await login(member) } })).statusCode).toBe(404);
  });

  it('c4_no_finding_when_every_word_matches_or_the_outcome_is_not_a_decline', async () => {
    const matched = await declined('How many orders per encounter department?');
    expect((await server.inject({ method: 'GET', url: `/api/runs/${matched.runId}`, headers: { cookie: matched.cookie } })).json<{ terminal: { finding: unknown } }>().terminal.finding).toBeNull();
    const other = await declined('How many charges were linked to encounters by department?', 'source_timeout');
    expect((await server.inject({ method: 'GET', url: `/api/runs/${other.runId}`, headers: { cookie: other.cookie } })).json<{ terminal: Record<string, unknown> }>().terminal).not.toHaveProperty('finding');
  });
});

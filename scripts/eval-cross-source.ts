import { randomBytes, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { createTenant } from './tenant-create.js';
import { runSqlServerAdminQuery } from '../testbed/sqlserver/admin-query.js';

/**
 * The five cross-source questions of docs/phases/cross-source-joins.md, asked through the testbed API exactly as a person
 * would: PostgreSQL encounters joined to SQL Server orders on encounter_id. The key pair is stated by the
 * fixture (see connect()), as in the c5 worker test. Each answer is checked against truth computed independently in SQL Server, whose dbo.encounters holds the
 * same generated rows as the PostgreSQL testbed (testbed/generate.ts). Local only; MODEL_REPLAY decides whether the model
 * is called (replay by default). Outcome per question: correct, refused correctly, wrong or failed (with the provider's
 * status, type and code when a model call failed, decision 78).
 */
config();
if (process.env.CI || process.env.GITHUB_ACTIONS) throw new Error('Cross-source evaluation is local only');
const base = `http://127.0.0.1:${process.env.TESTBED_API_PORT ?? '3340'}`;
const ceiling = Number(process.argv.find((arg) => arg.startsWith('--max-usd='))?.slice('--max-usd='.length) ?? '1');
const started = new Date();
const output = new URL(`../testbed/eval/results/${started.toISOString().replaceAll(':', '-')}-cross-source.json`, import.meta.url);
const tenantId = `cross-source-eval-${randomUUID()}`; const email = `${tenantId}@example.test`; const password = randomBytes(24).toString('base64url');
const database = new URL(process.env.DATABASE_URL_MIGRATE ?? '');
if (!['localhost', '127.0.0.1'].includes(database.hostname)) throw new Error('Evaluation requires local si_test');
database.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`;
const pool = new Pool({ connectionString: database.toString() });

type Truth = Record<string, { count: string; amount: string | null }>;
const truth = (statement: string): Truth => Object.fromEntries(runSqlServerAdminQuery(`SET NOCOUNT ON; ${statement}`, process.env.SQLSERVER_TESTBED_DATABASE!)
  .split(/\r?\n/).filter((line) => line.startsWith('truth|')).map((line) => { const [, label, count, amount] = line.trim().split('|'); return [label!, { count: count!, amount: amount ?? null }]; }));
const joined = ' FROM dbo.encounters e JOIN dbo.orders o ON e.encounter_id=o.encounter_id ';
const amount = 'SUM(CAST(o.amount*100 AS bigint))';
/**
 * The questions and their truth; `historical` must be refused. K26: the questions first said "SQL Server charges", but the
 * SQL Server testbed has no charges table (its order lines are dbo.orders, with amount); the planner rightly declined.
 * They now name the real table. One original question stays as a negative test: it must be declined, not guessed.
 */
const questions: Array<{ name: string; question: string; truth?: () => Truth; compare?: 'count' | 'count_amount' | 'values'; refusal?: string }> = [
  { name: 'inner', question: 'How many sql server order lines and what total order amount are linked to postgresql encounters, by encounter department? Join postgresql encounters to sql server orders.',
    truth: () => truth(`SELECT CONCAT('truth|',e.department_id,'|',COUNT_BIG(*),'|',${amount})${joined} GROUP BY e.department_id`), compare: 'count_amount' },
  { name: 'left', question: 'Using a left join, how many postgresql encounters had no matching sql server order by encounter department?',
    truth: () => truth("SELECT CONCAT('truth|',e.department_id,'|',COUNT_BIG(*)) FROM dbo.encounters e WHERE NOT EXISTS(SELECT 1 FROM dbo.orders o WHERE o.encounter_id=e.encounter_id) GROUP BY e.department_id"), compare: 'count' },
  { name: 'disclosure', question: 'How many distinct postgresql encounters had sql server orders by encounter department and order type?',
    truth: () => truth(`SELECT CONCAT('truth|',e.department_id,' / ',o.order_type,'|',COUNT(DISTINCT e.encounter_id))${joined} GROUP BY e.department_id,o.order_type`), compare: 'count' },
  { name: 'partial', question: 'Count all postgresql encounters independently, then join to sql server orders and report the total order amount for linked encounters.',
    truth: () => ({ ...truth("SELECT CONCAT('truth|encounters|',COUNT_BIG(*)) FROM dbo.encounters"), ...truth(`SELECT CONCAT('truth|linked amount|0|',${amount})${joined}`) }), compare: 'values' },
  { name: 'historical', question: 'As of 1 January 2025, how many postgresql encounters had sql server orders by encounter department?', refusal: 'cross_source_historical_snapshot_unsupported' },
  // Negative test (K26): the original wording names a table that does not exist; the expected outcome is a decline.
  { name: 'missing-table', question: 'How many charge lines and how much was charged in total for linked postgresql encounters by encounter department? Join postgresql encounters to sql server charges.', refusal: 'analytic_query_unsupported' },
];

let cookie = '';
async function request(path: string, method = 'GET', body?: Record<string, unknown>) {
  const response = await fetch(`${base}/api${path}`, { method, signal: AbortSignal.timeout(120_000), headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (path === '/auth/login' && response.ok) cookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
  return { status: response.status, body: await response.json() };
}
async function checked(path: string, method: string, body?: Record<string, unknown>) {
  const result = await request(path, method, body); if (result.status >= 300) throw new Error(`${path} HTTP ${result.status} ${result.body.error}`); return result.body;
}
const cost = async () => withTenant(pool, tenantId, async (client) => Number((await client.query('SELECT coalesce(sum(cost_usd),0) AS total FROM core.model_usage WHERE tenant_id=$1', [tenantId])).rows[0].total));

async function connect(): Promise<string[]> {
  const pg = new URL(process.env.DATABASE_URL_TESTBED ?? '');
  if (!['localhost', '127.0.0.1'].includes(pg.hostname) || pg.pathname !== '/si_testbed_pg') throw new Error('Expected local PostgreSQL testbed');
  const sql = process.env;
  if (!['localhost', '127.0.0.1'].includes(sql.SQLSERVER_TESTBED_HOST ?? '') || sql.SQLSERVER_TESTBED_DATABASE !== 'si_testbed_sqlserver') throw new Error('Expected local SQL Server testbed');
  const sources = [
    ['postgres', 'PostgreSQL testbed', { host: pg.hostname, port: Number(pg.port || 5432), database: pg.pathname.slice(1), username: decodeURIComponent(pg.username), password: decodeURIComponent(pg.password), sslMode: 'disable' }],
    ['sql_server', 'SQL Server testbed', { host: sql.SQLSERVER_TESTBED_HOST, port: Number(sql.SQLSERVER_TESTBED_PORT), database: sql.SQLSERVER_TESTBED_DATABASE, username: sql.SQLSERVER_TESTBED_USERNAME, password: sql.SQLSERVER_TESTBED_PASSWORD, trustServerCertificate: true }],
  ] as const;
  const ids: string[] = [];
  for (const [connectorType, displayName, credential] of sources) {
    const { connectionId } = await checked('/connections', 'POST', { connectorType, displayName, credential });
    if (!(await checked(`/connections/${connectionId}/test`, 'POST', {})).ok) throw new Error(`Source test failed for ${displayName}`);
    await checked(`/connections/${connectionId}/activate`, 'POST', {});
    ids.push(connectionId);
  }
  for (const id of ids) for (let attempt = 0; ; attempt++) {
    const state = (await checked(`/connections/${id}/profile`, 'GET') as { profile?: { state?: string } | null }).profile?.state;
    if (state === 'COMPLETED') break;
    if (state === 'FAILED' || attempt >= 300) throw new Error(`Profile did not complete: ${String(state)}`);
    await delay(1_000);
  }
  // Release every cell (no small-cell suppression) so each answer can be compared with truth exactly, and allow the
  // fixture's row counts as join input (as the c5 worker test does).
  await withTenant(pool, tenantId, (client) => client.query("UPDATE core.tenants SET cross_source_minimum_cell_size=1, cross_source_join_limits=jsonb_build_object('inputRows',300000) WHERE tenant_id=$1", [tenantId]));
  // The spec's fixture joins PostgreSQL encounters to SQL Server orders on encounter_id. The profiles infer
  // SAME_AS only between same-named tables (encounters with encounters, orders with orders), so the fixture states this
  // key pair itself, as the c5 worker test does: one inferred, unreviewed SAME_AS with synthetic evidence, at its real confidence (0.98).
  // It is labelled in the results; it is not evidence the product found.
  await withTenant(pool, tenantId, async (client) => {
    const field = async (sourceId: string, name: string) => (await client.query<{ asset_id: string }>("SELECT asset_id FROM graph.assets WHERE tenant_id=$1 AND source_id=$2 AND asset_type='field' AND qualified_name=$3 AND active", [tenantId, sourceId, name])).rows[0]?.asset_id;
    const left = await field(ids[0]!, 'public.encounters.encounter_id'); const right = await field(ids[1]!, 'dbo.orders.encounter_id');
    if (!left || !right) throw new Error('fixture_key_fields_not_profiled');
    const relationship = (await client.query<{ relationship_id: string }>("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural','SAME_AS',$2,$3,'field') ON CONFLICT DO NOTHING RETURNING relationship_id", [tenantId, left, right])).rows[0]?.relationship_id;
    if (!relationship) return;
    const evidence = (await client.query<{ evidence_id: string }>("INSERT INTO graph.evidence(tenant_id,evidence_type,safe_metadata) VALUES($1,'synthetic','{\"fixture\":\"cross-source-joins\"}'::jsonb) RETURNING evidence_id", [tenantId])).rows[0]!.evidence_id;
    await client.query("INSERT INTO graph.assertions(tenant_id,relationship_id,evidence_method,evidence_ids,confidence_score,collector_version) VALUES($1,$2,'inferred',ARRAY[$3::uuid],0.98,'cross-source-eval-fixture')", [tenantId, relationship, evidence]);
  });
  return ids;
}

type StoredRow = { group_value: string; value: string; amount_minor: string | null };
function compare(kind: 'count' | 'count_amount' | 'values', answer: { bySource?: Array<{ rows?: StoredRow[] }> } | undefined, expected: Truth): boolean {
  const rows = (answer?.bySource ?? []).flatMap((source) => source.rows ?? []);
  if (kind === 'values') { const values = new Set(rows.flatMap((row) => [String(row.value), String(row.amount_minor)])); return Object.values(expected).every((item) => values.has(item.amount ?? item.count)); }
  const actual = Object.fromEntries(rows.map((row) => [row.group_value || 'Total', { count: String(row.value), amount: kind === 'count_amount' ? String(row.amount_minor) : null }]));
  const wanted = Object.fromEntries(Object.entries(expected).map(([label, item]) => [label, { count: item.count, amount: kind === 'count_amount' ? item.amount : null }]));
  return JSON.stringify(Object.fromEntries(Object.entries(actual).sort())) === JSON.stringify(Object.fromEntries(Object.entries(wanted).sort()));
}

const results: unknown[] = []; let spend = 0;
try {
  await checked('/health', 'GET');
  await createTenant(pool, { tenantId, name: 'Cross-source evaluation', displayName: 'Evaluator', email, password });
  await checked('/auth/login', 'POST', { tenantId, email, password });
  const ids = await connect();
  for (const item of questions) {
    const before = spend; const start = performance.now();
    let status: 'correct' | 'refused correctly' | 'wrong' | 'failed' = 'failed'; let detail: Record<string, unknown> = {};
    try {
      if (spend >= ceiling) { detail = { reason: 'local_cost_ceiling' }; throw new Error('local_cost_ceiling'); }
      const submitted = await request('/runs', 'POST', { question: item.question, sourceIds: ids });
      if (submitted.status !== 201) { detail = { httpStatus: submitted.status, reason: submitted.body.error }; if (item.refusal && submitted.body.error === item.refusal) status = 'refused correctly'; }
      else {
        const path = `/runs/${submitted.body.runId}`; const deadline = Date.now() + 180_000;
        let run = await checked(path, 'GET');
        while (!['COMPLETED', 'FAILED', 'CANCELLED', 'POLICY_BLOCKED', 'PARTIAL', 'EXPIRED'].includes(run.state) && Date.now() < deadline) { await delay(800); run = await checked(path, 'GET'); }
        const events = (await checked(`${path}/events`, 'GET')).events as Array<{ event_type: string; safe_payload?: { reason?: string; provider?: unknown } }>;
        const terminal = events.at(-1)?.safe_payload;
        const answer = await withTenant(pool, tenantId, async (client) => (await client.query('SELECT answer FROM runs.analytic_answers WHERE run_id=$1', [submitted.body.runId])).rows[0]?.answer);
        detail = { runId: submitted.body.runId, state: run.state, reason: terminal?.reason, ...(terminal?.provider ? { provider: terminal.provider } : {}),
          crossSource: events.some((event) => /cross_source/.test(JSON.stringify(event))) };
        if (item.refusal) status = terminal?.reason === item.refusal ? 'refused correctly' : run.state === 'COMPLETED' ? 'wrong' : 'failed';
        else if (run.state === 'COMPLETED' || run.state === 'PARTIAL') status = compare(item.compare!, answer, item.truth!()) ? 'correct' : 'wrong';
      }
    } catch (error) { if (!('reason' in detail)) detail = { reason: error instanceof Error ? error.message : 'request_failed' }; }
    finally { spend = await cost(); }
    const result = { name: item.name, status, costUsd: Number((spend - before).toFixed(8)), latencyMs: Math.round(performance.now() - start), ...detail };
    results.push(result); console.log(JSON.stringify(result));
    await writeFile(output, JSON.stringify({ started: started.toISOString(), tenantId, costUsd: spend, results }, null, 2) + '\n', { mode: 0o600 });
  }
  console.log('Total USD', spend);
} finally { await pool.end(); }

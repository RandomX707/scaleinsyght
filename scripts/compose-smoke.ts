// CI's deployment smoke test (EC2 plan, PR 2 of 3). It drives the compose stack as a person would, through the web port,
// and fails on the first step a v1 deployment would get wrong:
//   1. the first tenant and admin are created with `tenant:create --password-stdin` in the db-migrate container;
//   2. the admin signs in through the web port (web forwards /api to the api);
//   3. the CI sample PostgreSQL source (plus one view this script adds) is connected, tested, activated and profiled;
//   4. the Dictionary lists its tables and the view, and the view's lineage was parsed by the sqlparse container
//      (a "parser unavailable" gap means SQLPARSE_URL is wrong);
//   5. a workbook is uploaded and profiled (the worker reads it from the shared artifact volume);
//   6. an invite link uses PUBLIC_APP_URL;
//   7. one question is asked with the model on replay (zero spend): the worker's gateway, fully configured, builds its
//      planning request and stops at the replay recordings, so the misses log names a plan request and no live call is made;
//   8. the nightly backup runs as si_backup and its dump restores into a fresh database (decision 93).
// Every wait is bounded and says why it gave up. Run from the repository root after `docker compose up -d --wait`.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { config } from 'dotenv';
import { Client } from 'pg';
import { adminUrl } from '@scaleinsyght/db';

config({ path: '.env' });
const WEB = process.env.SMOKE_WEB_URL ?? 'http://127.0.0.1:4173';
const DOMAIN = process.env.SI_DOMAIN; if (!DOMAIN) throw new Error('SI_DOMAIN is required (the same value compose was started with)');
const sample = new URL(process.env.DATABASE_URL_SAMPLE_SOURCE ?? ''); if (!sample.hostname) throw new Error('DATABASE_URL_SAMPLE_SOURCE is required; run pnpm db:setup:sample first');
// The worker reaches the CI PostgreSQL service on the runner, never the compose database.
const SOURCE_HOST = process.env.SMOKE_SOURCE_HOST ?? 'host.docker.internal';

const COMPOSE_FILES = ['-f', 'compose.yaml', '-f', 'deploy/compose.ci.yaml'];
const step = (name: string) => process.stdout.write(`\n== ${name}\n`);
const fail = (why: string): never => { throw new Error(`SMOKE FAILED: ${why}`); };
async function until<T>(what: string, limitMs: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + limitMs; let last = '';
  for (;;) {
    try { const value = await probe(); if (value !== undefined) return value; } catch (error) { last = error instanceof Error ? error.message : String(error); if (last.startsWith('SMOKE FAILED')) throw error; }
    if (Date.now() > deadline) fail(`${what}: gave up after ${limitMs / 1000} s${last ? ` (last error: ${last})` : ''}`);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

let cookie = '';
async function api<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: T; setCookie: string | null }> {
  const init: RequestInit = { method, headers: { ...(cookie ? { cookie } : {}), ...headers } };
  if (body instanceof Buffer) { init.body = body; } else if (body !== undefined) { init.body = JSON.stringify(body); (init.headers as Record<string, string>)['content-type'] = 'application/json'; }
  const response = await fetch(new URL(path, WEB), init);
  const text = await response.text();
  let json: unknown = null; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: response.status, json: json as T, setCookie: response.headers.get('set-cookie') };
}
const expectStatus = (label: string, got: number, want: number) => { if (got !== want) fail(`${label}: HTTP ${got}, expected ${want}`); };

async function waitForProfile(connectionId: string, label: string) {
  await until(`${label} profile to complete`, 300_000, async () => {
    const profile = (await api<{ profile: { state: string; failure_code: string | null } | null }>('GET', `/api/connections/${connectionId}/profile`)).json.profile;
    if (profile && ['FAILED', 'PARTIAL'].includes(profile.state)) fail(`${label} profile ended ${profile.state}: ${profile.failure_code}`);
    return profile?.state === 'COMPLETED' ? true : undefined;
  });
}

// 0. One view in the CI sample source, in its own schema so the sample the contract tests count is unchanged.
step('Add a view to the CI sample source');
const admin = new Client({ connectionString: adminUrl(decodeURIComponent(sample.pathname.slice(1))) });
await admin.connect();
try {
  await admin.query(`CREATE SCHEMA IF NOT EXISTS ci_smoke;
    CREATE OR REPLACE VIEW ci_smoke.department_encounters AS
      SELECT d.department_name, count(e.encounter_id) AS encounter_count FROM public.departments d LEFT JOIN public.encounters e ON e.department_id = d.department_id GROUP BY d.department_name;
    GRANT USAGE ON SCHEMA ci_smoke TO ${sample.username};
    GRANT SELECT ON ci_smoke.department_encounters TO ${sample.username};`);
} finally { await admin.end(); }

// 1. The first tenant and admin, as docs/deploy/ec2.md creates them.
step('Create the first tenant and admin');
const email = 'admin@smoke.example'; const password = randomBytes(18).toString('base64url');
const created = execFileSync('docker', ['compose', ...COMPOSE_FILES, 'run', '--rm', '--no-deps', '-T', 'db-migrate', 'pnpm', '-s', 'tenant:create', '--name', 'Smoke workspace', '--email', email, '--display-name', 'Smoke Admin', '--password-stdin'],
  { input: `${password}\n`, encoding: 'utf8' });
process.stdout.write(created);
if (!created.includes(`Sign-in link: https://${DOMAIN}/login?tenant=smoke-workspace`)) fail(`tenant:create did not print a sign-in link on https://${DOMAIN}`);
const tenantId = 'smoke-workspace';

// 2. Sign in through the web port.
step('Sign in through the web port');
const login = await api('POST', '/api/auth/login', { tenantId, email, password });
expectStatus('sign in', login.status, 200);
const sessionCookie = login.setCookie ?? fail('sign in set no session cookie');
if (!sessionCookie.includes('; Secure')) fail('the session cookie is not Secure (SESSION_COOKIE_SECURE)');
cookie = sessionCookie.split(';')[0]!;

// 3. The CI sample PostgreSQL source.
step('Connect and profile the CI sample PostgreSQL source');
const pg = await api<{ connectionId: string }>('POST', '/api/connections', { connectorType: 'postgres', displayName: 'Sample source',
  credential: { host: SOURCE_HOST, port: Number(sample.port || 5432), database: decodeURIComponent(sample.pathname.slice(1)), username: decodeURIComponent(sample.username), password: decodeURIComponent(sample.password), sslMode: 'disable' } });
expectStatus('create the PostgreSQL connection', pg.status, 201);
const pgId = pg.json.connectionId;
const tested = await api<{ ok?: boolean; readOnly?: boolean; error?: string }>('POST', `/api/connections/${pgId}/test`);
expectStatus(`test the PostgreSQL connection (${JSON.stringify(tested.json)})`, tested.status, 200);
expectStatus('activate the PostgreSQL connection', (await api('POST', `/api/connections/${pgId}/activate`, { scope: [] })).status, 200);
await waitForProfile(pgId, 'PostgreSQL');

// 4. Dictionary and the view's parsed lineage.
step('Dictionary lists the tables and the view; the view lineage was parsed');
const dictionary = await api<unknown>('GET', `/api/connections/${pgId}/dictionary`);
expectStatus('read the Dictionary', dictionary.status, 200);
const listed = JSON.stringify(dictionary.json);
for (const name of ['departments', 'providers', 'patients', 'encounters', 'orders', 'department_encounters']) if (!listed.includes(`"${name}"`) && !listed.includes(`.${name}"`)) fail(`the Dictionary does not list ${name}`);
type Graph = { datasets: Array<{ assetId: string; name: string; sourceId: string }>; tableEdges: Array<{ from: string; to: string; method: string }>; gaps: Array<{ assetId: string; reason: string }> };
const graph = (await api<Graph>('GET', '/api/lineage/graph')).json;
const view = graph.datasets.find((dataset) => dataset.sourceId === pgId && /department_encounters$/.test(dataset.name)) ?? fail('the view is not in the lineage graph');
const parserGaps = graph.gaps.filter((gap) => /SQL parser (was unavailable|timed out)/.test(gap.reason));
if (parserGaps.length) fail(`lineage has parser-unavailable gaps (SQLPARSE_URL): ${parserGaps.map((gap) => gap.reason).join('; ')}`);
const into = graph.tableEdges.filter((edge) => edge.to === view.assetId && edge.method === 'parsed').map((edge) => graph.datasets.find((dataset) => dataset.assetId === edge.from)?.name);
if (!into.some((name) => /departments$/.test(name ?? '')) || !into.some((name) => /encounters$/.test(name ?? ''))) fail(`the view's parsed lineage does not read departments and encounters (got ${JSON.stringify(into)})`);

// 5. A workbook.
step('Upload and profile a workbook');
const excel = await api<{ connectionId: string }>('POST', '/api/connections', { connectorType: 'excel', displayName: 'Operations workbook' });
expectStatus('create the workbook connection', excel.status, 201);
const excelId = excel.json.connectionId;
const uploaded = await api('POST', `/api/connections/${excelId}/workbooks`, readFileSync('testbed/excel/hospital-operations.xlsx'), { 'content-type': 'application/octet-stream' });
expectStatus(`upload the workbook (${JSON.stringify(uploaded.json)})`, uploaded.status, 201);
expectStatus('test the workbook connection', (await api('POST', `/api/connections/${excelId}/test`)).status, 200);
expectStatus('activate the workbook connection', (await api('POST', `/api/connections/${excelId}/activate`, { scope: [] })).status, 200);
await waitForProfile(excelId, 'workbook');

// 6. Invite links use the public address.
step('An invite link uses PUBLIC_APP_URL');
const invite = await api<{ inviteUrl: string }>('POST', '/api/tenant/invites', { email: 'member@smoke.example' });
expectStatus('create an invite', invite.status, 201);
if (!invite.json.inviteUrl.startsWith(`https://${DOMAIN}/invite?`)) fail(`the invite link is ${invite.json.inviteUrl}, not on https://${DOMAIN}`);

// 7. One question, model on replay.
step('Ask one question with the model on replay (zero spend)');
const misses = () => { try { return execFileSync('docker', ['compose', ...COMPOSE_FILES, 'exec', '-T', 'worker', 'cat', '/tmp/model-replay-misses.log'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
const before = misses().split('\n').filter(Boolean).length;
const asked = await api<{ runId: string }>('POST', '/api/runs', { question: 'How many encounters are there per department?', sourceIds: [pgId] });
if (![200, 201, 202].includes(asked.status)) fail(`ask a question: HTTP ${asked.status} ${JSON.stringify(asked.json)}`);
const state = await until('the question run to finish', 180_000, async () => {
  const run = (await api<{ state?: string; terminal?: { reason?: string } | null }>('GET', `/api/runs/${asked.json.runId}`)).json;
  return run.state && ['COMPLETED', 'FAILED', 'PARTIAL', 'POLICY_BLOCKED'].includes(run.state) ? `${run.state}${run.terminal?.reason ? ` (${run.terminal.reason})` : ''}` : undefined;
});
const planMisses = misses().split('\n').filter(Boolean).slice(before).filter((line) => / plan$/.test(line));
if (!planMisses.length) fail(`the question run ended ${state} without the gateway building a planning request (model settings missing from the worker?)`);
process.stdout.write(`run ${state}; the gateway built ${planMisses.length} planning request(s) and stopped at replay, with no live call\n`);

// 8. The nightly backup and one restore drill (decision 93; docs/deploy/ec2.md).
step('Back up as si_backup and restore the dump into a fresh database');
const compose = (args: string[], input?: Buffer) => execFileSync('docker', ['compose', ...COMPOSE_FILES, ...args], { ...(input ? { input } : {}), maxBuffer: 512 * 1024 * 1024 });
const dump = compose(['--profile', 'backup', 'run', '--rm', '--no-deps', '-T', 'db-backup']);
if (dump.subarray(0, 5).toString() !== 'PGDMP') fail('db-backup did not write a custom-format dump');
const psql = (database: string, sql: string) => compose(['exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1', '-tAc', sql]).toString().trim();
psql('postgres', 'DROP DATABASE IF EXISTS si_restore_check');
psql('postgres', 'CREATE DATABASE si_restore_check');
compose(['exec', '-T', 'postgres', 'pg_restore', '-U', 'postgres', '-d', 'si_restore_check', '--exit-on-error'], dump);
// The tenant's rows are in the dump, so si_backup read past row-level security.
const restored = psql('si_restore_check', `SELECT (SELECT count(*) FROM core.tenants WHERE tenant_id='${tenantId}')||','||(SELECT count(*) FROM registry.connections WHERE tenant_id='${tenantId}' AND status='active')`);
if (restored !== '1,2') fail(`the restored copy has tenants,active connections = ${restored}, expected 1,2`);
psql('postgres', 'DROP DATABASE si_restore_check');
process.stdout.write(`dump ${dump.length} bytes; restored the tenant and its 2 connections\n`);

process.stdout.write('\nSMOKE PASSED\n');

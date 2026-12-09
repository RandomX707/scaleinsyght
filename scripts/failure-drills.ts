// v1 readiness B8 (9 Dec 2026): failure drills on the compose stack, run in CI after the deployment smoke test.
//   1. the worker is killed in the middle of a profile, then started again;
//   2. PostgreSQL restarts in the middle of a profile;
//   3. the source becomes unreachable in the middle of a profile (a proxy in front of it is stopped);
//   4. the model service is unreachable when a question is asked (replay off, a .invalid host: nothing can be sent);
//   5. a stuck queue (K46, 10 Dec 2026): the oldest job in one tenant has been claimed three times by workers that
//      died; it must end FAILED as abandoned, and a profile in another tenant must still run.
// Each must end with a reason the web app explains in its own words (never its generic fallback) and leave no job,
// run or step unfinished. Checks read the database as si_app for one drill tenant at a time (SET LOCAL app.tenant_id);
// drill 5 writes its stuck job the same way.
// Every wait is bounded and says why it gave up. Run from the repository root with the stack up.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { config } from 'dotenv';

config({ path: '.env' });
const WEB = process.env.SMOKE_WEB_URL ?? 'http://127.0.0.1:4173';
const FILES = ['-f', 'compose.yaml', '-f', 'deploy/compose.ci.yaml'];
const MODEL_DRILL = [...FILES, '-f', 'deploy/compose.drill-model.yaml'];
const tenantId = 'drill-workspace';
const sample = new URL(process.env.DATABASE_URL_SAMPLE_SOURCE ?? fail('DATABASE_URL_SAMPLE_SOURCE is required; run pnpm db:setup:sample first'));
const appPassword = process.env.SI_APP_PASSWORD ?? fail('SI_APP_PASSWORD is required (the same value compose was started with)');

function fail(why: string): never { throw new Error(`DRILL FAILED: ${why}`); }
const step = (name: string) => process.stdout.write(`\n== ${name}\n`);
const compose = (args: string[], files = FILES, input?: string) => execFileSync('docker', ['compose', ...files, ...args], { encoding: 'utf8', ...(input === undefined ? {} : { input }) });
async function until<T>(what: string, limitMs: number, probe: () => Promise<T | undefined>, everyMs = 2_000): Promise<T> {
  const deadline = Date.now() + limitMs; let last = '';
  for (;;) {
    try { const value = await probe(); if (value !== undefined) return value; } catch (error) { last = error instanceof Error ? error.message : String(error); if (last.startsWith('DRILL FAILED')) throw error; }
    if (Date.now() > deadline) fail(`${what}: gave up after ${limitMs / 1000} s${last ? ` (last error: ${last})` : ''}`);
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}
let cookie = '';
async function api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> {
  const response = await fetch(new URL(path, WEB), { method, headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text(); let json: unknown = null; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: response.status, json: json as T };
}
/** One value from a drill tenant's rows, read (or written) as si_app with app.tenant_id set for the transaction. */
function value(sql: string, tenant = tenantId): string { return statement(`SELECT 'n=' || (${sql})`, tenant); }
/** Runs one statement whose single row is 'n=<value>' (a write uses WITH ... RETURNING) and returns the value. */
function statement(sql: string, tenant = tenantId): string {
  const out = compose(['exec', '-T', 'postgres', 'psql', `postgresql://si_app:${encodeURIComponent(appPassword)}@127.0.0.1:5432/scale_insyght`, '-At', '-v', 'ON_ERROR_STOP=1'], FILES,
    `BEGIN;\nSELECT set_config('app.tenant_id','${tenant}',true) \\g /dev/null\n${sql};\nCOMMIT;\n`);
  const line = out.split('\n').find((text) => text.startsWith('n=')) ?? fail(`no value in psql output: ${out}`);
  return line.slice(2);
}
const count = (sql: string, tenant = tenantId) => Number(value(sql, tenant));
const unfinishedJobs = (tenant = tenantId) => count("SELECT count(*) FROM profiler.jobs WHERE state IN ('QUEUED','RUNNING')", tenant);
const unfinishedRuns = () => count("SELECT count(*) FROM runs.runs WHERE state NOT IN ('COMPLETED','PARTIAL','FAILED','CANCELLED','EXPIRED','POLICY_BLOCKED')")
  + count("SELECT count(*) FROM runs.steps WHERE state IN ('PENDING','CLAIMED','RUNNING')");
/** The failure codes the web app explains in their own words (apps/web/src/profile-progress.ts failureCopy). */
const explained = new Set([...readFileSync('apps/web/src/profile-progress.ts', 'utf8').matchAll(/case '([a-z_]+)'/g)].map((match) => match[1]!));

type Profile = { job_id: string; state: string; failure_code: string | null };
const profileOf = async (connectionId: string) => (await api<{ profile: Profile | null }>('GET', `/api/connections/${connectionId}/profile`)).json.profile;
async function connect(name: string, host: string, port: number) {
  const created = await api<{ connectionId: string }>('POST', '/api/connections', { connectorType: 'postgres', displayName: name,
    credential: { host, port, database: decodeURIComponent(sample.pathname.slice(1)), username: decodeURIComponent(sample.username), password: decodeURIComponent(sample.password), sslMode: 'disable' } });
  if (created.status !== 201) fail(`create ${name}: HTTP ${created.status} ${JSON.stringify(created.json)}`);
  const id = created.json.connectionId;
  const tested = await api('POST', `/api/connections/${id}/test`); if (tested.status !== 200) fail(`test ${name}: HTTP ${tested.status} ${JSON.stringify(tested.json)}`);
  return id;
}
/** Start a profile and return once its job is running, so the drill can break it in the middle. */
async function startProfile(connectionId: string, first: boolean) {
  const before = (await profileOf(connectionId))?.job_id;
  const started = first ? await api('POST', `/api/connections/${connectionId}/activate`, { scope: [] }) : await api('POST', `/api/connections/${connectionId}/profile-jobs`);
  if (![200, 202].includes(started.status)) fail(`start the profile: HTTP ${started.status} ${JSON.stringify(started.json)}`);
  return until('the profile to start running', 120_000, async () => {
    const profile = await profileOf(connectionId);
    if (profile && profile.job_id !== before && ['COMPLETED', 'FAILED', 'PARTIAL'].includes(profile.state)) fail(`the profile ended ${profile.state} before the drill could interrupt it`);
    return profile && profile.job_id !== before && profile.state === 'RUNNING' ? profile.job_id : undefined;
  }, 250);
}
/** The profile ends, with a reason the page explains, and nothing is left unfinished. */
async function settles(connectionId: string, jobId: string, what: string, accept: (profile: Profile) => boolean) {
  const profile = await until(`${what}: the profile to end`, 420_000, async () => { const current = await profileOf(connectionId); return current && current.job_id === jobId && !['QUEUED', 'RUNNING'].includes(current.state) ? current : undefined; });
  if (profile.state !== 'COMPLETED' && profile.state !== 'PARTIAL' && !explained.has(profile.failure_code ?? '')) fail(`${what}: ended ${profile.state} with ${profile.failure_code}, which the page shows only as its generic message`);
  if (!accept(profile)) fail(`${what}: ended ${profile.state} with ${profile.failure_code}`);
  await until(`${what}: no profile job left queued or running`, 120_000, async () => unfinishedJobs() === 0 ? true : undefined);
  process.stdout.write(`${what}: ended ${profile.state}${profile.failure_code ? ` (${profile.failure_code})` : ''}; nothing left unfinished\n`);
}
const healthy = () => until('the api to answer through the web port', 180_000, async () => (await api('GET', '/api/health')).status === 200 ? true : undefined);

step('Create the drill tenant and sign in');
const email = 'admin@drill.example'; const password = randomBytes(18).toString('base64url');
compose(['run', '--rm', '--no-deps', '-T', 'db-migrate', 'pnpm', '-s', 'tenant:create', '--name', 'Drill workspace', '--email', email, '--display-name', 'Drill Admin', '--password-stdin'], FILES, `${password}\n`);
const signIn = async (as = { tenantId, email, password }) => { const login = await fetch(new URL('/api/auth/login', WEB), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(as) }); if (login.status !== 200) fail(`sign in to ${as.tenantId}: HTTP ${login.status}`); cookie = (login.headers.get('set-cookie') ?? fail('no session cookie')).split(';')[0]!; };
await signIn();
const direct = await connect('Drill source', process.env.SMOKE_SOURCE_HOST ?? 'host.docker.internal', Number(sample.port || 5432));

step('1. The worker is killed in the middle of a profile');
const killedJob = await startProfile(direct, true);
compose(['kill', 'worker']);
compose(['start', 'worker']);
await settles(direct, killedJob, 'worker killed', (profile) => profile.state === 'COMPLETED' || profile.failure_code === 'discovery_abandoned');

step('2. PostgreSQL restarts in the middle of a profile');
const restartJob = await startProfile(direct, false);
compose(['restart', 'postgres']);
// `restart` returns before PostgreSQL accepts connections again, and /api/health does not touch the database, so wait
// for PostgreSQL's own healthcheck. Then the first sign-in must succeed: the api's pool recovers with no retry by us.
compose(['up', '-d', '--wait', 'postgres']);
await healthy(); await signIn();
await settles(direct, restartJob, 'PostgreSQL restarted', () => true);

step('3. The source becomes unreachable in the middle of a profile');
compose(['--profile', 'drills', 'up', '-d', '--wait', 'sample-proxy']);
const proxied = await connect('Drill source behind a proxy', 'sample-proxy', 5432);
const proxiedJob = await startProfile(proxied, true);
// kill, not stop: node runs as PID 1 and ignores SIGTERM, so `stop` took Docker's 10 s grace, and the small CI source
// finished profiling before the proxy went away (CI). kill drops the proxy and every connection through it at once.
compose(['--profile', 'drills', 'kill', 'sample-proxy']);
await settles(proxied, proxiedJob, 'source unreachable', (profile) => profile.state !== 'COMPLETED');
const retest = await api<{ error?: string }>('POST', `/api/connections/${proxied}/test`);
if (retest.status >= 500) fail(`testing the unreachable source answered ${retest.status}: ${JSON.stringify(retest.json)}`);
process.stdout.write(`testing it now: HTTP ${retest.status} ${JSON.stringify(retest.json)}\n`);

step('4. The model service is unreachable when a question is asked');
compose(['up', '-d', '--wait', 'api', 'worker'], MODEL_DRILL);
await healthy(); await signIn();
const conversation = await api<{ conversationId: string }>('POST', '/api/conversations', {});
const asked = await api<{ runId: string }>('POST', '/api/runs', { question: 'How many patients are there?', sourceIds: [direct], conversationId: conversation.json.conversationId });
if (![201, 202].includes(asked.status)) fail(`ask a question: HTTP ${asked.status} ${JSON.stringify(asked.json)}`);
const run = await until('the question to end', 300_000, async () => { const current = (await api<{ state: string; terminal?: { reason?: string } }>('GET', `/api/runs/${asked.json.runId}`)).json; return ['COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED', 'EXPIRED', 'POLICY_BLOCKED'].includes(current.state) ? current : undefined; });
if (run.state !== 'FAILED' || !/^model_provider_(unreachable|timeout)$/.test(run.terminal?.reason ?? '')) fail(`the question ended ${run.state} with ${run.terminal?.reason}, not as the model service being unreachable`);
await until('no run or step left unfinished', 120_000, async () => unfinishedRuns() === 0 ? true : undefined);
process.stdout.write(`model unreachable: the question ended FAILED (${run.terminal?.reason}); nothing left unfinished\n`);
compose(['up', '-d', '--wait', 'api', 'worker']);
await healthy();
step('5. A stuck queue: the oldest job was claimed three times by workers that died (K46)');
// The worker claims the oldest due job across every tenant. Before K46's fix, failing a job claimed three times was
// refused by row-level security, so every claim threw on that same job and no tenant's profile ever ran again.
const stuck = statement(`WITH stuck AS (INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state,phase,claim_token,lease_expires_at,created_at,updated_at)
  VALUES('${tenantId}','${direct}','discovery','RUNNING','profiling',3,clock_timestamp()-interval '1 minute',clock_timestamp()-interval '1 hour',clock_timestamp()-interval '1 hour') RETURNING job_id)
  SELECT 'n=' || job_id FROM stuck`);
const second = { tenantId: 'drill-second', email: 'admin@drill-second.example', password: randomBytes(18).toString('base64url') };
compose(['run', '--rm', '--no-deps', '-T', 'db-migrate', 'pnpm', '-s', 'tenant:create', '--name', 'Drill second', '--email', second.email, '--display-name', 'Second Admin', '--password-stdin'], FILES, `${second.password}\n`);
await signIn(second);
const other = await connect('Second tenant source', process.env.SMOKE_SOURCE_HOST ?? 'host.docker.internal', Number(sample.port || 5432));
const activated = await api('POST', `/api/connections/${other}/activate`, { scope: [] });
if (![200, 202].includes(activated.status)) fail(`activate the second tenant's source: HTTP ${activated.status} ${JSON.stringify(activated.json)}`);
const otherProfile = await until('the second tenant\'s profile to complete behind the stuck job', 240_000, async () => {
  const profile = await profileOf(other); return profile && profile.state === 'COMPLETED' ? profile : undefined; });
await until('no profile job left queued or running in the second tenant', 120_000, async () => unfinishedJobs(second.tenantId) === 0 ? true : undefined);
const abandoned = value(`(SELECT state || ' ' || coalesce(failure_code,'') FROM profiler.jobs WHERE job_id='${stuck}')`);
if (abandoned !== 'FAILED discovery_abandoned') fail(`the stuck job ended as "${abandoned}", not FAILED discovery_abandoned`);
if (!explained.has('discovery_abandoned')) fail('discovery_abandoned is shown only as the generic message');
await until('no profile job left queued or running in the drill tenant', 120_000, async () => unfinishedJobs() === 0 ? true : undefined);
process.stdout.write(`stuck queue: the stuck job ended FAILED (discovery_abandoned); the second tenant's profile ${otherProfile.job_id} completed\n`);
step('All five drills ended with a clear reason and nothing left unfinished');

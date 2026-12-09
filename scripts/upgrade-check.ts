// v1 readiness B7 (9 Dec 2026): what an update or a rollback must keep. Used by scripts/upgrade-test.sh in CI.
//   seed    on the previous release: create the first tenant and admin as docs/deploy/ec2.md does, sign in, connect the
//           CI sample PostgreSQL source and profile it; write what a person would see to the state file.
//   verify  after an update or a rollback: the session from before still works, signing in with the same password
//           works, and the connection, its completed profile and its Dictionary are as they were.
// It drives the stack through the web port, as a person would. Every wait is bounded and says why it gave up.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { config } from 'dotenv';

config({ path: '.env' }); // DATABASE_URL_SAMPLE_SOURCE, written by pnpm db:setup:sample

const mode = process.argv[2];
if (mode !== 'seed' && mode !== 'verify') throw new Error('usage: upgrade-check.ts seed|verify (state file in UPGRADE_STATE)');
const WEB = process.env.SMOKE_WEB_URL ?? 'http://127.0.0.1:4173';
const STATE = process.env.UPGRADE_STATE ?? fail('UPGRADE_STATE is required: the file seed writes and verify reads');
const label = process.env.UPGRADE_LABEL ?? mode;
const SOURCE_HOST = process.env.SMOKE_SOURCE_HOST ?? 'host.docker.internal';

function fail(why: string): never { throw new Error(`UPGRADE CHECK FAILED (${process.env.UPGRADE_LABEL ?? process.argv[2]}): ${why}`); }
const step = (name: string) => process.stdout.write(`\n== ${label}: ${name}\n`);
async function until<T>(what: string, limitMs: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + limitMs; let last = '';
  for (;;) {
    try { const value = await probe(); if (value !== undefined) return value; } catch (error) { last = error instanceof Error ? error.message : String(error); if (last.startsWith('UPGRADE CHECK FAILED')) throw error; }
    if (Date.now() > deadline) fail(`${what}: gave up after ${limitMs / 1000} s${last ? ` (last error: ${last})` : ''}`);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}
async function api<T>(method: string, path: string, cookie: string, body?: unknown): Promise<{ status: number; json: T; setCookie: string | null }> {
  const response = await fetch(new URL(path, WEB), { method, headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text(); let json: unknown = null; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: response.status, json: json as T, setCookie: response.headers.get('set-cookie') };
}
const expectStatus = (what: string, got: number, want: number) => { if (got !== want) fail(`${what}: HTTP ${got}, expected ${want}`); };

type Seen = { connections: Array<{ connectionId: string; status: string; displayName: string }>; profile: { state: string; profiled_count: number; job_id?: string }; tables: string[] };
type State = { tenantId: string; email: string; password: string; cookie: string; connectionId: string; seen: Seen };

async function signIn(tenantId: string, email: string, password: string) {
  const login = await api('POST', '/api/auth/login', '', { tenantId, email, password });
  expectStatus('sign in', login.status, 200);
  return (login.setCookie ?? fail('sign in set no session cookie')).split(';')[0]!;
}
async function look(cookie: string, connectionId: string): Promise<Seen> {
  const listed = await api<{ connections: Array<{ connectionId: string; status: string; displayName: string }> }>('GET', '/api/connections', cookie);
  expectStatus('list connections', listed.status, 200);
  const profile = await api<{ profile: Seen['profile'] | null }>('GET', `/api/connections/${connectionId}/profile`, cookie);
  expectStatus('read the profile', profile.status, 200);
  const dictionary = await api<{ tables: Array<{ name?: string; qualifiedName?: string; qualified_name?: string }> }>('GET', `/api/connections/${connectionId}/dictionary`, cookie);
  expectStatus('read the Dictionary', dictionary.status, 200);
  return {
    connections: listed.json.connections.map(({ connectionId: id, status, displayName }) => ({ connectionId: id, status, displayName })).sort((a, b) => a.connectionId.localeCompare(b.connectionId)),
    profile: { state: profile.json.profile?.state ?? 'none', profiled_count: Number(profile.json.profile?.profiled_count ?? -1) },
    tables: dictionary.json.tables.map((table) => table.qualifiedName ?? table.qualified_name ?? table.name ?? JSON.stringify(table)).sort(),
  };
}

if (mode === 'seed') {
  step('create the first tenant and admin (docs/deploy/ec2.md section 8)');
  const email = 'admin@upgrade.example'; const password = randomBytes(18).toString('base64url'); const tenantId = 'upgrade-workspace';
  const created = execFileSync('docker', ['compose', '-f', 'compose.yaml', '-f', 'deploy/compose.ci.yaml', 'run', '--rm', '--no-deps', '-T', 'db-migrate', 'pnpm', '-s', 'tenant:create', '--name', 'Upgrade workspace', '--email', email, '--display-name', 'Upgrade Admin', '--password-stdin'],
    { input: `${password}\n`, encoding: 'utf8', cwd: process.env.UPGRADE_COMPOSE_DIR ?? process.cwd() });
  if (!created.includes(`login?tenant=${tenantId}`)) fail(`tenant:create printed no sign-in link for ${tenantId}:\n${created}`);
  const cookie = await signIn(tenantId, email, password);
  step('connect and profile the CI sample PostgreSQL source');
  const sample = new URL(process.env.DATABASE_URL_SAMPLE_SOURCE ?? fail('DATABASE_URL_SAMPLE_SOURCE is required'));
  const pg = await api<{ connectionId: string }>('POST', '/api/connections', cookie, { connectorType: 'postgres', displayName: 'Sample source',
    credential: { host: SOURCE_HOST, port: Number(sample.port || 5432), database: decodeURIComponent(sample.pathname.slice(1)), username: decodeURIComponent(sample.username), password: decodeURIComponent(sample.password), sslMode: 'disable' } });
  expectStatus('create the PostgreSQL connection', pg.status, 201);
  const connectionId = pg.json.connectionId;
  expectStatus('test the PostgreSQL connection', (await api('POST', `/api/connections/${connectionId}/test`, cookie)).status, 200);
  expectStatus('activate the PostgreSQL connection', (await api('POST', `/api/connections/${connectionId}/activate`, cookie, { scope: [] })).status, 200);
  await until('the profile to complete', 300_000, async () => {
    const profile = (await api<{ profile: { state: string; failure_code: string | null } | null }>('GET', `/api/connections/${connectionId}/profile`, cookie)).json.profile;
    if (profile && ['FAILED', 'PARTIAL'].includes(profile.state)) fail(`the profile ended ${profile.state}: ${profile.failure_code}`);
    return profile?.state === 'COMPLETED' ? true : undefined;
  });
  const seen = await look(cookie, connectionId);
  if (seen.profile.profiled_count < 1 || seen.tables.length < 1) fail(`the profile saw nothing: ${JSON.stringify(seen)}`);
  writeFileSync(STATE, JSON.stringify({ tenantId, email, password, cookie, connectionId, seen } satisfies State));
  process.stdout.write(`seeded: ${seen.tables.length} tables in the Dictionary, ${seen.profile.profiled_count} profiled\n`);
} else {
  const state = JSON.parse(readFileSync(STATE, 'utf8')) as State;
  step('the session from before still works');
  await until('the api to answer through the web port', 120_000, async () => (await api('GET', '/api/health', '')).status === 200 ? true : undefined);
  expectStatus('the earlier session', (await api('GET', '/api/auth/me', state.cookie)).status, 200);
  step('signing in with the same password works');
  const cookie = await signIn(state.tenantId, state.email, state.password);
  step('the connection, its profile and its Dictionary are as they were');
  const seen = await look(cookie, state.connectionId);
  const before = JSON.stringify(state.seen); const after = JSON.stringify(seen);
  if (before !== after) fail(`what a person sees changed:\n  before ${before}\n  after  ${after}`);
  process.stdout.write(`unchanged: ${seen.tables.length} tables, ${seen.profile.profiled_count} profiled, ${seen.connections.length} connection(s)\n`);
}

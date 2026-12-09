import { test, expect, request, type APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { createTenant } from '../../scripts/tenant-create.js';

// v1 readiness B9 (9 Dec 2026). Ten people in one workspace ask a question at the same time, three rounds, while a
// 500-table profile of the scale testbed runs. The model is on replay (zero spend). Every question must end answered
// within its limit and the profile must complete; the time from asking to the answer, and the profile's time, are
// written to test-results/load-ten-people.json with their p50 and p95.
config({ path: '.env' });
const migrateUrl = () => { const value = process.env.DATABASE_URL_MIGRATE; if (!value) throw new Error('DATABASE_URL_MIGRATE is required for the load test.'); const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString(); };
const testbed = new URL(process.env.DATABASE_URL_TESTBED ?? ''); if (!testbed.hostname) throw new Error('The PostgreSQL testbed is required; run pnpm testbed:up.');
const scale = new URL(process.env.DATABASE_URL_SCALE ?? ''); if (!scale.hostname) throw new Error('The scale testbed is required; run pnpm testbed:scale.');
const PEOPLE = 10; const ROUNDS = 3; const ANSWER_LIMIT_MS = 120_000; const PROFILE_LIMIT_MS = 1_500_000;
const SCHEMAS = ['accounting', 'billing', 'claims', 'finance', 'sales']; // 5 x 100 tables
const QUESTION = 'How many patients are in the PostgreSQL testbed?';
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)]!;
const credential = (url: URL) => ({ host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1), username: decodeURIComponent(url.username), password: decodeURIComponent(url.password), sslMode: 'disable' });

test('load_ten_people_ask_at_once_while_a_500_table_profile_runs', async ({ baseURL }) => {
  const pool = new Pool({ connectionString: migrateUrl() });
  const tenantId = `load-${randomUUID().slice(0, 8)}`; const password = 'load-test-password-2026';
  const people: APIRequestContext[] = [];
  try {
    await createTenant(pool, { tenantId, name: 'Load workspace', displayName: 'Person 1', email: `person1@${tenantId}.test.invalid`, password });
    const signIn = async (email: string) => { const context = await request.newContext({ baseURL }); const login = await context.post('/api/auth/login', { data: { tenantId, email, password } }); expect(login.status(), email).toBe(200); return context; };
    const admin = await signIn(`person1@${tenantId}.test.invalid`); people.push(admin);
    for (let index = 2; index <= PEOPLE; index++) {
      const email = `person${index}@${tenantId}.test.invalid`;
      const invite = await admin.post('/api/tenant/invites', { data: { email } }); expect(invite.status()).toBe(201);
      const token = new URL((await invite.json() as { inviteUrl: string }).inviteUrl).searchParams.get('token');
      const accepted = await (await request.newContext({ baseURL })).post('/api/auth/invites/accept', { data: { tenantId, token, displayName: `Person ${index}`, password } });
      expect(accepted.status(), await accepted.text()).toBeLessThan(300);
      people.push(await signIn(email));
    }
    // The source the questions are about, profiled first.
    const source = (await (await admin.post('/api/connections', { data: { connectorType: 'postgres', displayName: 'PostgreSQL testbed', credential: credential(testbed) } })).json() as { connectionId: string }).connectionId;
    expect((await admin.post(`/api/connections/${source}/test`)).ok()).toBeTruthy();
    expect((await admin.post(`/api/connections/${source}/activate`, { data: { scope: [] } })).ok()).toBeTruthy();
    await expect.poll(async () => ((await (await admin.get(`/api/connections/${source}/profile`)).json()) as { profile: { state: string } | null }).profile?.state, { timeout: 600_000, intervals: [2_000] }).toBe('COMPLETED');
    // Decision 30 grants analytic access only to the person who activated a connector, and v1 has no screen or route to
    // share it (recorded as a known issue on 9 Dec 2026). The other nine are granted read access to this one source
    // here, as an administrator would in the database, so that ten people can ask.
    await withTenant(pool, tenantId, async (client) => {
      const others = await client.query<{ user_id: string }>("SELECT user_id FROM core.users WHERE tenant_id=$1 AND email<>$2", [tenantId, `person1@${tenantId}.test.invalid`]);
      expect(others.rowCount).toBe(PEOPLE - 1);
      for (const { user_id } of others.rows) await client.query("INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,resource_id,allowed) VALUES($1,$2,'analytic.read',$3,true)", [tenantId, user_id, source]);
    });
    // The 500-table profile, started and running before the questions.
    const big = (await (await admin.post('/api/connections', { data: { connectorType: 'postgres', displayName: 'Scale testbed', credential: credential(scale) } })).json() as { connectionId: string }).connectionId;
    expect((await admin.post(`/api/connections/${big}/test`)).ok()).toBeTruthy();
    // The add flow's scope step lists the catalog; on 5,000 tables it is slow, so its time is measured and recorded.
    const catalogStart = Date.now();
    const objects = ((await (await admin.get(`/api/connections/${big}/catalog`, { timeout: 180_000 })).json()) as { objects: Array<{ qualifiedName: string; type: string }> }).objects;
    const catalogMs = Date.now() - catalogStart;
    const scope = objects.map((object) => ({ qualifiedName: object.qualifiedName, objectType: object.type, scopeMode: SCHEMAS.includes(object.qualifiedName.split('.')[0]!) ? 'profile' : 'exclude' }));
    expect(scope.filter((item) => item.scopeMode === 'profile')).toHaveLength(500);
    const profileStart = Date.now();
    expect((await admin.post(`/api/connections/${big}/activate`, { data: { scope } })).ok()).toBeTruthy();
    const bigState = async () => ((await (await admin.get(`/api/connections/${big}/profile`)).json()) as { profile: { state: string; profiled_count?: number } | null }).profile;
    await expect.poll(async () => (await bigState())?.state, { timeout: 120_000, intervals: [500] }).toBe('RUNNING');

    const answers: number[] = []; const firstProgress: number[] = []; let duringProfile = 0;
    for (let round = 1; round <= ROUNDS; round++) {
      await Promise.all(people.map(async (person) => {
        const conversation = (await (await person.post('/api/conversations', { data: {} })).json() as { conversationId: string }).conversationId;
        const start = Date.now();
        const asked = await person.post('/api/runs', { data: { question: QUESTION, sourceIds: [source], conversationId: conversation } });
        expect(asked.status(), await asked.text()).toBe(201);
        const runId = (await asked.json() as { runId: string }).runId;
        let progressed = false;
        for (;;) {
          const run = await (await person.get(`/api/runs/${runId}`)).json() as { state: string; terminal?: { reason?: string } };
          if (!progressed && run.state !== 'CREATED') { progressed = true; firstProgress.push(Date.now() - start); }
          if (['COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED', 'EXPIRED', 'POLICY_BLOCKED'].includes(run.state)) {
            expect(run.state, `run ${runId} ended ${run.state} (${run.terminal?.reason})`).toBe('COMPLETED');
            break;
          }
          if (Date.now() - start > ANSWER_LIMIT_MS) throw new Error(`run ${runId} timed out: still ${run.state} after ${ANSWER_LIMIT_MS / 1000} s`);
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        answers.push(Date.now() - start);
      }));
      if ((await bigState())?.state === 'RUNNING') duringProfile += PEOPLE;
    }
    await expect.poll(async () => (await bigState())?.state, { timeout: PROFILE_LIMIT_MS, intervals: [5_000] }).toBe('COMPLETED');
    const profileMs = Date.now() - profileStart; const profiled = (await bigState())?.profiled_count;
    const result = { at: new Date().toISOString(), people: PEOPLE, rounds: ROUNDS, answers: answers.length, answersWhileProfileRunning: duringProfile,
      answerMs: { p50: percentile(answers, 0.5), p95: percentile(answers, 0.95), max: Math.max(...answers) },
      firstProgressMs: { p50: percentile(firstProgress, 0.5), p95: percentile(firstProgress, 0.95), max: Math.max(...firstProgress) },
      profile: { tables: 500, profiled, ms: profileMs }, catalog: { objects: objects.length, ms: catalogMs } };
    mkdirSync('test-results', { recursive: true }); writeFileSync('test-results/load-ten-people.json', JSON.stringify(result, null, 2));
    process.stdout.write(`LOAD RESULT ${JSON.stringify(result)}\n`);
    expect(answers).toHaveLength(PEOPLE * ROUNDS);
    expect(duringProfile, 'questions answered while the profile was running').toBeGreaterThanOrEqual(PEOPLE);
  } finally { for (const person of people) await person.dispose(); await pool.end(); }
});

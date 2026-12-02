import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { createTenant } from '../../scripts/tenant-create.js';

// Opening a connector's Profile page shows the last profile's results; it never starts one (reported on 4284, 2 Dec
// 2026). Only "Run profile now" starts a profile. Real API and database: the job table is counted before and after.
const platformUrl = new URL(process.env.DATABASE_URL_MIGRATE ?? ''); platformUrl.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`;
const appUrl = new URL(process.env.DATABASE_URL ?? ''); appUrl.pathname = platformUrl.pathname;
const pool = new Pool({ connectionString: platformUrl.toString() }); const appPool = new Pool({ connectionString: appUrl.toString() });
test.afterAll(async () => { await pool.end(); await appPool.end(); });

const STARTS = /\/api\/connections\/[^/]+\/(profile-jobs|discover|activate)$/;

async function setUp(page: Page, jobs: Array<{ type: string; state: string; failure?: string; hoursAgo: number; phase?: string }>) {
  const tenantId = `profile-open-${randomUUID()}`; const email = `${tenantId}@example.test`; const password = 'profile-open-password';
  await createTenant(pool, { tenantId, name: 'Profile open', displayName: 'Reviewer', email, password });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/login?tenant=${tenantId}`); await page.getByLabel('Email').fill(email); await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Reviewer/ })).toBeVisible();
  // A connection that is never reached: nothing in this test reads a source.
  const draft = await page.request.post('/api/connections', { data: { connectorType: 'postgres', displayName: 'Keystone copy', credential: { host: '127.0.0.1', port: 1, database: 'none', username: 'none', password: 'none', sslMode: 'disable' } } });
  expect(draft.status()).toBe(201);
  const connectionId = (await draft.json() as { connectionId: string }).connectionId;
  const userId = await withTenant(pool, tenantId, async (db) => (await db.query<{ user_id: string }>('SELECT user_id FROM core.users WHERE tenant_id=$1', [tenantId])).rows[0]!.user_id);
  await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres', connectionId });
  for (const job of jobs) await withTenant(pool, tenantId, (db) => db.query(
    `INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state,phase,failure_code,listed_count,planned_count,profiled_count,created_at,updated_at)
     VALUES($1,$2,$3,$4,$5,$6,12,12,12,now()-make_interval(hours=>$7),now()-make_interval(hours=>$7)+interval '20 minutes')`,
    [tenantId, connectionId, job.type, job.state, job.phase ?? 'done', job.failure ?? null, job.hoursAgo]));
  const count = async () => withTenant(pool, tenantId, async (db) => Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM profiler.jobs WHERE tenant_id=$1', [tenantId])).rows[0]!.n));
  const starts: string[] = [];
  page.on('request', (request) => { if (request.method() === 'POST' && STARTS.test(new URL(request.url()).pathname)) starts.push(request.url()); });
  return { connectionId, count, starts };
}

for (const last of ['completed', 'failed nightly', 'suspended warehouse'] as const) test(`opening_profile_creates_zero_jobs_when_the_last_profile_${last.replace(/ /g, '_')}`, async ({ page }) => {
  const jobs = [{ type: 'discovery', state: 'COMPLETED', hoursAgo: 30 }];
  if (last === 'failed nightly') jobs.push({ type: 'nightly', state: 'FAILED', failure: 'source_unreachable', hoursAgo: 6, phase: 'listing' } as never);
  if (last === 'suspended warehouse') jobs.push({ type: 'nightly', state: 'CANCELLED', failure: 'source_warehouse_suspended', hoursAgo: 6, phase: 'listing' } as never);
  const { connectionId, count, starts } = await setUp(page, jobs);
  const before = await count();
  await page.goto('/connectors');
  const card = page.locator('.connector-card').filter({ hasText: 'Keystone copy' });
  // A double click as well: the second click must not land on anything that starts a profile.
  await card.getByRole('button', { name: 'Profile', exact: true }).dblclick();
  await expect(page).toHaveURL(new RegExp(`/profile/${connectionId}$`));
  await expect(page.getByRole('heading', { name: 'Profile', level: 1 })).toBeVisible();
  await expect(page.locator('.profile-stats')).toContainText('Objects listed');
  await page.waitForLoadState('networkidle');
  expect(starts).toEqual([]);
  expect(await count()).toBe(before);
  const status = page.locator('.profile-last');
  await expect(status).toBeVisible();
  if (last === 'completed') await expect(status).toHaveText(/^Last profile: completed \d{1,2} \w{3}, \d{2}:\d{2}$/);
  else await expect(status).toContainText(/Last completed profile: \d{1,2} \w{3}, \d{2}:\d{2}/);
  // No live progress for a job that is not running: no step list, no "profiling" ring.
  await expect(page.getByRole('list', { name: 'Profiling steps' })).toHaveCount(0);
  await expect(page.getByRole('img', { name: /^Profiling, / })).toHaveCount(0);
  // The results of the last profile are shown.
  await expect(page.locator('.profile-stats')).toContainText('Objects listed');
  // Nothing on the page starts a profile except a button named "Run profile now".
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await page.reload(); await expect(status).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(starts).toEqual([]);
  expect(await count()).toBe(before);
  if (last !== 'completed') await page.screenshot({ path: `docs/acceptance/profile-open/last-${last.replace(/ /g, '-')}.png`, animations: 'disabled' });
  else await page.screenshot({ path: 'docs/acceptance/profile-open/last-completed.png', animations: 'disabled' });
});

test('run_profile_now_is_the_one_thing_that_starts_a_profile_and_shows_live_progress', async ({ page }) => {
  const { connectionId, count, starts } = await setUp(page, [{ type: 'discovery', state: 'COMPLETED', hoursAgo: 30 }]);
  // The worker would try to reach the unreachable source; this test only proves the request and the live view.
  await page.route(`**/api/connections/${connectionId}/profile-jobs`, (route) => route.fulfill({ status: 202, json: { jobId: randomUUID(), jobState: 'QUEUED' } }));
  let running = false;
  await page.route(`**/api/connections/${connectionId}/profile`, async (route) => {
    const response = await route.fetch(); const body = await response.json() as { profile: Record<string, unknown> };
    await route.fulfill({ response, json: running ? { ...body, profile: { ...body.profile, state: 'RUNNING', phase: 'profiling', planned_count: 12, profiled_count: 3, created_at: new Date().toISOString() } } : body });
  });
  const before = await count();
  await page.goto(`/profile/${connectionId}`);
  await expect(page.locator('.profile-last')).toHaveText(/^Last profile: completed /);
  running = true;
  await page.getByRole('button', { name: 'Run profile now' }).click();
  expect(starts).toHaveLength(1);
  await expect(page.locator('.profile-last')).toHaveText(/^Profiling now, started \d{1,2} \w{3}, \d{2}:\d{2}$/);
  await expect(page.getByRole('list', { name: 'Profiling steps' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Profiling, 30% done' })).toBeVisible();
  expect(await count()).toBe(before); // the start request was stubbed; no job was written by anything else
});

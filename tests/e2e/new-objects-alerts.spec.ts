import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { createTenant } from '../../scripts/tenant-create.js';

// Decision 88 (5 Dec 2026, amended 7 Dec 2026): new schemas and objects a profile found are alerted in the same words on
// the connector card, the Profile page and the Approval matrix until someone answers. Inside scope they were profiled
// (Keep, List only from now on, Exclude from now on); outside scope they were recorded by name and type only (Add to
// scope and profile, List only, Ignore). Real API and database; the alerts are written as a profile writes them.
const platformUrl = new URL(process.env.DATABASE_URL_MIGRATE ?? ''); platformUrl.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`;
const appUrl = new URL(process.env.DATABASE_URL ?? ''); appUrl.pathname = platformUrl.pathname;
const pool = new Pool({ connectionString: platformUrl.toString() }); const appPool = new Pool({ connectionString: appUrl.toString() });
test.afterAll(async () => { await pool.end(); await appPool.end(); });

const FOUND = new Date('2026-12-05T14:30:00Z');
const PROFILED = 'New schema found in Keystone copy: harbor_semantic, 273 views, profiled on 5 Dec.';
const OUTSIDE = 'New objects found in Keystone copy: 2 tables in keystone, not in scope: add them?';
const views = Array.from({ length: 273 }, (_, index) => ({ name: `harbor_semantic.view_${String(index).padStart(3, '0')}`, type: 'view' }));
const tables = [{ name: 'keystone.invoices', type: 'table' }, { name: 'keystone.payments', type: 'table' }];

async function setUp(page: Page) {
  const tenantId = `new-objects-${randomUUID()}`; const email = `${tenantId}@example.test`; const password = 'new-objects-password';
  await createTenant(pool, { tenantId, name: 'New objects', displayName: 'Reviewer', email, password });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/login?tenant=${tenantId}`); await page.getByLabel('Email').fill(email); await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Reviewer/ })).toBeVisible();
  const userId = await withTenant(pool, tenantId, async (db) => (await db.query<{ user_id: string }>('SELECT user_id FROM core.users WHERE tenant_id=$1', [tenantId])).rows[0]!.user_id);
  const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
  const ids = await withTenant(pool, tenantId, async (db) => {
    await db.query("UPDATE registry.connections SET display_name='Keystone copy' WHERE tenant_id=$1 AND connection_id=$2", [tenantId, connectionId]);
    // Activation chose keystone.accounts, so other new keystone tables are outside scope; the new schema came in under
    // an earlier "all schemas" profile (the two alerts are independent).
    await db.query("INSERT INTO registry.connection_scopes(tenant_id,connection_id,qualified_name,object_type,scope_mode) VALUES($1,$2,'keystone.accounts','table','profile')", [tenantId, connectionId]);
    const job = (await db.query<{ job_id: string }>(
      `INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state,phase,listed_count,planned_count,profiled_count,created_at,updated_at)
       VALUES($1,$2,'profile','COMPLETED','done',276,274,274,$3,$3::timestamptz+interval '20 minutes') RETURNING job_id`, [tenantId, connectionId, FOUND])).rows[0]!.job_id;
    await db.query("INSERT INTO registry.connection_baselines(tenant_id,connection_id,known_objects) VALUES($1,$2,ARRAY['keystone.accounts'])", [tenantId, connectionId]);
    const add = async (subject: string, detail: Record<string, unknown>) => (await db.query<{ finding_id: string }>(
      `INSERT INTO profiler.findings(tenant_id,connection_id,job_id,kind,subject,detail,found_at) VALUES($1,$2,$3,'new_objects',$4,$5::jsonb,$6) RETURNING finding_id`,
      [tenantId, connectionId, job, subject, JSON.stringify(detail), FOUND])).rows[0]!.finding_id;
    return {
      profiled: await add('harbor_semantic', { schema: 'harbor_semantic', status: 'profiled', newSchema: true, objects: 273, tables: 0, views: 273, names: views }),
      outside: await add('keystone', { schema: 'keystone', status: 'outside', newSchema: false, objects: 2, tables: 2, views: 0, names: tables }),
    };
  });
  const answers: Array<{ findingId: string; choice: string }> = [];
  page.on('request', (request) => { const match = /\/api\/findings\/([^/]+)\/new-objects$/.exec(new URL(request.url()).pathname);
    if (request.method() === 'POST' && match) answers.push({ findingId: match[1]!, choice: (request.postDataJSON() as { choice: string }).choice }); });
  const scope = () => withTenant(pool, tenantId, async (db) => (await db.query<{ scope_mode: string; n: string }>(
    'SELECT scope_mode,count(*)::text AS n FROM registry.connection_scopes WHERE tenant_id=$1 AND connection_id=$2 GROUP BY 1 ORDER BY 1', [tenantId, connectionId])).rows.map((row) => `${row.scope_mode}:${row.n}`));
  return { tenantId, connectionId, ids, answers, scope };
}

test('new_objects_alerts_show_compactly_on_the_connector_card_and_review_opens_the_profile_banner', async ({ page }) => {
  const { connectionId, ids, answers, scope } = await setUp(page);
  await page.goto('/connectors');
  // One line on the card (7 Dec 2026): the count and Review; the full alerts and their actions are on the Profile page.
  const summary = page.locator('.new-objects-summary');
  await expect(summary).toHaveText('2 new-object alerts · Review');
  await expect(page.getByRole('region', { name: 'New objects found' })).toHaveCount(0);
  await page.screenshot({ path: 'docs/acceptance/new-objects/connector-card.png', animations: 'disabled' });
  await summary.getByRole('link', { name: 'Review' }).click();
  await expect(page).toHaveURL(new RegExp(`/profile/${connectionId}$`));
  const banner = page.getByRole('region', { name: 'New objects found' });
  await expect(banner).toContainText(PROFILED);
  await expect(banner).toContainText(`${OUTSIDE} Recorded by name and type only until you choose.`);
  const profiled = banner.locator('.held-banner__item').filter({ hasText: PROFILED });
  for (const name of ['Keep', 'List only from now on', 'Exclude from now on']) await expect(profiled.getByRole('button', { name, exact: true })).toBeVisible();
  await profiled.getByRole('button', { name: 'Keep', exact: true }).click();
  await expect(banner).not.toContainText(PROFILED);
  await expect(banner).toContainText(OUTSIDE);
  expect(answers).toEqual([{ findingId: ids.profiled, choice: 'keep' }]);
  expect(await scope()).toEqual(['profile:1']);
  await page.goto('/connectors');
  await expect(summary).toHaveText('1 new-object alert · Review');
});

test('profile_banner_shows_every_open_alert_even_those_raised_after_the_app_loaded', async ({ page }) => {
  // 4284, 7 Dec 2026: the banner used the connection list the app had loaded earlier, so alerts a profile raised later
  // (three "not readable" ones) were missing until a full reload, while the Approval matrix showed them.
  const { tenantId, connectionId } = await setUp(page);
  await page.goto('/connectors');
  await expect(page.locator('.new-objects-summary')).toHaveText('2 new-object alerts · Review');
  await withTenant(pool, tenantId, async (db) => {
    const job = (await db.query<{ job_id: string }>("SELECT job_id FROM profiler.jobs WHERE tenant_id=$1 AND connection_id=$2 LIMIT 1", [tenantId, connectionId])).rows[0]!.job_id;
    await db.query(`INSERT INTO profiler.findings(tenant_id,connection_id,job_id,kind,subject,detail) VALUES($1,$2,$3,'new_objects','harbor_backup',$4::jsonb)`,
      [tenantId, connectionId, job, JSON.stringify({ schema: 'harbor_backup', status: 'inaccessible', newSchema: true, objects: 2, tables: 2, views: 0, names: [{ name: 'harbor_backup.a', type: 'table' }, { name: 'harbor_backup.b', type: 'table' }] })]);
  });
  // Moving within the app (no reload) to the Profile page shows all three.
  await page.locator('.new-objects-summary').getByRole('link', { name: 'Review' }).click();
  const banner = page.getByRole('region', { name: 'New objects found' });
  await expect(banner.locator('.held-banner__item')).toHaveCount(3);
  await expect(banner).toContainText('New schema found in Keystone copy: harbor_backup, 2 tables, not readable by this login; grant access to profile it.');
});

test('new_objects_outside_scope_on_the_profile_page_add_to_scope_profiles_only_them', async ({ page }) => {
  const { tenantId, connectionId, ids, answers, scope } = await setUp(page);
  await page.goto(`/profile/${connectionId}`);
  const banner = page.getByRole('region', { name: 'New objects found' });
  await expect(banner).toContainText(OUTSIDE);
  await page.screenshot({ path: 'docs/acceptance/new-objects/profile-banner.png', animations: 'disabled' });
  const outside = banner.locator('.held-banner__item').filter({ hasText: OUTSIDE });
  for (const name of ['Add to scope and profile', 'List only', 'Ignore']) await expect(outside.getByRole('button', { name, exact: true })).toBeVisible();
  await outside.getByRole('button', { name: 'Add to scope and profile', exact: true }).click();
  await expect(banner).not.toContainText(OUTSIDE);
  expect(answers).toEqual([{ findingId: ids.outside, choice: 'profile' }]);
  expect(await scope()).toEqual(['profile:3']);
  const queued = await withTenant(pool, tenantId, async (db) => (await db.query<{ only_objects: string[] }>(
    'SELECT only_objects FROM profiler.jobs WHERE tenant_id=$1 AND connection_id=$2 AND only_objects IS NOT NULL', [tenantId, connectionId])).rows.map((row) => row.only_objects));
  expect(queued).toEqual([['keystone.invoices', 'keystone.payments']]);
});

test('new_objects_alerts_in_the_approval_matrix_have_their_three_actions_and_are_never_approved_in_bulk', async ({ page }) => {
  const { ids, answers, scope } = await setUp(page);
  await page.goto('/approval-matrix');
  // Found by "Run profile now": the latest refresh includes every kind of profile, not only nightly runs (7 Dec 2026).
  await expect(page.getByRole('heading', { name: 'Latest refresh' })).toBeVisible();
  await expect(page.locator('.nightly-summary')).toContainText('1 source refreshed between Dec 5, 2026,');
  const profiled = page.getByRole('row').filter({ hasText: PROFILED });
  const outside = page.getByRole('row').filter({ hasText: OUTSIDE });
  await expect(profiled.getByText('New objects', { exact: true })).toBeVisible();
  for (const name of ['Keep', 'List only from now on', 'Exclude from now on']) await expect(profiled.getByRole('button', { name, exact: true })).toBeVisible();
  for (const name of ['Add to scope and profile', 'List only', 'Ignore']) await expect(outside.getByRole('button', { name, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Approve all/ })).toHaveCount(0);
  await page.screenshot({ path: 'docs/acceptance/new-objects/approval-matrix.png', animations: 'disabled' });
  await profiled.getByRole('button', { name: 'Exclude from now on', exact: true }).click();
  await expect(profiled.getByText('Excluded', { exact: true })).toBeVisible();
  await outside.getByRole('button', { name: 'Ignore', exact: true }).click();
  await expect(outside.getByText('Ignored', { exact: true })).toBeVisible();
  expect(answers).toEqual([{ findingId: ids.profiled, choice: 'exclude' }, { findingId: ids.outside, choice: 'ignore' }]);
  expect(await scope()).toEqual(['exclude:275', 'profile:1']);
});

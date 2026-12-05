import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { createTenant } from '../../scripts/tenant-create.js';

// Decision 88 (5 Dec 2026): objects a profile found outside the connection's known objects are held, and the person is
// asked in the same words on the connector card, the Profile page and the Approval matrix, with Profile, List only and
// Exclude. Real API and database; the held objects are written as a profile writes them (names and counts only).
const platformUrl = new URL(process.env.DATABASE_URL_MIGRATE ?? ''); platformUrl.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`;
const appUrl = new URL(process.env.DATABASE_URL ?? ''); appUrl.pathname = platformUrl.pathname;
const pool = new Pool({ connectionString: platformUrl.toString() }); const appPool = new Pool({ connectionString: appUrl.toString() });
test.afterAll(async () => { await pool.end(); await appPool.end(); });

const QUESTION = 'New schema found in Keystone copy: harbor_semantic, 273 tables. Profile it, list only, or exclude?';
const tables = Array.from({ length: 273 }, (_, index) => ({ name: `harbor_semantic.table_${String(index).padStart(3, '0')}`, type: 'table' }));

async function setUp(page: Page) {
  const tenantId = `held-${randomUUID()}`; const email = `${tenantId}@example.test`; const password = 'held-objects-password';
  await createTenant(pool, { tenantId, name: 'Held objects', displayName: 'Reviewer', email, password });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/login?tenant=${tenantId}`); await page.getByLabel('Email').fill(email); await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Reviewer/ })).toBeVisible();
  const userId = await withTenant(pool, tenantId, async (db) => (await db.query<{ user_id: string }>('SELECT user_id FROM core.users WHERE tenant_id=$1', [tenantId])).rows[0]!.user_id);
  const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
  const findingId = await withTenant(pool, tenantId, async (db) => {
    await db.query("UPDATE registry.connections SET display_name='Keystone copy' WHERE tenant_id=$1 AND connection_id=$2", [tenantId, connectionId]);
    const job = (await db.query<{ job_id: string }>(
      `INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state,phase,listed_count,planned_count,profiled_count,created_at,updated_at)
       VALUES($1,$2,'profile','COMPLETED','done',285,12,12,now()-interval '1 hour',now()-interval '40 minutes') RETURNING job_id`, [tenantId, connectionId])).rows[0]!.job_id;
    await db.query("INSERT INTO registry.connection_baselines(tenant_id,connection_id,known_objects) VALUES($1,$2,ARRAY['keystone.accounts'])", [tenantId, connectionId]);
    return (await db.query<{ finding_id: string }>(
      `INSERT INTO profiler.findings(tenant_id,connection_id,job_id,kind,subject,detail) VALUES($1,$2,$3,'new_objects','harbor_semantic',$4::jsonb) RETURNING finding_id`,
      [tenantId, connectionId, job, JSON.stringify({ schema: 'harbor_semantic', newSchema: true, objects: 273, tables: 273, views: 0, names: tables })])).rows[0]!.finding_id;
  });
  const choices: Array<{ findingId: string; choice: string }> = [];
  page.on('request', (request) => { const match = /\/api\/findings\/([^/]+)\/new-objects$/.exec(new URL(request.url()).pathname);
    if (request.method() === 'POST' && match) choices.push({ findingId: match[1]!, choice: (request.postDataJSON() as { choice: string }).choice }); });
  const scope = () => withTenant(pool, tenantId, async (db) => (await db.query<{ scope_mode: string; n: string }>(
    'SELECT scope_mode,count(*)::text AS n FROM registry.connection_scopes WHERE tenant_id=$1 AND connection_id=$2 GROUP BY 1', [tenantId, connectionId])).rows.map((row) => `${row.scope_mode}:${row.n}`));
  return { tenantId, connectionId, findingId, choices, scope };
}

test('held_new_schema_is_asked_on_the_connector_card_and_list_only_records_it', async ({ page }) => {
  const { findingId, choices, scope } = await setUp(page);
  await page.goto('/connectors');
  const banner = page.getByRole('region', { name: 'New objects waiting for a decision' });
  await expect(banner).toContainText(QUESTION);
  await expect(banner).toContainText('Recorded by name only until you choose.');
  await page.screenshot({ path: 'docs/acceptance/held-objects/connector-card.png', animations: 'disabled' });
  await banner.getByRole('button', { name: 'List only', exact: true }).click();
  await expect(banner).toHaveCount(0);
  expect(choices).toEqual([{ findingId, choice: 'list_only' }]);
  expect(await scope()).toEqual(['list_only:273']);
});

test('held_new_schema_is_a_banner_on_the_profile_page_and_profile_queues_only_its_objects', async ({ page }) => {
  const { tenantId, connectionId, findingId, choices, scope } = await setUp(page);
  await page.goto(`/profile/${connectionId}`);
  const banner = page.getByRole('region', { name: 'New objects waiting for a decision' });
  await expect(banner).toContainText(QUESTION);
  await page.screenshot({ path: 'docs/acceptance/held-objects/profile-banner.png', animations: 'disabled' });
  await banner.getByRole('button', { name: 'Profile', exact: true }).click();
  await expect(banner).toHaveCount(0);
  expect(choices).toEqual([{ findingId, choice: 'profile' }]);
  // No saved Controls and no list of chosen objects: the objects join the known ones (profiled by default) rather than
  // becoming a "profile only these" list; the queued profile covers only them.
  expect(await scope()).toEqual([]);
  const queued = await withTenant(pool, tenantId, async (db) => (await db.query<{ n: number }>(
    "SELECT cardinality(only_objects) AS n FROM profiler.jobs WHERE tenant_id=$1 AND connection_id=$2 AND only_objects IS NOT NULL", [tenantId, connectionId])).rows);
  expect(queued).toEqual([{ n: 273 }]);
});

test('held_new_schema_is_in_the_approval_matrix_with_three_choices_and_never_approved_in_bulk', async ({ page }) => {
  const { findingId, choices, scope } = await setUp(page);
  await page.goto('/approval-matrix');
  // Found by "Run profile now", not by last night's run, so it is listed under Earlier and All.
  await page.getByRole('tab', { name: 'All', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: QUESTION });
  await expect(row).toBeVisible();
  await expect(row.getByText('New objects', { exact: true })).toBeVisible();
  for (const name of ['Profile', 'List only', 'Exclude']) await expect(row.getByRole('button', { name, exact: true })).toBeVisible();
  // "Approve all" never decides it: it needs one of the three choices.
  await expect(page.getByRole('button', { name: /^Approve all/ })).toHaveCount(0);
  await page.screenshot({ path: 'docs/acceptance/held-objects/approval-matrix.png', animations: 'disabled' });
  await row.getByRole('button', { name: 'Exclude', exact: true }).click();
  await expect(row.getByText('Excluded', { exact: true })).toBeVisible();
  expect(choices).toEqual([{ findingId, choice: 'exclude' }]);
  expect(await scope()).toEqual(['exclude:273']);
});

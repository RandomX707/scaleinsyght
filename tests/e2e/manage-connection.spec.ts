import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { createTenant } from '../../scripts/tenant-create.js';

// Decision 89 (7 Dec 2026): a Manage panel on each connector card holds its name, credentials, scope (with a link to
// Controls), time limits, collections and Remove; Remove is no longer on the card. Real API and database. Replacing a
// credential is proved through the API in c2_manage_connection_renames_and_replaces_credentials_only_after_a_passing_test.
const platformUrl = new URL(process.env.DATABASE_URL_MIGRATE ?? ''); platformUrl.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`;
const appUrl = new URL(process.env.DATABASE_URL ?? ''); appUrl.pathname = platformUrl.pathname;
const pool = new Pool({ connectionString: platformUrl.toString() }); const appPool = new Pool({ connectionString: appUrl.toString() });
test.afterAll(async () => { await pool.end(); await appPool.end(); });

async function setUp(page: Page) {
  const tenantId = `manage-${randomUUID()}`; const email = `${tenantId}@example.test`; const password = 'manage-connection-password';
  await createTenant(pool, { tenantId, name: 'Manage', displayName: 'Reviewer', email, password });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/login?tenant=${tenantId}`); await page.getByLabel('Email').fill(email); await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Reviewer/ })).toBeVisible();
  const userId = await withTenant(pool, tenantId, async (db) => (await db.query<{ user_id: string }>('SELECT user_id FROM core.users WHERE tenant_id=$1', [tenantId])).rows[0]!.user_id);
  const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
  await withTenant(pool, tenantId, async (db) => {
    await db.query("UPDATE registry.connections SET display_name='Keystone copy' WHERE tenant_id=$1 AND connection_id=$2", [tenantId, connectionId]);
    const job = (await db.query<{ job_id: string }>(`INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state,phase,listed_count,planned_count,profiled_count,created_at,updated_at)
      VALUES($1,$2,'discovery','COMPLETED','done',4,3,3,now()-interval '1 hour',now()-interval '50 minutes') RETURNING job_id`, [tenantId, connectionId])).rows[0]!.job_id;
    for (const [name, mode, state] of [['keystone.accounts', 'profile', 'COMPLETED'], ['keystone.orders', 'profile', 'COMPLETED'], ['keystone.audit', 'list_only', 'SKIPPED'], ['keystone.backup', 'profile', 'INACCESSIBLE']])
      await db.query("INSERT INTO profiler.job_objects(tenant_id,job_id,object_name,object_type,scope_mode,state) VALUES($1,$2,$3,'table',$4,$5)", [tenantId, job, name, mode, state]);
    await db.query("INSERT INTO core.collections(tenant_id,name) VALUES($1,'Reporting')", [tenantId]);
  });
  return { tenantId, connectionId };
}

test('manage_panel_renames_shows_scope_links_controls_sets_collections_and_holds_remove', async ({ page }) => {
  const { tenantId, connectionId } = await setUp(page);
  await page.goto('/connectors');
  const card = page.locator('.connector-card').filter({ hasText: 'Keystone copy' });
  await expect(card.getByRole('button', { name: 'Remove' })).toHaveCount(0);
  await card.getByRole('button', { name: 'Manage' }).click();
  const panel = page.getByRole('dialog', { name: 'Manage Keystone copy' });
  await expect(panel).toContainText('2 profiled · 1 listed only · 0 excluded · 1 not accessible');
  await expect(panel).toContainText('New objects: profiled when inside scope, with an alert.');
  await page.screenshot({ path: 'docs/acceptance/manage/panel.png', animations: 'disabled' });

  // Rename: display only.
  await panel.getByLabel('Connection name').fill('Keystone reporting');
  await panel.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByRole('dialog', { name: 'Manage Keystone reporting' })).toContainText('Name saved.');
  const renamed = page.getByRole('dialog', { name: 'Manage Keystone reporting' });
  // Collections: joining one from the panel.
  await renamed.getByLabel('Reporting').check();
  await expect(renamed).toContainText('Collections saved.');
  const members = await withTenant(pool, tenantId, async (db) => (await db.query<{ n: string }>(
    'SELECT count(*)::text AS n FROM core.collection_memberships m JOIN core.collections c USING(tenant_id,collection_id) WHERE m.tenant_id=$1 AND m.connection_id=$2 AND c.name=$3', [tenantId, connectionId, 'Reporting'])).rows[0]!.n);
  expect(members).toBe('1');
  // Scope is changed in Controls only.
  await renamed.getByRole('button', { name: 'Change scope in Controls' }).click();
  await expect(page).toHaveURL(new RegExp(`/controls\\?connection=${connectionId}$`));

  // Remove is in the panel, with the same confirmation.
  await page.goto('/connectors');
  await page.locator('.connector-card').filter({ hasText: 'Keystone reporting' }).getByRole('button', { name: 'Manage' }).click();
  await page.getByRole('dialog', { name: 'Manage Keystone reporting' }).getByRole('button', { name: 'Remove connection' }).click();
  const confirm = page.getByRole('dialog', { name: 'Remove Keystone reporting?' });
  await confirm.getByRole('button', { name: 'Remove connection' }).click();
  await expect(page.locator('.connector-card').filter({ hasText: 'Keystone reporting' })).toHaveCount(0);
  const events = await withTenant(pool, tenantId, async (db) => (await db.query<{ event_type: string }>("SELECT event_type FROM core.activity_events WHERE tenant_id=$1 AND event_type='connection_renamed'", [tenantId])).rows);
  expect(events).toHaveLength(1);
});

test('manage_panel_shows_the_grants_this_login_needs_with_its_names_filled_in', async ({ page }) => {
  // K42: the Manage panel shows the exact grants beside the credentials. The real /manage response is used, with a
  // PostgreSQL identity added (this test stores no credential; storing and replacing one is proved through the API in
  // c2_manage_connection_renames_and_replaces_credentials_only_after_a_passing_test).
  const { connectionId } = await setUp(page);
  await page.route(`**/api/connections/${connectionId}/manage`, async (route) => {
    const response = await route.fetch(); const body = await response.json() as Record<string, unknown>;
    await route.fulfill({ response, json: { ...body, identity: { host: '127.0.0.1', port: 5432, database: 'keystone', username: 'si_reader' } } });
  });
  await page.goto('/connectors');
  await page.locator('.connector-card').filter({ hasText: 'Keystone copy' }).getByRole('button', { name: 'Manage' }).click();
  const panel = page.getByRole('dialog', { name: 'Manage Keystone copy' });
  await panel.getByText('Grants this login needs').click();
  await expect(panel.locator('.connector-grants')).toContainText('GRANT CONNECT ON DATABASE "keystone" TO "si_reader";');
});

// Decision 99 (K44): who can ask about a source, set in Manage by an admin or the person who added it.
test('manage_panel_sets_who_can_ask_and_a_member_left_out_is_refused', async ({ page, browser }) => {
  const { tenantId, connectionId } = await setUp(page);
  const memberEmail = `member-${tenantId}@example.test`; const memberPassword = 'manage-member-password';
  await withTenant(pool, tenantId, async (db) => {
    const { hashPassword } = await import('@scaleinsyght/api/server');
    const user = (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,display_name,password_hash) VALUES($1,$2,$3,$4) RETURNING user_id', [tenantId, memberEmail, 'Analyst', hashPassword(memberPassword)])).rows[0]!.user_id;
    await db.query("INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,allowed) VALUES($1,$2,'tenant.member',true)", [tenantId, user]);
    // setUp activates through the registry, not the api, so give everyone the access the api gives a new source (decision 99).
    await db.query(`INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,resource_id,allowed)
      SELECT $1,user_id,'analytic.read',$2,true FROM core.users WHERE tenant_id=$1`, [tenantId, connectionId]);
  });
  await page.goto('/connectors');
  await page.locator('.connector-card').filter({ hasText: 'Keystone copy' }).getByRole('button', { name: 'Manage' }).click();
  const panel = page.getByRole('dialog', { name: 'Manage Keystone copy' });
  const section = panel.locator('section[aria-labelledby="manage-ask"]');
  await expect(section.getByRole('heading', { name: 'Who can ask about this source' })).toBeVisible();
  await expect(section.getByLabel('Everyone in the workspace')).toBeChecked();
  await expect(section.getByRole('button', { name: 'Save who can ask' })).toBeDisabled();
  await section.getByLabel('Only people I choose').check();
  await expect(section.getByLabel('Reviewer (added this source)')).toBeChecked();
  await expect(section.getByLabel('Reviewer (added this source)')).toBeDisabled();
  await expect(section.getByLabel('Analyst')).toBeChecked(); // everyone could ask until now
  await section.getByLabel('Analyst').uncheck();
  await section.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'docs/acceptance/manage/ask-access.png', animations: 'disabled' });
  await section.getByRole('button', { name: 'Save who can ask' }).click();
  await expect(panel).toContainText('Saved. Who can ask about this source has changed.');

  // The member left out sees that it is not shared with them, cannot change it, and cannot ask about it.
  const context = await browser.newContext({ baseURL: new URL(page.url()).origin }); const member = await context.newPage();
  await member.setViewportSize({ width: 1440, height: 900 });
  await member.goto(`/login?tenant=${tenantId}`); await member.getByLabel('Email').fill(memberEmail); await member.getByLabel('Password').fill(memberPassword);
  await member.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(member.getByRole('heading', { name: /Analyst/ })).toBeVisible();
  await member.goto('/connectors');
  await member.locator('.connector-card').filter({ hasText: 'Keystone copy' }).getByRole('button', { name: 'Manage' }).click();
  const theirs = member.getByRole('dialog', { name: 'Manage Keystone copy' }).locator('section[aria-labelledby="manage-ask"]');
  await expect(theirs).toContainText('Only the people chosen can ask about this source. Only a workspace admin or the person who added it can change this.');
  await expect(theirs.getByRole('button', { name: 'Save who can ask' })).toHaveCount(0);
  const asked = await member.request.post('/api/runs', { data: { question: 'How many accounts are there?', sourceIds: [connectionId] } });
  expect(asked.status()).toBe(403);
  await context.close();
});

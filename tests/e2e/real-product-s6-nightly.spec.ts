import { test, expect } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Client, Pool } from 'pg';
import { adminUrl, withTenant } from '@scaleinsyght/db';
import { createTenant } from '../../scripts/tenant-create.js';
import { activateAndWait } from '../support/e2e-profile.js';

// S6: a source changes after it is profiled; a refresh from the Approval matrix finds each change by name and count,
// and an inferred sensitive column is dismissed with the decision recorded. Uses its own scratch database.
config({ path: '.env' });
const migrateUrl = () => { const value = process.env.DATABASE_URL_MIGRATE; if (!value) throw new Error('DATABASE_URL_MIGRATE is required for the nightly walkthrough.'); const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE??'si_test'}`; return url.toString(); };
const adminPool = new Pool({ connectionString: migrateUrl() });
// Decision 74: si_admin creates, owns and drops this source database and its reader; never the superuser.
const admin = new URL(adminUrl());
const database = 'si_test_nightly_walkthrough'; const reader = 'si_nightly_walkthrough_reader'; const readerPassword = randomBytes(18).toString('base64url');
const run = async (sql: string, db = database) => { const url = new URL(admin.toString()); url.pathname = `/${db}`; const client = new Client({ connectionString: url.toString() }); await client.connect(); try { await client.query(sql); } finally { await client.end(); } };

test('s6_refresh_from_the_approval_matrix_finds_source_changes_and_a_dismissal_is_recorded', async ({ page }) => {
  test.setTimeout(180_000);
  await run(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`, 'postgres'); await run(`CREATE DATABASE ${database}`, 'postgres');
  const role = new Client({ connectionString: admin.toString() }); await role.connect();
  try { const exists = await role.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [reader]); await role.query(`${exists.rowCount ? 'ALTER' : 'CREATE'} ROLE ${reader} WITH LOGIN PASSWORD '${readerPassword}' NOCREATEDB NOCREATEROLE NOINHERIT`); await role.query(`REVOKE CREATE, TEMPORARY ON DATABASE ${database} FROM PUBLIC; GRANT CONNECT ON DATABASE ${database} TO ${reader}`); } finally { await role.end(); }
  await run(`REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO ${reader};
    CREATE TABLE shop_orders(order_id integer PRIMARY KEY, amount numeric(9,2) NOT NULL); INSERT INTO shop_orders SELECT n, n FROM generate_series(1,100) n;
    CREATE TABLE customers(customer_id integer PRIMARY KEY, contact_email text NOT NULL); INSERT INTO customers SELECT n, 'person' || lpad(n::text,3,'0') || '@example.test' FROM generate_series(1,30) n;
    CREATE TABLE legacy_codes(code text PRIMARY KEY); INSERT INTO legacy_codes SELECT 'c' || n FROM generate_series(1,20) n;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${reader};`);
  const tenantId = `nightly-${randomUUID()}`; const email = `analyst@${tenantId}.test.invalid`; const password = 'nightly-walkthrough-password-2026';
  await createTenant(adminPool, { tenantId, name: 'Nightly workspace', displayName: 'Test Analyst', email, password });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/login?tenant=${tenantId}`); await page.getByLabel('Email').fill(email); await page.getByLabel('Password').fill(password); await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^Good (morning|afternoon|evening), Test Analyst$/ })).toBeVisible();
  const draft = await page.request.post('/api/connections', { data: { connectorType: 'postgres', displayName: 'Shop database', credential: { host: admin.hostname, port: Number(admin.port || 5432), database, username: reader, password: readerPassword, sslMode: 'disable' } } });
  const { connectionId } = await draft.json() as { connectionId: string };
  expect((await page.request.post(`/api/connections/${connectionId}/test`)).ok()).toBeTruthy();
  await activateAndWait(page, connectionId);

  await run(`ALTER TABLE shop_orders ADD COLUMN channel text; DROP TABLE legacy_codes; INSERT INTO customers SELECT n, 'person' || lpad(n::text,3,'0') || '@example.test' FROM generate_series(31,60) n;
    CREATE TABLE returns(return_id integer PRIMARY KEY); INSERT INTO returns SELECT generate_series(1,5); GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${reader};`);
  await page.goto('/approval-matrix');
  await expect(page.getByRole('heading', { name: 'Latest refresh' })).toBeVisible();
  await page.getByRole('button', { name: 'Run a refresh now' }).click();
  await expect(page.locator('.nightly-summary')).toContainText('1 source refreshed');
  // 7 Dec 2026: each listed object counted once; the new table counts as new, not also as changed. Changed: shop_orders
  // (new column), the row-count change and the dropped table.
  await expect(page.locator('.nightly-summary')).toContainText('3 objects listed, 3 profiled, 3 changed, 1 new');
  await expect(page.getByRole('tab',{name:'Changes 4',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByText('4 Changes to review',{exact:true})).toBeVisible();
  await expect(page.getByText('0 Suggestions',{exact:true})).toBeVisible();

  // Bug 4: Home and Notifications name the source, say what changed with a time, and link to the details.
  const changed = 'Shop database: 1 table changed, 1 new column, 1 new table, 1 table dropped, 1 unusual row-count change';
  await page.goto('/');
  const card = page.locator('.home-updates .home-notice').filter({ hasText: changed });
  await expect(card).toBeVisible();
  await expect(card.locator('time')).toHaveText(/^Today, \d{2}:\d{2}$/);
  await expect(page.locator('.home-updates .home-notice').filter({ hasText: 'Shop database: profiling finished' })).toBeVisible();
  await page.getByRole('button', { name: /^Notifications/ }).click();
  await expect(page.getByRole('complementary', { name: 'Notifications' }).getByText(changed)).toBeVisible();
  await page.getByRole('complementary', { name: 'Notifications' }).getByRole('button', { name: `View details: ${changed}` }).click();
  await expect(page).toHaveURL(/\/approval-matrix$/);
  await expect(page.getByRole('heading', { name: 'Latest refresh' })).toBeVisible();
  await page.getByRole('tab',{name:'Suggestions 0',exact:true}).click();
  await expect(page.getByText('No suggestions in this refresh',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Approve all suggestions'})).toHaveCount(0);
  await page.getByRole('tab',{name:'Changes 4',exact:true}).click();
  const rows = page.locator('.findings table tbody tr');
  await expect(rows.filter({ hasText: 'public.shop_orders changed: added channel.' })).toContainText('Schema change');
  await expect(rows.filter({ hasText: 'public.legacy_codes was dropped from the source.' })).toContainText('Schema change');
  await expect(rows.filter({ hasText: 'public.customers went from 30 to 60 rows.' })).toContainText('Data anomaly');
  // Decision 88: the new table was inside scope, so it was profiled and is reported once, by the new-objects alert.
  const added = rows.filter({ hasText: /^New objects found in Shop database: 1 table in public, profiled on \d{1,2} [A-Z][a-z]{2}\./ });
  await expect(added).toContainText('New objects');
  for (const name of ['Keep', 'List only from now on', 'Exclude from now on']) await expect(added.getByRole('button', { name, exact: true })).toBeVisible();
  await page.screenshot({ path: 'docs/acceptance/s6/approval-matrix.png', fullPage: true });

  await page.getByRole('tab', { name: 'All' }).click();
  await page.getByRole('tab', { name: /^Suggestions \d+$/ }).click();
  const sensitive = rows.filter({ hasText: 'public.customers.contact_email looks personal' });
  await sensitive.getByRole('button', { name: 'Dismiss' }).click();
  await expect(sensitive).toContainText('Dismissed');
  const review = await withTenant(adminPool, tenantId, (db) => db.query<{ decision: string; decided: boolean }>('SELECT decision,decided_by IS NOT NULL AS decided FROM profiler.tag_reviews WHERE tenant_id=$1', [tenantId]));
  expect(review.rows).toEqual([{ decision: 'dismissed', decided: true }]);
  await run(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`, 'postgres');
});

test.afterAll(async () => { await adminPool.end(); });

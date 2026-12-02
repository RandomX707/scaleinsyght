import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { withTenant } from '@scaleinsyght/db';
import { hashPassword } from '@scaleinsyght/api/server';
import { activateConnection } from '@scaleinsyght/registry';
import { collectionsTestPool } from '../support/collections-fixture.js';

// Decision 82: connector identity from the canonical connector type (never the connection's name): the vendor's logo,
// bundled with the app. A controlled fixture: these tests prove rendering, not live connector behaviour.
test.use({ viewport: { width: 1440, height: 900 } });
const password = 'connector-icons-test-only';
const fixture = [
  { type: 'postgres', name: 'Clinic intake' }, { type: 'postgres', name: 'Billing replica' }, { type: 'snowflake', name: 'Analytics warehouse' },
  { type: 'sql_server', name: 'Finance ledger' }, { type: 'excel', name: 'Bed plan' },
] as const;

async function signIn(page: Page) {
  const pool = collectionsTestPool('DATABASE_URL_MIGRATE');
  try {
    const tenantId = `icons-${randomUUID()}`; const email = 'icons@synthetic.example';
    const userId = await withTenant(pool, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants (tenant_id,name) VALUES ($1,$2)', [tenantId, 'Icons workspace']);
      const id = (await db.query<{ user_id: string }>('INSERT INTO core.users (tenant_id,email,password_hash) VALUES ($1,$2,$3) RETURNING user_id', [tenantId, email, hashPassword(password)])).rows[0]!.user_id;
      await db.query("INSERT INTO registry.capabilities(tenant_id,capability_id,active_version,effect_class,effect_safety,enabled) VALUES($1,'analytic.read',1,'READ','not_applicable',true)", [tenantId]);
      await db.query("INSERT INTO core.entitlements (tenant_id,principal_id,capability_id) VALUES ($1,$2,'tenant.admin'),($1,$2,'analytic.read')", [tenantId, id]);
      return id;
    });
    for (const { type, name } of fixture) {
      const { connectionId } = await activateConnection(pool, { tenantId, principalId: userId, connectorType: type });
      await withTenant(pool, tenantId, (db) => db.query('UPDATE registry.connections SET display_name=$3 WHERE tenant_id=$1 AND connection_id=$2', [tenantId, connectionId, name]));
    }
    const login = await page.request.post('/api/auth/login', { data: { tenantId, email, password } });
    expect(login.ok(), await login.text()).toBeTruthy();
  } finally { await pool.end(); }
}
/** Every request the page makes stays on the app's own origin (no logo or font fetched from a website). */
function sameOriginOnly(page: Page) {
  const outside: string[] = [];
  page.on('request', (request) => { const url = new URL(request.url()); if (!['127.0.0.1', 'localhost'].includes(url.hostname) && url.protocol !== 'data:') outside.push(request.url()); });
  return outside;
}
// Captures for the UI report (scripts/compose-ui-screens.ts pairs them with the prototype).
const capture = (page: Page, name: string) => page.screenshot({ path: `docs/acceptance/connector-icons/${name}.png`, animations: 'disabled' });
const LOGO: Record<string, RegExp> = { postgres: /postgresql\.svg$|Simple Icons.*postgresql/, snowflake: /snowflake\.svg$|Simple Icons.*snowflake/, sql_server: /sql-server\.svg$|SQL Server/, excel: /excel\.svg$|Excel/, dbt: /dbt\.svg$|dbt Labs/ };
/** The logo an icon shows (a local file URL in development, inline data in a production build), decoded. */
const logo = async (icon: ReturnType<Page['locator']>) => decodeURIComponent((await icon.locator('image').getAttribute('href')) ?? '');
/** Every logo the page loads comes back from the app's own server. */
function logoResponses(page: Page) {
  const seen: Array<{ url: string; status: number }> = [];
  page.on('response', (response) => { if (/\/logos\/[a-z-]+\.svg/.test(response.url())) seen.push({ url: response.url(), status: response.status() }); });
  page.on('requestfailed', (request) => { if (/\/logos\//.test(request.url())) seen.push({ url: request.url(), status: 0 }); });
  return seen;
}
const card = (page: Page, name: string) => page.locator('.connector-card').filter({ has: page.getByRole('heading', { name, exact: true }) });

test('connector_cards_show_the_type_logo_with_their_own_names', async ({ page }) => {
  const outside = sameOriginOnly(page); const logos = logoResponses(page);
  await signIn(page);
  await page.goto('/connectors');
  for (const { type, name } of fixture) {
    const icon = card(page, name).locator('svg.ui-connector-icon');
    await expect(icon).toHaveAttribute('data-connector-type', type);
    // The type label is shown under the name, so the logo is decorative; 28 px, no short code beside it.
    await expect(icon).toHaveAttribute('aria-hidden', 'true');
    expect(await logo(icon)).toMatch(LOGO[type]!);
    expect(await icon.boundingBox()).toMatchObject({ width: 28, height: 28 });
    await expect(icon.locator('.ui-connector-icon__label')).toHaveCount(0);
  }
  // Two PostgreSQL connections: the same icon, each with its own name.
  const first = await card(page, 'Clinic intake').locator('svg.ui-connector-icon').innerHTML();
  expect(await card(page, 'Billing replica').locator('svg.ui-connector-icon').innerHTML()).toBe(first);
  expect(await card(page, 'Analytics warehouse').locator('svg.ui-connector-icon').innerHTML()).not.toBe(first);
  expect(outside).toEqual([]);
  expect(logos.length).toBeGreaterThan(0);
  expect(logos.filter((item) => item.status !== 200 && item.status !== 304)).toEqual([]);
  await capture(page, 'connectors');
});

test('the_add_connector_picker_shows_the_chosen_type', async ({ page }) => {
  await signIn(page);
  await page.goto('/connectors');
  await page.locator('.page-heading').getByRole('button', { name: /Add connector/ }).click();
  const picker = page.getByLabel('Source type');
  const icon = page.locator('.source-type-icon');
  await expect(icon).toHaveAttribute('data-connector-type', 'postgres');
  expect(await logo(icon)).toMatch(LOGO.postgres!);
  await picker.selectOption('snowflake');
  await expect(icon).toHaveAttribute('data-connector-type', 'snowflake');
  expect(await logo(icon)).toMatch(LOGO.snowflake!);
  expect(await icon.boundingBox()).toMatchObject({ width: 28, height: 28 });
  await picker.selectOption('dbt');
  await expect(icon).toHaveAttribute('data-connector-type', 'dbt');
  await picker.selectOption('snowflake');
  await capture(page, 'add-connector');
});

test('the_chat_source_selector_shows_each_sources_type', async ({ page }) => {
  const outside = sameOriginOnly(page);
  await signIn(page);
  await page.goto('/');
  await page.locator('.source-picker summary').click();
  for (const { type, name } of fixture) {
    const checkbox = page.getByLabel(name, { exact: true });
    await expect(checkbox).toBeVisible();
    // The name stays the label; the type is its description (and the decorative icon beside it).
    await expect(checkbox).toHaveAccessibleDescription({ postgres: 'PostgreSQL', snowflake: 'Snowflake', sql_server: 'SQL Server', excel: 'Excel' }[type]);
    const icon = page.locator('.source-picker .source-option').filter({ hasText: name }).locator('svg.ui-connector-icon');
    await expect(icon).toHaveAttribute('data-connector-type', type);
    expect(await logo(icon)).toMatch(LOGO[type]!);
    expect(await icon.boundingBox()).toMatchObject({ width: 18, height: 18 });
  }
  expect(outside).toEqual([]);
  await capture(page, 'chat-sources');
});

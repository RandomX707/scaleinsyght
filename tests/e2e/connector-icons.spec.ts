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

async function signIn(page: Page): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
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
      ids[name] = connectionId;
      await withTenant(pool, tenantId, (db) => db.query('UPDATE registry.connections SET display_name=$3 WHERE tenant_id=$1 AND connection_id=$2', [tenantId, connectionId, name]));
    }
    const login = await page.request.post('/api/auth/login', { data: { tenantId, email, password } });
    expect(login.ok(), await login.text()).toBeTruthy();
  } finally { await pool.end(); }
  return ids;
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

// K33: the selector's label says how many sources a question will be planned over, not "All sources" for a subset.
test('k33_the_chat_source_selector_counts_the_ticked_sources', async ({ page }) => {
  await signIn(page);
  await page.goto('/');
  const summary = page.locator('.source-picker summary');
  const total = fixture.length;
  await expect(summary).toHaveText('All sources');
  await summary.click();
  await page.getByLabel(fixture[0]!.name, { exact: true }).uncheck();
  await expect(summary).toHaveText(`${total - 1} of ${total} sources`);
  await page.getByLabel(fixture[1]!.name, { exact: true }).uncheck();
  await expect(summary).toHaveText(`${total - 2} of ${total} sources`);
  for (const { name } of fixture.slice(2)) await page.getByLabel(name, { exact: true }).uncheck();
  await expect(summary).toHaveText('No sources');
  for (const { name } of fixture) await page.getByLabel(name, { exact: true }).check();
  await expect(summary).toHaveText('All sources');
  await page.getByLabel(fixture[0]!.name, { exact: true }).uncheck();
  await page.getByLabel(fixture[1]!.name, { exact: true }).uncheck();
  await capture(page, 'chat-sources-counted');
});

// Part (c): every other surface that shows a connection shows its connector's logo.
test('agents_controls_profile_dictionary_er_and_my_agent_show_the_connection_logo', async ({ page }) => {
  const outside = sameOriginOnly(page); const logos = logoResponses(page);
  const ids = await signIn(page);
  // Agents: each connector agent carries its logo, beside "<type> agent".
  await page.goto('/agents');
  for (const { type, name } of fixture) {
    const node = page.locator('.agent-node.has-logo').filter({ has: page.locator('b', { hasText: new RegExp(`^${name}$`) }) });
    await expect(node.locator('svg.ui-connector-icon')).toHaveAttribute('data-connector-type', type);
    expect(await logo(node.locator('svg.ui-connector-icon'))).toMatch(LOGO[type]!);
  }
  await expect(page.locator('.agent-node:not(.has-logo) svg.ui-connector-icon')).toHaveCount(0);
  await capture(page, 'agents');
  // Controls: the chosen connector's logo replaces the old letter badge.
  await page.goto(`/controls?connection=${ids['Analytics warehouse']}`);
  await expect(page.locator('.controls-title svg.ui-connector-icon')).toHaveAttribute('data-connector-type', 'snowflake');
  await expect(page.getByRole('heading', { name: 'Controls · Analytics warehouse' })).toBeVisible();
  await capture(page, 'controls');
  // Profile: the connection's logo, name and type under the heading.
  await page.goto(`/profile/${ids['Finance ledger']}`);
  await expect(page.locator('.page-source')).toHaveText('Finance ledger · SQL Server');
  await expect(page.locator('.page-source svg.ui-connector-icon')).toHaveAttribute('data-connector-type', 'sql_server');
  await capture(page, 'profile');
  // Dictionary: the chosen source's logo beside the Source picker; options name the type.
  await page.goto(`/dictionary?connection=${ids['Clinic intake']}`);
  await expect(page.locator('.dict-source-logo')).toHaveAttribute('data-connector-type', 'postgres');
  await expect(page.getByRole('combobox', { name: 'Source' }).locator('option', { hasText: 'Bed plan · Excel' })).toHaveCount(1);
  await capture(page, 'dictionary');
  // ER explorer: the connection's logo, name and type.
  await page.goto(`/er?connection=${ids['Billing replica']}`);
  await expect(page.locator('.er-explorer .page-source')).toHaveText('Billing replica · PostgreSQL');
  await expect(page.locator('.er-explorer .page-source svg.ui-connector-icon')).toHaveAttribute('data-connector-type', 'postgres');
  await capture(page, 'er-explorer');
  // My agent: default sources carry their logo.
  const saved = await page.request.put('/api/me/agent', { data: { defaultSources: [ids['Bed plan']] } });
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.goto('/my-agent');
  const source = page.locator('.memory-list li').filter({ hasText: 'Bed plan' });
  await expect(source.locator('svg.ui-connector-icon')).toHaveAttribute('data-connector-type', 'excel');
  await capture(page, 'my-agent');
  expect(outside).toEqual([]);
  expect(logos.filter((item) => item.status !== 200 && item.status !== 304)).toEqual([]);
});

test('bi_reports_and_id_trace_show_each_systems_logo', async ({ page }) => {
  await signIn(page);
  const id = (n: number) => `00000000-0000-4000-9200-${String(n).padStart(12, '0')}`;
  await page.route('**/api/reports', (route) => route.fulfill({ json: { reports: [
    { asset_id: id(1), name: 'Census by ward', tool: 'tableau', safe_path: null, lineage_assertions: 1, built_on: ['RAW.PATIENTS'], lineage: { status: 'complete', gaps: 0, probable: 0 } },
    { asset_id: id(2), name: 'Readmissions', tool: 'power_bi', safe_path: 'https://reports.example/readmissions', lineage_assertions: 1, built_on: [], lineage: { status: 'gap', gaps: 1, probable: 0 } }] } }));
  await page.goto('/bi-reports');
  const table = page.getByRole('table', { name: 'BI reports' });
  for (const [report, type, label] of [['Census by ward', 'tableau', 'Tableau'], ['Readmissions', 'power_bi', 'Power BI']] as const) {
    const row = table.getByRole('row').filter({ hasText: report });
    await expect(row.locator('svg.ui-connector-icon')).toHaveAttribute('data-connector-type', type);
    await expect(row.getByRole('cell').nth(1)).toContainText(label);
  }
  // The Open link still names the tool in words.
  await expect(page.getByRole('link', { name: 'Open Readmissions in Power BI' })).toBeVisible();
  await capture(page, 'bi-reports');

  const field = (n: number, sourceName: string, connectorType: string, name: string, role: string) => ({ assetId: id(n), field: name, sourceId: `s-${connectorType}`, sourceName, connectorType, distinct: 100, tagged: true, format: 'text', role, probable: role === 'key changed', sharedWithHome: role === 'created' ? null : 90, evidence: [] });
  await page.route('**/api/ids/entities', (route) => route.fulfill({ json: { entities: [{ entityId: id(9), label: 'Patient ID', home: 'Keystone', fields: [
    field(10, 'Keystone', 'postgres', 'public.patients.patient_id', 'created'), field(11, 'Aurora Cloud', 'snowflake', 'RAW.PATIENTS.PATIENT_ID', 'kept'), field(12, 'Lumen', 'sql_server', 'dbo.encounters.pat_id', 'key changed')] }] } }));
  await page.goto('/lineage/ids');
  const places = page.getByRole('table', { name: /Every field holding Patient ID/ });
  for (const [system, type] of [['Keystone', 'postgres'], ['Aurora Cloud', 'snowflake'], ['Lumen', 'sql_server']] as const) {
    await expect(places.getByRole('row').filter({ hasText: system }).locator('svg.ui-connector-icon')).toHaveAttribute('data-connector-type', type);
    await expect(page.locator('.id-path li').filter({ hasText: system }).locator('svg.ui-connector-icon')).toHaveAttribute('data-connector-type', type);
  }
  await capture(page, 'id-trace');
});

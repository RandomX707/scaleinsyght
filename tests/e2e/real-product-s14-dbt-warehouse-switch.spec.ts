import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { createTenant } from '../../scripts/tenant-create.js';
import { activateAndWait } from '../support/e2e-profile.js';

// S14 (decision 89): a dbt project imported against the PostgreSQL testbed moves to another warehouse connection from the
// Manage panel, with no re-upload. The new warehouse is a second connection to the testbed database ("Harbor copy"), so its
// profile replays recorded description requests: a different database's would need a live model call (decision 69). It
// holds the project's four public sources and, like the first, no billing.claims. Checked against testbed/lineage-truth.json: every source the new warehouse has is relinked to it, declared and
// never verified; billing.claims stays an open gap; the steps the stored import cannot rebuild (column lineage and
// model-to-model steps, read from compiled SQL) are named, never guessed; nothing still points at the old warehouse.
config({ path: '.env' });
const migrateUrl = () => { const value = process.env.DATABASE_URL_MIGRATE; if (!value) throw new Error('DATABASE_URL_MIGRATE is required for the warehouse-switch walkthrough.'); const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString(); };
const adminPool = new Pool({ connectionString: migrateUrl() });
const testbed = new URL(process.env.DATABASE_URL_TESTBED ?? '');
if (!testbed.hostname) throw new Error('The PostgreSQL testbed (DATABASE_URL_TESTBED) is required.');
type Truth = { dbt: { models: Record<string, { declaredReads: string[] }>; gaps: Array<{ asset: string; reasonIncludes: string }> } };
const truth = JSON.parse(readFileSync('testbed/lineage-truth.json', 'utf8')) as Truth;
const models = Object.keys(truth.dbt.models);
const target = 'testbed/dbt/target';
type Graph = { datasets: Array<{ assetId: string; name: string; sourceId: string }>; tableEdges: Array<{ from: string; to: string; method: string; verification: string; collectors: string[] }>; gaps: Array<{ assetId: string; reason: string }> };

const credential = (url: URL) => ({ host: url.hostname, port: Number(url.port || 5432), database: decodeURIComponent(url.pathname.slice(1)), username: decodeURIComponent(url.username), password: decodeURIComponent(url.password), sslMode: 'disable' });
async function connect(page: Page, displayName: string, url: URL): Promise<string> {
  const draft = await page.request.post('/api/connections', { data: { connectorType: 'postgres', displayName, credential: credential(url) } }); expect(draft.status()).toBe(201);
  const { connectionId } = await draft.json() as { connectionId: string };
  expect((await page.request.post(`/api/connections/${connectionId}/test`)).ok()).toBeTruthy();
  await activateAndWait(page, connectionId);
  return connectionId;
}
/** The dbt project's table links: each into one of its models, by the name of the dataset it comes from and its source. */
async function dbtLinks(page: Page) {
  const graph = await (await page.request.get('/api/lineage/graph')).json() as Graph;
  const byId = new Map(graph.datasets.map((dataset) => [dataset.assetId, dataset]));
  const links = graph.tableEdges.filter((edge) => models.includes(byId.get(edge.to)?.name ?? ''))
    .map((edge) => ({ from: byId.get(edge.from)!.name, fromSource: byId.get(edge.from)!.sourceId, to: byId.get(edge.to)!.name, method: edge.method, verification: edge.verification }));
  const gaps = graph.gaps.map((gap) => ({ asset: byId.get(gap.assetId)?.name ?? gap.assetId, reason: gap.reason }));
  return { links, gaps };
}

test('s14_dbt_warehouse_switch_relinks_from_the_stored_import_and_keeps_missing_sources_as_gaps', async ({ page }) => {
  test.setTimeout(300_000);
  const tenantId = `dbt-switch-${randomUUID()}`; const email = `analyst@${tenantId}.test.invalid`; const password = 'warehouse-switch-walkthrough-2026';
  await createTenant(adminPool, { tenantId, name: 'Warehouse switch workspace', displayName: 'Test Analyst', email, password });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/login?tenant=${tenantId}`); await page.getByLabel('Email').fill(email); await page.getByLabel('Password').fill(password); await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^Good (morning|afternoon|evening), Test Analyst$/ })).toBeVisible();
  const oldWarehouse = await connect(page, 'PostgreSQL testbed', testbed);
  const newWarehouse = await connect(page, 'Harbor copy', testbed);

  // The dbt project, imported once against the PostgreSQL testbed.
  await page.goto('/connectors');
  await page.locator('.page-heading').getByRole('button', { name: /Add connector/ }).click();
  await page.getByLabel('Source type').selectOption('dbt');
  await page.getByLabel('Connection name').fill('Hospital dbt project');
  await page.getByLabel('Warehouse connection').selectOption({ label: 'PostgreSQL testbed' });
  await page.getByLabel('manifest.json').setInputFiles(`${target}/manifest.json`);
  await page.getByLabel('catalog.json').setInputFiles(`${target}/catalog.json`);
  await page.getByRole('button', { name: 'Upload and import' }).click();
  await expect(page.getByRole('heading', { name: 'dbt project imported' })).toBeVisible();
  await page.getByRole('button', { name: 'Close dialog' }).click();
  // Truth: each model's sources (public.*) come from the old warehouse; billing.claims is the project's one gap.
  const sourceReads = (model: string) => truth.dbt.models[model]!.declaredReads.filter((name) => !models.includes(name));
  const before = await dbtLinks(page);
  for (const model of models) for (const name of sourceReads(model)) expect(before.links).toContainEqual(expect.objectContaining({ from: name, fromSource: oldWarehouse, to: model, method: 'declared' }));

  // Manage → Warehouse: no files, one choice, one confirmation.
  await page.locator('.connector-card').filter({ has: page.getByRole('heading', { name: 'Hospital dbt project' }) }).getByRole('button', { name: 'Manage' }).click();
  const panel = page.getByRole('dialog', { name: 'Manage Hospital dbt project' });
  const section = panel.getByRole('region', { name: 'Warehouse' });
  await expect(section).toContainText('Built on PostgreSQL testbed.');
  await expect(section.getByLabel('manifest.json')).toHaveCount(0);
  await section.getByLabel('New warehouse').selectOption({ label: 'Harbor copy' });
  await section.getByRole('button', { name: 'Change warehouse' }).click();
  const status = panel.getByRole('status').filter({ hasText: 'Now built on Harbor copy.' });
  await expect(status).toBeVisible();
  // The read-only login cannot see the analytics schema (scripts/testbed-dbt.ts), so the models are the project's own
  // assets. A model that reads a warehouse source had column lineage from it, read from compiled SQL, which the stored
  // import cannot rebuild: it gets a gap. One that reads only other models (mart_order_claims) lost nothing.
  const readsTheWarehouse = models.filter((model) => sourceReads(model).length > 0);
  const manifestGaps = (await dbtLinks(page)).gaps.filter((gap) => gap.reason.startsWith('Column lineage and steps from other models')).map((gap) => gap.asset).sort();
  expect(manifestGaps).toEqual([...readsTheWarehouse].sort());
  await expect(status).toHaveText(
    `Now built on Harbor copy. Lineage against the previous warehouse is kept as history. 1 source wasn't found in the new warehouse; it stays a gap until the warehouse has it. Column lineage for ${readsTheWarehouse.length} models needs a manifest built for Harbor copy.`);
  await expect(section).toContainText('Built on Harbor copy.');
  await status.scrollIntoViewIfNeeded(); await panel.screenshot({ path: 'docs/acceptance/s14/warehouse-changed.png', animations: 'disabled' });
  await panel.getByRole('button', { name: 'Close dialog' }).click();
  const card = page.locator('.connector-card').filter({ has: page.getByRole('heading', { name: 'Hospital dbt project' }) });
  await expect(card).toContainText('1 source wasn’t found in the new warehouse.');
  await expect(card).toContainText(`Column lineage for ${readsTheWarehouse.length} models needs a manifest built for it.`);
  await expect(card.getByRole('button', { name: 'Upload a manifest built for it' })).toBeVisible();
  await card.screenshot({ path: 'docs/acceptance/s14/card.png', animations: 'disabled' });

  // The graph: every source the new warehouse has is linked from it, declared and unverified; none from the old one.
  const after = await dbtLinks(page);
  const expected = models.flatMap((model) => sourceReads(model).map((name) => ({ from: name, fromSource: newWarehouse, to: model, method: 'declared', verification: 'unverified' })));
  expect(after.links.filter((link) => link.fromSource === newWarehouse).sort((a, b) => `${a.to}${a.from}`.localeCompare(`${b.to}${b.from}`)))
    .toEqual(expected.sort((a, b) => `${a.to}${a.from}`.localeCompare(`${b.to}${b.from}`)));
  expect(after.links.filter((link) => link.fromSource === oldWarehouse)).toEqual([]);
  // Steps between the project's own models do not touch a warehouse, so they stay as they were.
  const modelSteps = (links: typeof after.links) => links.filter((link) => models.includes(link.from)).map((link) => `${link.from} -> ${link.to} ${link.method}`).sort();
  expect(modelSteps(after.links)).toEqual(modelSteps(before.links));
  expect(after.links.some((link) => link.from === 'analytics.stg_orders' && link.to === 'analytics.mart_order_claims')).toBe(true);
  // billing.claims is in neither warehouse: still an open gap, never a link.
  expect(after.gaps).toContainEqual(expect.objectContaining({ asset: 'analytics.mart_order_claims', reason: expect.stringContaining('billing.claims') }));
  expect(after.links.filter((link) => link.from === 'billing.claims')).toEqual([]);
});

import { expect, test, type Locator, type Page } from '@playwright/test';
import { signInToTestWorkspace } from '../support/e2e-auth.js';

// Decision 82 on Lineage: every system node in the connections map, and the source headers and dataset nodes of the
// detailed graph, show the connector type's icon without moving edges, colours or interactions. The graph is stubbed
// with fictional names (a controlled fixture: this proves rendering, not live connector behaviour).
test.use({ viewport: { width: 1440, height: 900 } });
const id = (n: number) => `00000000-0000-4000-9100-${String(n).padStart(12, '0')}`;
const LONG = 'Riverside Meridian Keystone operational replica';

async function stubbedLineage(page: Page) {
  await signInToTestWorkspace(page, 'phase3-lineage@synthetic.example');
  const datasets: Array<Record<string, unknown>> = []; const tableEdges: Array<Record<string, unknown>> = []; let next = 1;
  const asset = (sourceId: string, sourceName: string, connectorType: string, name: string, objectType = 'table') => { const assetId = id(next++); datasets.push({ assetId, name, sourceId, sourceName, connectorType, objectType }); return assetId; };
  const link = (from: string, to: string, method: string, extra: Record<string, unknown> = {}) => tableEdges.push({ relationshipId: id(next++), from, to, methods: [method], method, reviewStatus: 'unreviewed', verification: 'unverified', evidenceIds: [], ...extra });
  const patients = asset('s-keystone', LONG, 'postgres', 'public.patients_with_a_very_long_operational_table_name');
  const raw = asset('s-aurora', 'Aurora Cloud', 'snowflake', 'RAW.PATIENTS');
  const stg = asset('s-dbt', 'Hospital dbt', 'dbt', 'analytics.stg_patients');
  const report = asset('s-tableau', 'Ward reports', 'tableau', 'Census by ward', 'report');
  link(patients, raw, 'inferred', { transformation: 'probable_copy', collectors: ['probable-copy-v1'], probableCopy: { direction: 'operational_to_warehouse' }, explanations: ['Probable copy.'] });
  link(patients, stg, 'declared'); link(stg, report, 'declared');
  const gaps = [{ gapId: id(next++), assetId: report, reason: 'One worksheet reads a field no connected source holds.' }];
  await page.route('**/api/lineage/graph', (route) => route.fulfill({ json: { datasets, fields: [], tableEdges, columnEdges: [], gaps } }));
  await page.goto('/lineage');
  return { patients, raw, stg, report };
}
const box = async (locator: Locator) => (await locator.boundingBox())!;
/** The icon ends before the text starts, and the text ends inside its box (with the given right edge). */
async function noOverlap(icon: Locator, text: Locator, right: number) {
  const i = await box(icon); const t = await box(text);
  expect(i.x + i.width).toBeLessThanOrEqual(t.x + 0.5);
  expect(t.x + t.width).toBeLessThanOrEqual(right + 0.5);
}

test('lineage_systems_map_shows_each_connection_type_icon_without_overlap', async ({ page }) => {
  await stubbedLineage(page);
  const map = page.getByRole('figure', { name: 'Connections map' });
  const expected = { 's-keystone': 'postgres', 's-aurora': 'snowflake', 's-dbt': 'dbt', 's-tableau': 'tableau' } as const;
  await expect(map.locator('[data-system]')).toHaveCount(4);
  for (const [system, type] of Object.entries(expected)) {
    const node = map.locator(`[data-system="${system}"]`);
    await expect(node.locator('svg.ui-connector-icon')).toHaveAttribute('data-connector-type', type);
    // A 28 px logo centred on the left; the name and the type line both start after it and stay inside the box.
    const frame = await box(node.locator('rect').first()); const logoBox = await box(node.locator('svg.ui-connector-icon'));
    expect(logoBox).toMatchObject({ width: 28, height: 28 });
    expect(logoBox.y).toBeGreaterThanOrEqual(frame.y); expect(logoBox.y + logoBox.height).toBeLessThanOrEqual(frame.y + frame.height);
    await noOverlap(node.locator('svg.ui-connector-icon'), node.locator('.lineage-map-name'), frame.x + frame.width - 8);
    await noOverlap(node.locator('svg.ui-connector-icon'), node.locator('.lineage-map-type'), frame.x + frame.width - 8);
  }
  // PostgreSQL to Snowflake: two distinct icons.
  const pg = await map.locator('[data-system="s-keystone"] svg.ui-connector-icon').innerHTML();
  expect(await map.locator('[data-system="s-aurora"] svg.ui-connector-icon').innerHTML()).not.toBe(pg);
  // The long name is cut, and still available in full.
  const longName = map.locator('[data-system="s-keystone"] .lineage-map-name');
  await expect(longName).toContainText('…');
  await expect(longName.locator('title')).toHaveText(LONG);
  await expect(map.locator('[data-system="s-keystone"]')).toHaveAttribute('aria-label', new RegExp(`^${LONG}, PostgreSQL:`));
  // Evidence styles and arrows unchanged: the copy is dashed amber, declared links solid green with an arrow.
  const copy = map.locator('[data-pair="flow:s-keystone:s-aurora"] .lineage-map-line');
  await expect(copy).toHaveAttribute('stroke', '#CA8A04'); await expect(copy).toHaveAttribute('stroke-dasharray', '7 5');
  const declared = map.locator('[data-pair="flow:s-keystone:s-dbt"] .lineage-map-line');
  await expect(declared).toHaveAttribute('stroke', '#15803D'); await expect(declared).toHaveAttribute('marker-end', 'url(#map-arrow-declared)');
  // Interactions unchanged: a system scopes the graph and clears again.
  await map.locator('[data-system="s-aurora"]').click();
  await expect(map.locator('[data-system="s-aurora"]')).toHaveAttribute('aria-pressed', 'true');
  await map.locator('[data-system="s-aurora"]').click();
  await expect(map.locator('[data-system="s-aurora"]')).toHaveAttribute('aria-pressed', 'false');
});

test('lineage_detailed_graph_headers_and_nodes_show_the_type_icon_without_overlap', async ({ page }) => {
  await stubbedLineage(page);
  // Source headers: one per connection in its lane, each with its icon before the title.
  const headers = page.locator('text.gh');
  await expect(headers).toHaveCount(4);
  for (const [title, type] of [[`${LONG} · PostgreSQL`, 'postgres'], ['Aurora Cloud · Snowflake', 'snowflake'], ['Hospital dbt · dbt', 'dbt'], ['Ward reports · Tableau', 'tableau']] as const) {
    const header = page.locator('g.lineage-group-head').filter({ has: page.locator('text.gh', { hasText: title.slice(0, 20) }) });
    await expect(header.locator('svg.ui-connector-icon')).toHaveAttribute('data-connector-type', type);
    expect(await box(header.locator('svg.ui-connector-icon'))).toMatchObject({ width: 18, height: 18 });
    const i = await box(header.locator('svg.ui-connector-icon')); const t = await box(header.locator('text.gh'));
    expect(i.x + i.width).toBeLessThanOrEqual(t.x + 0.5);
    // Only a cut header carries a tooltip with the full name (an uncut one reads exactly as before).
    if (title.startsWith(LONG)) { await expect(header.locator('text.gh')).toContainText('…'); await expect(header.locator(':scope > title')).toHaveText(title); }
    else { await expect(header.locator('text.gh')).toHaveText(title); await expect(header.locator(':scope > title')).toHaveCount(0); }
  }
  // Headers in neighbouring lanes never overlap (a long connection name is cut to its lane).
  const placed = await Promise.all((await headers.all()).map(async (header) => box(header)));
  for (const a of placed) for (const b of placed) if (a !== b && Math.abs(a.y - b.y) < a.height) expect(a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5).toBe(true);
  // Dataset nodes: icon after the chevron, the name after the icon and before the type label, inside the box.
  for (const [name, type] of [['RAW.PATIENTS', 'snowflake'], ['analytics.stg_patients', 'dbt'], ['public.patients_with', 'postgres'], ['Census by ward', 'tableau']] as const) {
    const node = page.locator('g.lnode2').filter({ has: page.locator('text.nl', { hasText: name }) });
    await expect(node.locator('svg.ui-connector-icon')).toHaveAttribute('data-connector-type', type);
    const rect = await box(node.locator('rect').first());
    const meta = node.locator('text.nm');
    const right = (await meta.count()) ? (await box(meta)).x - 4 : rect.x + rect.width - 6;
    await noOverlap(node.locator('svg.ui-connector-icon'), node.locator('text.nl'), right);
  }
  // Interactions unchanged: a table is still a button that shows its columns.
  const table = page.getByRole('button', { name: /RAW\.PATIENTS, show columns/ });
  await expect(table).toBeVisible();
  await page.screenshot({ path: 'docs/acceptance/connector-icons/lineage-map.png', animations: 'disabled' });
  await page.locator('text.gh').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'docs/acceptance/connector-icons/lineage-graph.png', animations: 'disabled' });
});

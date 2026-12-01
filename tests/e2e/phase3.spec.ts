import { expect, test } from '@playwright/test';
import { signInToTestWorkspace } from '../support/e2e-auth.js';

test('empty_lineage_and_bi_reports_offer_source_setup_without_fixture_controls', async ({ page }) => {
  await signInToTestWorkspace(page, 'phase3-lineage@synthetic.example');
  await page.getByRole('link', { name: /Lineage/ }).click();
  await expect(page.getByRole('heading', { name: 'Lineage', exact: true })).toBeVisible();
  await expect(page.getByText('No lineage to show yet')).toBeVisible();
  // Only the Lineage and ID trace tabs, as in the prototype. Column lineage is in the Lineage tab, impact is in its
  // detail panel, and the ER explorer opens from a connector card or the Profile page.
  await expect(page.getByRole('navigation', { name: 'Lineage workspace views' }).getByRole('link')).toHaveText(['Lineage', 'ID trace']);
  for (const old of ['/lineage/columns', '/lineage/compare', '/lineage/impact/00000000-0000-0000-0000-000000000000']) {
    await page.goto(old); await expect(page.getByRole('heading', { name: 'Lineage', exact: true })).toBeVisible();
  }
  await page.goto('/lineage');
  await expect(page.getByRole('button', { name: /synthetic|fixture|golden/i })).toHaveCount(0);

  const idTraceLink = page.getByRole('link', { name: 'ID trace' });
  await idTraceLink.focus();
  await expect(idTraceLink).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'ID trace' })).toBeVisible();
  await expect(page.getByRole('heading',{name:'No identifier fields yet'})).toBeVisible();

  // BI reports stays its own page in the sidebar, without the lineage tabs.
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'BI reports' }).click();
  await expect(page.getByRole('heading', { name: 'BI reports' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Lineage workspace views' })).toHaveCount(0);
  await expect(page.getByText('No reports connected')).toBeVisible();
});

test('empty_graph_does_not_offer_canned_inferred_assertions', async ({ page }) => {
  await signInToTestWorkspace(page, 'phase3-review@synthetic.example');
  await page.getByRole('link', { name: /Lineage/ }).click();
  await expect(page.getByRole('heading', { name: 'Lineage', exact: true })).toBeVisible();
  await expect(page.locator('.lineage-edges')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Accept assertion' })).toHaveCount(0);
  const response = await page.evaluate(async () => fetch('/api/lineage/assets').then(result => result.json()) as Promise<{ assets: unknown[] }>);
  expect(response.assets).toEqual([]);
});

test('probable_copy_with_direction_unknown_is_drawn_without_an_arrowhead_as_same_data_in_both', async ({ page }) => {
  // Decision 76: two operational sources holding the same data (the testbed's PostgreSQL and SQL Server twins).
  await signInToTestWorkspace(page, 'phase3-lineage@synthetic.example');
  const pg = '00000000-0000-4000-8000-0000000000b1'; const ms = '00000000-0000-4000-8000-0000000000b2';
  const explanation = 'Probable copy (same data in both; direction unknown): same table name, the same 6 columns with compatible types, and row counts that agree (500 in Keystone, 500 in Lumen). These columns differ: created_at null rate 0% vs 2.4%. Not compared (tagged sensitive, so no statistics are collected): phone.';
  await page.route('**/api/lineage/graph', (route) => route.fulfill({ json: { datasets: [
    { assetId: pg, name: 'public.patients', sourceId: 'c1', sourceName: 'Keystone', connectorType: 'postgres', objectType: 'table' },
    { assetId: ms, name: 'dbo.patients', sourceId: 'c2', sourceName: 'Lumen', connectorType: 'sql_server', objectType: 'table' }], fields: [], columnEdges: [], gaps: [],
    tableEdges: [{ relationshipId: '00000000-0000-4000-8000-0000000000b3', from: pg, to: ms, methods: ['inferred'], method: 'inferred', reviewStatus: 'unreviewed', verification: 'unverified', evidenceCount: 1,
      explanations: [explanation], transformation: 'probable_copy', collectors: ['probable-copy-v1'], probableCopy: { direction: 'unknown' } }] } }));
  await page.goto('/lineage');
  const drawn = page.locator('[data-probable-copy="true"]');
  await expect(drawn).toHaveAttribute('aria-label', 'public.patients and dbo.patients, probable copy, same data in both');
  await expect(drawn.locator('path').nth(1)).not.toHaveAttribute('marker-end', /.+/);
  await expect(drawn.locator('> title')).toHaveText('public.patients ↔ dbo.patients: probable copy, same data in both'); // on hover, not on the canvas
  await drawn.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('.lineage-detail h2')).toHaveText('public.patients ↔ dbo.patients');
  await expect(page.getByText('Same data in both. Direction unknown', { exact: false })).toBeVisible();
  await expect(page.getByText('These columns differ: created_at null rate 0% vs 2.4%.', { exact: false })).toBeVisible();
});

test('lineage_systems_map_scopes_the_graph_and_groups_272_probable_copies', async ({ page }) => {
  // The Lineage tab with many connections (UI only): a systems map on top; clicking a system or a pair scopes the
  // detailed graph; links between the same two systems are grouped from ten on and expand on click. The API's answer is
  // stubbed with fictional names; the counts mirror 4284 (272 probable copies from a PostgreSQL source to Snowflake).
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInToTestWorkspace(page, 'phase3-lineage@synthetic.example');
  const id = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
  const datasets: Array<Record<string, unknown>> = []; const fields: Array<Record<string, unknown>> = []; const tableEdges: Array<Record<string, unknown>> = []; const columnEdges: Array<Record<string, unknown>> = [];
  let next = 1; const asset = (sourceId: string, sourceName: string, connectorType: string, name: string, objectType = 'table') => { const assetId = id(next++); datasets.push({ assetId, name, sourceId, sourceName, connectorType, objectType }); return assetId; };
  const field = (datasetId: string, name: string) => { const assetId = id(next++); fields.push({ assetId, datasetId, name, dataType: 'numeric' }); return assetId; };
  const link = (list: Array<Record<string, unknown>>, from: string, to: string, method: string, extra: Record<string, unknown> = {}) => list.push({ relationshipId: id(next++), from, to, methods: [method], method, reviewStatus: 'unreviewed', verification: 'unverified', evidenceCount: 1, explanations: [`${method} link`], transformation: null, collectors: ['test-v1'], probableCopy: null, ...extra });
  const copy = (direction: string) => ({ transformation: 'probable_copy', collectors: ['probable-copy-v1'], probableCopy: { direction }, explanations: ['Probable copy: same table name, the same columns with compatible types, and row counts that agree.'] });
  for (let n = 0; n < 272; n++) {
    const from = asset('s-keystone', 'Keystone', 'postgres', `public.t${String(n).padStart(3, '0')}`); const to = asset('s-aurora', 'Aurora Cloud', 'snowflake', `RAW.T${String(n).padStart(3, '0')}`);
    link(tableEdges, from, to, 'inferred', copy('operational_to_warehouse'));
  }
  for (const name of ['departments', 'providers', 'patients', 'encounters', 'visits']) link(tableEdges, asset('s-keystone', 'Keystone', 'postgres', `public.${name}`), asset('s-lumen', 'Lumen', 'sql_server', `dbo.${name}`), 'inferred', copy('unknown'));
  const orders = asset('s-keystone', 'Keystone', 'postgres', 'public.orders'); const view = asset('s-keystone', 'Keystone', 'postgres', 'public.v_orders', 'view');
  const stg = asset('s-dbt', 'Hospital dbt', 'dbt', 'analytics.stg_orders'); const mart = asset('s-dbt', 'Hospital dbt', 'dbt', 'analytics.mart_orders');
  link(tableEdges, orders, view, 'parsed'); link(tableEdges, orders, stg, 'declared'); link(tableEdges, stg, mart, 'declared');
  const amount = field(orders, 'amount'); const stgAmount = field(stg, 'amount'); const martAmount = field(mart, 'amount');
  link(columnEdges, amount, stgAmount, 'parsed'); link(columnEdges, stgAmount, martAmount, 'parsed');
  const gaps = [{ gapId: id(next++), assetId: mart, reason: 'The source of analytics.mart_orders.region is not visible to any connected source.' }];
  await page.route('**/api/lineage/graph', (route) => route.fulfill({ json: { datasets, fields, tableEdges, columnEdges, gaps } }));
  await page.goto('/lineage');

  // The map: one node per connection, one arrow per pair, labelled by evidence.
  const map = page.getByRole('figure', { name: 'Connections map' });
  await expect(map.locator('[data-system]')).toHaveCount(4);
  const copies = map.locator('[data-pair="flow:s-keystone:s-aurora"]');
  await expect(copies).toHaveAttribute('aria-label', 'Keystone to Aurora Cloud: 272 probable copies');
  await expect(copies.locator('.lineage-map-line')).toHaveAttribute('stroke-dasharray', '7 5'); // dashed amber, never solid
  await expect(copies.locator('.lineage-map-line')).toHaveAttribute('stroke', '#CA8A04');
  await expect(copies.locator('.lineage-map-line')).toHaveAttribute('marker-end', /map-arrow-copy/);
  const twins = map.locator('[data-same-data="true"]');
  await expect(twins).toHaveAttribute('aria-label', /^(Keystone and Lumen|Lumen and Keystone): same data in both · 5$/);
  await expect(twins.locator('.lineage-map-line')).not.toHaveAttribute('marker-end', /.+/);
  await expect(map.locator('[data-pair="flow:s-keystone:s-dbt"]')).toHaveAttribute('aria-label', 'Keystone to Hospital dbt: 1 declared');
  await expect(map.locator('[data-system="s-dbt"]')).toHaveAttribute('aria-label', /1 declared inside, 1 missing link$/); // the gap stays visible
  await page.screenshot({ path: 'docs/acceptance/lineage-map/systems-map.png' });
  // Tiles: links counted by evidence, as on the filter chips; "nothing reads these yet" is neutral, not red.
  await expect(page.locator('.lineage-tiles div').filter({ hasText: 'declared or parsed' }).locator('span')).toHaveText('links: 3 declared or parsed, 277 inferred');
  await expect(page.locator('.lineage-tile-neutral span')).toHaveText('nothing reads these yet');
  expect(await page.locator('.lineage-tile-neutral b').evaluate((element) => getComputedStyle(element).color)).toBe('rgb(100, 116, 139)');
  await expect(page.getByText('unused', { exact: true })).toHaveCount(0);

  // No label on top of a box or a heading, in the map or in the detailed graph.
  const overlaps = await page.evaluate(() => {
    const boxes = (selector: string) => [...document.querySelectorAll(selector)].map((element) => element.getBoundingClientRect());
    const hit = (a: DOMRect, b: DOMRect) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    const found: string[] = [];
    for (const label of document.querySelectorAll('.lineage-map-label, .lineage-map-missing')) for (const box of boxes('.lineage-map-node rect')) if (hit(label.getBoundingClientRect(), box)) found.push(`map: ${label.textContent}`);
    const mapLabels = [...document.querySelectorAll('.lineage-map-label, .lineage-map-missing')];
    mapLabels.forEach((label, index) => mapLabels.slice(index + 1).forEach((other) => { if (hit(label.getBoundingClientRect(), other.getBoundingClientRect())) found.push(`map: ${label.textContent} / ${other.textContent}`); }));
    const graphLabels = [...document.querySelectorAll('svg.lgraph text')].filter((element) => !element.closest('g.lnode2'));
    for (const label of graphLabels) for (const box of boxes('svg.lgraph g.lnode2 rect')) if (hit(label.getBoundingClientRect(), box)) found.push(`graph: ${label.textContent}`);
    return found;
  });
  expect(overlaps).toEqual([]);

  // "Same data in both" twins sit side by side at the same level (same row, the partner's column headed "· same data"),
  // joined by an undirected line; never one "built from" the other.
  await expect(page.locator('svg.lgraph text.lh')).toContainText(['Source tables', 'Source tables · same data']);
  for (const name of ['departments', 'patients']) {
    const box = (qualified: string) => page.locator('svg.lgraph g.lnode2').filter({ has: page.getByRole('button', { name: `${qualified}, show columns` }) }).locator('rect').first();
    const [left, right] = [box(`public.${name}`), box(`dbo.${name}`)];
    expect(await right.getAttribute('y')).toBe(await left.getAttribute('y'));
    expect(Number(await right.getAttribute('x')) - Number(await left.getAttribute('x'))).toBe(300);
  }
  await expect(page.locator('svg.lgraph [data-probable-copy="true"] path[marker-end]')).toHaveCount(0);

  // Clicking an arrow filters the detailed graph to exactly its two systems (its grouped links open).
  await copies.click();
  await expect(page.getByRole('status').filter({ hasText: 'Showing' })).toHaveText(/^Showing Keystone to Aurora Cloud: 544 of 558 tables and views\./);
  expect([...new Set(await page.locator('svg.lgraph text.gh').allTextContents())].sort()).toEqual(['Aurora Cloud · Snowflake', 'Keystone · PostgreSQL']);
  await expect(page.locator('svg.lgraph [data-probable-copy="true"]')).toHaveCount(272);
  await map.getByRole('button', { name: 'Show everything' }).click();

  // The 272 copies are one grouped row, not 544 boxes; expanding draws them.
  const graph = page.locator('svg.lgraph');
  await expect(graph.locator('[data-probable-copy="true"]')).toHaveCount(5); // only the five twins, under the grouping threshold
  const group = page.getByRole('button', { name: /Keystone → Aurora Cloud · 272 probable copies/ });
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await group.click();
  await expect(graph.locator('[data-probable-copy="true"]')).toHaveCount(277);
  await expect(graph.locator('[data-probable-copy="true"] path[stroke="#15803D"]')).toHaveCount(0); // never drawn as declared or verified
  await group.click();
  await expect(graph.locator('[data-probable-copy="true"]')).toHaveCount(5);

  // A pair scopes the graph to it; Show everything clears it.
  await twins.click();
  await expect(page.getByRole('status').filter({ hasText: 'Showing' })).toHaveText(/^Showing (Keystone and Lumen|Lumen and Keystone): 10 of 558 tables and views\./);
  await expect(graph.locator('[data-probable-copy="true"]')).toHaveCount(5);
  await map.getByRole('button', { name: 'Show everything' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Showing' })).toHaveCount(0);

  // A system scopes the graph to its links; the dbt gap is still drawn.
  await map.locator('[data-system="s-dbt"]').click();
  await expect(page.getByRole('status').filter({ hasText: 'Showing' })).toHaveText(/^Showing Hospital dbt: 2 of 558 tables and views\./);
  await expect(graph.locator('text.gh')).toHaveText(['Hospital dbt · dbt', 'Hospital dbt · dbt']); // only that system's tables
  await expect(graph.locator('path[stroke="#B91C1C"]')).toHaveCount(1);

  // Find jumps to the matching system and shows the table even inside the grouped copies.
  await page.getByLabel('Find a table').fill('RAW.T271'); await page.getByRole('button', { name: 'Find', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Showing' })).toHaveText(/^Showing Aurora Cloud:/);
  await expect(graph.getByRole('button', { name: 'RAW.T271, show columns' })).toBeVisible();

  // Column tracing works across the whole graph.
  await page.getByRole('button', { name: /^Trace / }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Showing' })).toHaveCount(0);
  await expect(page.locator('.lineage-detail')).toContainText('analytics.mart_orders.amount');
  await expect(page.locator('.lineage-detail')).toContainText('public.orders.amount');
});

test('probable_copy_is_a_dashed_amber_link_that_anyone_can_flip_or_reject', async ({ page }) => {
  // Decision 76. The API's answers are stubbed here; inference, flip and reject are proved against PostgreSQL in
  // tests/contracts/c6_probable_copies_are_inferred_unverified_and_reviewable.
  await signInToTestWorkspace(page, 'phase3-lineage@synthetic.example');
  const pg = '00000000-0000-4000-8000-0000000000a1'; const sf = '00000000-0000-4000-8000-0000000000a2'; const link = '00000000-0000-4000-8000-0000000000a3';
  const edge = (from: string, to: string, direction: string) => ({ relationshipId: link, from, to, methods: ['inferred'], method: 'inferred', reviewStatus: 'unreviewed', verification: 'unverified', evidenceCount: 1,
    explanations: ['Probable copy: same table name, the same 2 columns with compatible types, and row counts that agree (1,000 in Keystone, 1,003 in Aurora Cloud).'], transformation: 'probable_copy', collectors: ['probable-copy-v1'], probableCopy: { direction } });
  let tableEdges = [edge(pg, sf, 'operational_to_warehouse')];
  const actions: string[] = [];
  await page.route('**/api/lineage/graph', (route) => route.fulfill({ json: { datasets: [
    { assetId: pg, name: 'public.patients', sourceId: 'c1', sourceName: 'Keystone', connectorType: 'postgres', objectType: 'table' },
    { assetId: sf, name: 'RAW.PATIENTS', sourceId: 'c2', sourceName: 'Aurora Cloud', connectorType: 'snowflake', objectType: 'table' }], fields: [], tableEdges, columnEdges: [], gaps: [] } }));
  await page.route(`**/api/lineage/probable-copies/${link}/*`, async (route) => {
    const action = route.request().url().split('/').pop()!; actions.push(action);
    tableEdges = action === 'flip' ? [edge(sf, pg, 'set_by_person')] : [];
    await route.fulfill({ json: { ok: true, relationshipId: action === 'flip' ? link : null } });
  });
  await page.goto('/lineage');
  const drawn = page.locator('[data-probable-copy="true"]');
  await expect(drawn).toHaveAttribute('aria-label', 'public.patients to RAW.PATIENTS, probable copy');
  // Dashed amber: the inferred evidence colour, drawn without any approval.
  await expect(drawn.locator('path').nth(1)).toHaveAttribute('stroke', '#CA8A04');
  await expect(drawn.locator('path').nth(1)).toHaveAttribute('stroke-dasharray', '7 5');
  await drawn.focus(); await page.keyboard.press('Enter'); // the link is keyboard reachable; its centre point is not on the line
  await expect(page.locator('.lineage-detail').getByText('Probable copy', { exact: true })).toBeVisible();
  await expect(page.getByText('Direction: from the operational database to the warehouse (the default).', { exact: false })).toBeVisible();
  await expect(page.getByText('Not verified by a run yet')).toBeVisible();
  await page.getByRole('button', { name: 'Flip direction' }).click();
  await expect(page.locator('[data-probable-copy="true"]')).toHaveAttribute('aria-label', 'RAW.PATIENTS to public.patients, probable copy');
  await expect(page.getByText('Direction: set by a person.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Reject' }).click();
  await expect(page.locator('[data-probable-copy="true"]')).toHaveCount(0);
  expect(actions).toEqual(['flip', 'reject']);
});

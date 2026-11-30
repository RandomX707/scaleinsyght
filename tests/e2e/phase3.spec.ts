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
  await expect(drawn.locator('text.ledge-label')).toHaveText('same data in both');
  await drawn.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('.lineage-detail h2')).toHaveText('public.patients ↔ dbo.patients');
  await expect(page.getByText('Same data in both. Direction unknown', { exact: false })).toBeVisible();
  await expect(page.getByText('These columns differ: created_at null rate 0% vs 2.4%.', { exact: false })).toBeVisible();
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

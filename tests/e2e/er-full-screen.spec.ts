import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { signInToTestWorkspace } from '../support/e2e-auth.js';

// The full-screen ER view (2 Dec 2026). The large source has the shape of a 273-table source on 4284 (test_emr): its
// tables, column counts and links by index, with no names (tests/fixtures/er-large-shape.json); names here are
// fictional. The API is stubbed (a controlled fixture: this proves the view, not the profiler).
const shape = JSON.parse(readFileSync('tests/fixtures/er-large-shape.json', 'utf8')) as { tables: Array<[number, number]>; links: Array<[number, number, number, number | null, number]> };
const LARGE = '00000000-0000-4000-8000-00000000e272'; const SMALL = '00000000-0000-4000-8000-00000000e005';
const large = {
  tables: shape.tables.map(([columns, view], index) => ({ name: `keystone.table_${String(index).padStart(3, '0')}`, objectType: view ? 'view' : 'table', columns })),
  links: shape.links.map(([from, to, inferred, confidence, low], index) => ({ id: `l${index}`, fromTable: `keystone.table_${String(from).padStart(3, '0')}`, toTable: `keystone.table_${String(to).padStart(3, '0')}`,
    fromColumn: `keystone.table_${String(from).padStart(3, '0')}.ref_${index}`, toColumn: `keystone.table_${String(to).padStart(3, '0')}.id`, evidence: inferred ? 'inferred' : 'declared', confidence, lowConfidence: Boolean(low), explanation: 'Matching values' })),
};
const small = {
  tables: ['patients', 'encounters', 'orders', 'departments', 'providers'].map((name) => ({ name: `keystone.${name}`, objectType: 'table', columns: 6 })),
  links: [['encounters', 'patients'], ['orders', 'encounters'], ['encounters', 'departments'], ['encounters', 'providers']].map(([from, to], index) => ({ id: `s${index}`, fromTable: `keystone.${from}`, toTable: `keystone.${to}`,
    fromColumn: `keystone.${from}.${to!.slice(0, -1)}_id`, toColumn: `keystone.${to}.id`, evidence: index === 3 ? 'inferred' : 'declared', confidence: index === 3 ? 0.96 : null, lowConfidence: false, explanation: null })),
};

async function open(page: Page, connection: string, largeOverview: typeof large = large) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInToTestWorkspace(page, 'phase3-lineage@synthetic.example');
  await page.route('**/api/connections', (route) => route.request().method() !== 'GET' ? route.fallback() : route.fulfill({ json: { connections: [
    { connectionId: LARGE, connectorType: 'postgres', displayName: 'Keystone (large)', status: 'active', agentId: 'a1', lastJobState: 'COMPLETED' },
    { connectionId: SMALL, connectorType: 'postgres', displayName: 'Keystone (small)', status: 'active', agentId: 'a2', lastJobState: 'COMPLETED' }] } }));
  await page.route('**/api/connections/*/er/overview*', (route) => {
    const body = route.request().url().includes(LARGE) ? largeOverview : small; const possible = new URL(route.request().url()).searchParams.get('possible') === 'true';
    return route.fulfill({ json: { ...body, links: body.links.filter((link) => possible || !link.lowConfidence) } });
  });
  await page.route('**/api/connections/*/er/neighbourhood*', (route) => route.fulfill({ json: { focus: 'keystone.patients', depth: 1, hiddenTables: 0, relationships: [],
    tables: [{ qualified_name: 'keystone.patients', object_type: 'table', columns: [{ name: 'keystone.patients.id', label: 'id', data_type: 'integer', is_nullable: false }], more_links: 0 }] } }));
  await page.route('**/api/connections/*/dictionary/object*', (route) => { const name = new URL(route.request().url()).searchParams.get('name')!;
    return route.fulfill({ json: { name, stats: null, columns: [{ name: `${name}.id`, label: 'id', dataType: 'integer', key: true, tags: [], statsWithheld: false, nullRate: 0, distinctCount: null },
      ...Array.from({ length: 18 }, (_, index) => ({ name: `${name}.column_${index}`, label: `column_${index}`, dataType: 'text', key: false, tags: [], statsWithheld: false, nullRate: 0, distinctCount: null }))] } }); });
  await page.goto(`/er?connection=${connection}`);
}

/** Every table box's rectangle on screen, with its name and whether it has relationships. */
const boxes = (page: Page) => page.locator('.er-full-table').evaluateAll((elements) => elements.map((element) => {
  const box = element.querySelector('rect')!.getBoundingClientRect(); const label = element.getAttribute('aria-label') ?? '';
  return { name: label.split(',')[0]!, none: / 0 relationships$/.test(label), x: box.x, y: box.y, right: box.right, bottom: box.bottom, className: element.getAttribute('class') ?? '' };
}));
const zoom = async (page: Page) => Number((await page.locator('.er-full-zoom').textContent())!.replace('%', ''));
const transform = (page: Page) => page.locator('.er-full-canvas svg > g').getAttribute('transform');

test('er_full_screen_opens_a_273_table_source_fitted_with_connected_tables_together_and_the_rest_in_a_block', async ({ page }) => {
  await open(page, LARGE);
  const dialog = page.getByRole('dialog', { name: 'ER diagram' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('273 tables · 349 relationships · 79 with none');
  await expect(page.locator('.er-full-table')).toHaveCount(273);
  const canvas = (await page.locator('.er-full-canvas').boundingBox())!;
  const all = await boxes(page);
  // Computed once and asserted once each (tens of thousands of separate expect steps took 12 s locally, over 30 s on CI).
  // Fitted: every table is inside the visible canvas.
  const outside = all.filter((box) => box.x < canvas.x - 0.5 || box.right > canvas.x + canvas.width + 0.5 || box.y < canvas.y - 0.5 || box.bottom > canvas.y + canvas.height + 0.5).map((box) => box.name);
  expect(outside).toEqual([]);
  // No two boxes overlap.
  const overlapping: string[] = [];
  for (let a = 0; a < all.length; a++) for (let b = a + 1; b < all.length; b++) {
    const one = all[a]!; const two = all[b]!; if (one.x < two.right - 0.5 && two.x < one.right - 0.5 && one.y < two.bottom - 0.5 && two.y < one.bottom - 0.5) overlapping.push(`${one.name} / ${two.name}`);
  }
  expect(overlapping).toEqual([]);
  // Tables with no relationships sit in their own block, apart from every connected table.
  const none = all.filter((box) => box.none); const linked = all.filter((box) => !box.none); expect(none).toHaveLength(79);
  const block = { x: Math.min(...none.map((box) => box.x)), y: Math.min(...none.map((box) => box.y)), right: Math.max(...none.map((box) => box.right)), bottom: Math.max(...none.map((box) => box.bottom)) };
  expect(linked.filter((box) => box.x < block.right && block.x < box.right && box.y < block.bottom && block.y < box.bottom).map((box) => box.name)).toEqual([]);
  await expect(page.locator('.er-full-block', { hasText: 'No relationships · 79 tables' })).toHaveCount(1);
  await expect(page.locator('.er-full-links .er-link--inferred')).toHaveCount(349);
  await page.screenshot({ path: 'docs/acceptance/er-full/large-fitted.png', animations: 'disabled' });

  // Still fitted when the canvas changes size after opening (CI on #141, 3 Dec 2026: the header wrapped after the fit,
  // the canvas got shorter and six tables sat below it, because the view was fitted only when the data arrived).
  const inside = async () => { const area = (await page.locator('.er-full-canvas').boundingBox())!;
    return (await boxes(page)).filter((box) => box.x < area.x - 0.5 || box.right > area.x + area.width + 0.5 || box.y < area.y - 0.5 || box.bottom > area.y + area.height + 0.5).map((box) => box.name); };
  const opened = { zoom: await zoom(page), transform: await transform(page) };
  await page.setViewportSize({ width: 1440, height: 640 });
  await expect.poll(inside).toEqual([]);
  await page.setViewportSize({ width: 1440, height: 900 });
  // Back to the same fit as when it opened. Waiting only until every table is inside is not enough: a view fitted to
  // the shorter canvas is inside the taller one too, so the refit could still be pending (main after #147, 7 Dec 2026).
  await expect.poll(async () => ({ zoom: await zoom(page), transform: await transform(page) })).toEqual(opened);
  await expect.poll(inside).toEqual([]);

  // Zoom: buttons, wheel and keys; Fit all returns to the fitted view.
  const fitted = await zoom(page); const fittedTransform = await transform(page);
  await page.getByRole('button', { name: 'Zoom in' }).click(); await expect.poll(() => zoom(page)).toBeGreaterThan(fitted);
  await page.getByRole('button', { name: 'Zoom out' }).click(); await expect.poll(() => zoom(page)).toBe(fitted);
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2); await page.mouse.wheel(0, -400);
  await expect.poll(() => zoom(page)).toBeGreaterThan(fitted);
  await page.getByRole('button', { name: 'Fit all' }).click(); await expect.poll(() => transform(page)).toBe(fittedTransform);
  // Drag pans.
  await page.mouse.move(canvas.x + 20, canvas.y + canvas.height - 20); await page.mouse.down(); await page.mouse.move(canvas.x + 220, canvas.y + canvas.height - 120, { steps: 5 }); await page.mouse.up();
  await expect.poll(() => transform(page)).not.toBe(fittedTransform);
  // Keyboard: the canvas is reachable; + zooms in, 0 fits all, arrows pan.
  await page.locator('.er-full-canvas').focus(); await page.keyboard.press('+'); await expect.poll(() => zoom(page)).toBeGreaterThan(fitted);
  await page.keyboard.press('0'); await expect.poll(() => transform(page)).toBe(fittedTransform);
  await page.keyboard.press('ArrowLeft'); await expect.poll(() => transform(page)).not.toBe(fittedTransform); await page.keyboard.press('0');
});

test('er_full_screen_opens_a_table_highlights_its_relationships_and_finds_tables', async ({ page }) => {
  await open(page, LARGE);
  await expect(page.locator('.er-full-table')).toHaveCount(273);
  const hubIndex = shape.tables.map((_, index) => index).sort((a, b) => shape.links.filter(([f, t, , , low]) => !low && (f === b || t === b)).length - shape.links.filter(([f, t, , , low]) => !low && (f === a || t === a)).length)[0]!;
  const hub = `keystone.table_${String(hubIndex).padStart(3, '0')}`;
  const neighbours = new Set(shape.links.filter(([f, t, , , low]) => !low && (f === hubIndex || t === hubIndex)).flatMap(([f, t]) => [f, t]).filter((index) => index !== hubIndex));
  const hubLinks = shape.links.filter(([f, t, , , low]) => !low && (f === hubIndex || t === hubIndex)).length;
  // Search finds the table and jumps to it: it opens, centred on screen.
  const search = page.getByRole('combobox', { name: 'Find a table' });
  await search.fill(hub.split('.')[1]!);
  await expect(page.getByRole('option').first()).toContainText(hub.split('.')[1]!);
  await search.press('Enter');
  const opened = page.locator('.er-full-table.is-open');
  await expect(opened).toHaveAttribute('aria-label', new RegExp(`^${hub}, ${hubLinks} relationships`));
  const canvas = (await page.locator('.er-full-canvas').boundingBox())!; const at = (await opened.locator('rect').first().boundingBox())!;
  expect(at.x).toBeGreaterThan(canvas.x); expect(at.x + at.width).toBeLessThan(canvas.x + canvas.width); expect(at.y).toBeGreaterThan(canvas.y); expect(at.y).toBeLessThan(canvas.y + canvas.height);
  // Its columns and keys: the key first, 14 shown, the rest counted.
  await expect(opened.locator('.er-full-column').first()).toHaveText('Key id');
  await expect(opened.locator('.er-full-column')).toHaveCount(14);
  await expect(opened).toContainText('+5 more columns');
  // Its relationships and the tables they join are highlighted; everything else is dimmed.
  await expect(page.locator('.er-full-links .er-link.is-on')).toHaveCount(hubLinks);
  await expect(page.locator('.er-full-table.is-related')).toHaveCount(neighbours.size);
  await expect(page.locator('.er-full-table.is-dim')).toHaveCount(273 - 1 - neighbours.size);
  // Probable links keep their confidence label, as in the ER explorer.
  await expect(page.locator('.er-full-links .er-link.is-on text').first()).toHaveText(/^(0\.\d+|1) confidence$/);
  await page.screenshot({ path: 'docs/acceptance/er-full/large-table-open.png', animations: 'disabled' });
  // Escape closes the table; a second Escape closes the view, back to the neighbourhood view.
  await page.keyboard.press('Escape');
  await expect(page.locator('.er-full-table.is-open')).toHaveCount(0); await expect(page.locator('.er-full-table.is-dim')).toHaveCount(0);
  // A table is reachable by keyboard and opens with Enter; clicking it again closes it.
  await page.locator('.er-full-table').first().focus(); await page.keyboard.press('Enter');
  await expect(page.locator('.er-full-table.is-open')).toHaveCount(1);
  await page.locator('.er-full-table.is-open').click(); await expect(page.locator('.er-full-table.is-open')).toHaveCount(0);
  // Show possible relationships adds the low-confidence links, dotted and labelled.
  await page.getByRole('dialog').getByLabel('Show possible relationships').check();
  await expect(page.locator('.er-full-links .er-link--possible')).toHaveCount(shape.links.filter((link) => link[4]).length);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'ER diagram' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Entity relationships', exact: true })).toBeVisible();
});

test('er_full_screen_counts_tables_and_views_separately_and_hides_views_until_asked', async ({ page }) => {
  // 7 Dec 2026: test_emr has a view over every table, which doubled the diagram. Views are hidden by default.
  const name = (index: number) => `keystone.table_${String(index).padStart(3, '0')}`;
  const withViews = {
    tables: [...Array.from({ length: 45 }, (_, index) => ({ name: name(index), objectType: 'table' as const, columns: 4 })),
      ...Array.from({ length: 5 }, (_, index) => ({ name: `semantic.view_${index}`, objectType: 'view' as const, columns: 4 }))],
    links: [{ id: 't', fromTable: name(1), toTable: name(0), fromColumn: `${name(1)}.ref`, toColumn: `${name(0)}.id`, evidence: 'declared', confidence: null, lowConfidence: false, explanation: null },
      ...Array.from({ length: 5 }, (_, index) => ({ id: `v${index}`, fromTable: `semantic.view_${index}`, toTable: name(index), fromColumn: `semantic.view_${index}.id`, toColumn: `${name(index)}.id`, evidence: 'inferred', confidence: 0.99, lowConfidence: false, explanation: 'Matching values' }))],
  };
  await open(page, LARGE, withViews as unknown as typeof large);
  const dialog = page.getByRole('dialog', { name: 'ER diagram' });
  await expect(dialog).toContainText('45 tables · 5 views (hidden) · 1 relationship');
  await expect(page.locator('.er-full-table')).toHaveCount(45);
  await page.getByLabel('Show views').check();
  await expect(dialog).toContainText('45 tables · 5 views · 6 relationships');
  await expect(page.locator('.er-full-table')).toHaveCount(50);
  await page.getByLabel('Show views').uncheck();
  await expect(page.locator('.er-full-table')).toHaveCount(45);
});

test('er_full_screen_block_header_counts_unlinked_tables_and_views_separately', async ({ page }) => {
  // 7 Dec 2026, 4284: with Show views on, test_emr's block read "No relationships · 352 tables" for 79 tables and 273 views.
  const name = (index: number) => `keystone.table_${String(index).padStart(3, '0')}`;
  const data = {
    tables: [...Array.from({ length: 45 }, (_, index) => ({ name: name(index), objectType: 'table' as const, columns: 4 })),
      ...Array.from({ length: 3 }, (_, index) => ({ name: `semantic.view_${index}`, objectType: 'view' as const, columns: 4 }))],
    links: [{ id: 't', fromTable: name(1), toTable: name(0), fromColumn: `${name(1)}.ref`, toColumn: `${name(0)}.id`, evidence: 'declared', confidence: null, lowConfidence: false, explanation: null }],
  };
  await open(page, LARGE, data as unknown as typeof large);
  await expect(page.locator('.er-full-block', { hasText: 'No relationships' })).toHaveText('No relationships · 43 tables');
  await page.getByLabel('Show views').check();
  await expect(page.locator('.er-full-block', { hasText: 'No relationships' })).toHaveText('No relationships · 43 tables, 3 views');
});

test('er_full_screen_draws_what_views_are_built_on_as_lineage_only_when_asked', async ({ page }) => {
  // 7 Dec 2026: an optional thin line from a view to the table it reads, from parsed lineage, styled as lineage
  // evidence and never counted or drawn as a key relationship.
  const name = (index: number) => `keystone.table_${String(index).padStart(3, '0')}`;
  const data = {
    tables: [...Array.from({ length: 45 }, (_, index) => ({ name: name(index), objectType: 'table' as const, columns: 4 })),
      ...Array.from({ length: 3 }, (_, index) => ({ name: `semantic.view_${index}`, objectType: 'view' as const, columns: 4 }))],
    links: [{ id: 't', fromTable: name(1), toTable: name(0), fromColumn: `${name(1)}.ref`, toColumn: `${name(0)}.id`, evidence: 'declared', confidence: null, lowConfidence: false, explanation: null }],
    builtOn: [...Array.from({ length: 3 }, (_, index) => ({ view: `semantic.view_${index}`, table: name(index + 10), evidence: 'parsed' })), { view: 'semantic.view_0', table: name(20), evidence: 'declared' }],
  };
  await open(page, LARGE, data as unknown as typeof large);
  const dialog = page.getByRole('dialog', { name: 'ER diagram' });
  await expect(page.getByLabel('Show what views are built on')).toHaveCount(0);
  await page.getByLabel('Show views').check();
  await expect(page.locator('.er-builton')).toHaveCount(0);
  await page.getByLabel('Show what views are built on').check();
  await expect(page.locator('.er-full-builton .er-builton--parsed')).toHaveCount(3);
  await expect(page.locator('.er-full-builton .er-builton--declared')).toHaveCount(1);
  await expect(page.locator('.er-full-links .er-builton')).toHaveCount(0);
  await expect(dialog).toContainText('45 tables · 3 views · 1 relationship');
  await expect(dialog.locator('.er-full-legend')).toContainText('Built on · lineage, not a key');
  await page.screenshot({ path: 'docs/acceptance/er/built-on.png', animations: 'disabled' });
  await page.getByLabel('Show views').uncheck();
  await expect(page.locator('.er-builton')).toHaveCount(0);
});

test('er_small_source_keeps_the_neighbourhood_view_with_the_full_screen_view_one_click_away', async ({ page }) => {
  await open(page, SMALL);
  await expect(page.getByRole('heading', { name: 'Entity relationships', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'ER diagram' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Full-screen diagram' }).click();
  const dialog = page.getByRole('dialog', { name: 'ER diagram' });
  await expect(dialog).toContainText('5 tables · 4 relationships');
  await expect(page.locator('.er-full-table')).toHaveCount(5);
  await expect(page.locator('.er-full-block', { hasText: 'No relationships' })).toHaveCount(0);
  const canvas = (await page.locator('.er-full-canvas').boundingBox())!;
  for (const box of await boxes(page)) { expect(box.x).toBeGreaterThan(canvas.x); expect(box.right).toBeLessThan(canvas.x + canvas.width); }
  await expect(page.locator('.er-full-links .er-link--declared')).toHaveCount(3); await expect(page.locator('.er-full-links .er-link--inferred')).toHaveCount(1);
  await page.screenshot({ path: 'docs/acceptance/er-full/small-fitted.png', animations: 'disabled' });
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
});

import { expect, test, type Page } from '@playwright/test';
import { collectionsFixture, collectionsPassword, collectionsTestPool } from '../support/collections-fixture.js';

test.use({ viewport: { width: 1440, height: 900 } });
// The acceptance cases of docs/phases/collections.md; captures for the UI report go to docs/acceptance/collections
// (scripts/compose-ui-screens.ts pairs them with the prototype).
const capture = (page: Page, name: string) => page.screenshot({ path: `docs/acceptance/collections/${name}.png`, animations: 'disabled' });

async function signIn(page: Page) {
  const migrate = collectionsTestPool('DATABASE_URL_MIGRATE');
  try {
    const account = await collectionsFixture(migrate);
    const result = await page.request.post('/api/auth/login', {
      data: { tenantId: account.tenantId, email: account.email, password: collectionsPassword },
    });
    expect(result.ok(), await result.text()).toBeTruthy();
  } finally { await migrate.end(); }
}

const startingName = 'Clinic intake + Reporting warehouse';
async function edit(page: Page, name: string, { existing, warehouse = true }: { existing?: string; warehouse?: boolean } = {}) {
  await page.getByRole('button', { name: 'Manage collections' }).click();
  const dialog = page.getByRole('dialog', { name: 'Manage collections' });
  if (existing) await dialog.getByRole('combobox', { name: 'Collection', exact: true }).selectOption({ label: existing });
  await dialog.getByLabel('Collection name', { exact: true }).fill(name);
  await dialog.getByRole('checkbox', { name: 'Clinic intake' }).check();
  await dialog.getByRole('checkbox', { name: 'Reporting warehouse' }).setChecked(warehouse);
  await dialog.getByRole('button', { name: 'Save collection' }).click();
  await expect(dialog).toBeHidden();
}

test('lineage_collection_tabs_scope_map_tables_and_tiles', async ({ page }) => {
  await signIn(page);
  await page.goto('/lineage');
  const tabs = page.getByRole('tablist', { name: 'Collections' });
  await expect(tabs.getByRole('tab', { name: startingName })).toBeVisible();
  await expect(tabs.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true');
  const map = page.getByRole('figure', { name: 'Connections map' });
  await expect(map.getByRole('group', { name: '3 connections and 1 link between them' })).toBeVisible();
  await tabs.getByRole('tab', { name: startingName }).click();
  await expect(tabs.getByRole('tab', { name: startingName })).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'false');
  await expect(map.getByRole('group', { name: '2 connections and 1 link between them' })).toBeVisible();
  await expect(map.getByRole('button', { name: /Care notes/ })).toHaveCount(0);
  await expect(page.locator('.lineage-tiles > div').nth(1)).toHaveText('2connections');
  // The selected collection reads as selected: unselected options have no fill (a page-wide button rule once filled them).
  await expect(tabs.getByRole('tab', { name: 'All' })).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(tabs.getByRole('tab', { name: startingName })).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  // Keyboard: arrows move between collections (one tab stop).
  await tabs.getByRole('tab', { name: startingName }).press('ArrowLeft');
  await expect(tabs.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.getByRole('tab', { name: 'All' })).toBeFocused();
  await expect(map.getByRole('group', { name: '3 connections and 1 link between them' })).toBeVisible();
  await expect(page.getByRole('button', { name: /partial path/ })).toHaveCount(0);
});

test('lineage_discloses_links_cut_by_the_collection_filter', async ({ page }) => {
  await signIn(page);
  await page.goto('/lineage');
  const tabs = page.getByRole('tablist', { name: 'Collections' });
  const map = page.getByRole('figure', { name: 'Connections map' });
  // As a person would: open the collection, then edit it so it no longer includes Reporting warehouse.
  await tabs.getByRole('tab', { name: startingName }).click();
  await edit(page, 'Clinic only', { existing: startingName, warehouse: false });
  await expect(tabs.getByRole('tab', { name: 'Clinic only' })).toHaveAttribute('aria-selected', 'true');
  await expect(map.getByRole('button', { name: /Reporting warehouse/ })).toHaveCount(0);
  await expect(page.locator('.lineage-tiles > div').nth(1)).toHaveText('1connection');
  const table = page.getByRole('button', { name: /care\.encounters, show columns, partial path/ });
  await expect(table).toBeVisible();
  await expect(page.getByRole('button', { name: /reporting\.encounters, show columns/ })).toHaveCount(0);
  await expect(page.getByText('1 link to connections outside this collection.')).toBeVisible();
  await page.getByText('Show outside links', { exact: true }).click();
  await expect(page.getByText(/Clinic intake · care\.encounters.*Reporting warehouse · reporting\.encounters.*parsed/)).toBeVisible();
  await table.click();
  await expect(page.getByText('Partial path · continues outside this collection ↗', { exact: true })).toBeVisible();
  await page.locator('.view').evaluate(view => { view.scrollTop = 0; });
  await expect(tabs).toBeInViewport();
  await capture(page, 'lineage');
  await tabs.getByRole('tab', { name: 'All' }).click();
  await expect(map.getByRole('group', { name: '3 connections and 1 link between them' })).toBeVisible();
  await expect(page.getByRole('button', { name: /partial path/ })).toHaveCount(0);
});

test('connectors_show_cards_under_collection_headings', async ({ page }) => {
  await signIn(page);
  await page.goto('/connectors');
  const original = page.getByRole('region', { name: startingName });
  await expect(original.getByRole('heading', { name: 'Clinic intake', exact: true })).toBeVisible();
  await expect(original.getByRole('heading', { name: 'Reporting warehouse', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Ungrouped' }).getByRole('heading', { name: 'Care notes' })).toBeVisible();
  const card = original.locator('.connector-card').filter({ has: page.getByRole('heading', { name: 'Clinic intake', exact: true }) });
  await expect(card.getByRole('button', { name: 'Dictionary', exact: true })).toBeVisible();
});

test('one_connection_appears_in_two_collections', async ({ page }) => {
  await signIn(page);
  await page.goto('/connectors');
  const original = page.getByRole('region', { name: startingName });
  await expect(original.getByRole('heading', { name: 'Clinic intake', exact: true })).toBeVisible();
  await edit(page, 'Operational sources', { warehouse: false });
  for (const name of [startingName, 'Operational sources']) {
    const card = page.getByRole('region', { name }).locator('.connector-card').filter({ has: page.getByRole('heading', { name: 'Clinic intake', exact: true }) });
    await expect(card.getByText(`Collections · ${startingName}, Operational sources`, { exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Dictionary', exact: true })).toBeVisible();
  }
  await capture(page, 'connectors');

  await page.getByRole('button', { name: 'Manage collections' }).click();
  const dialog = page.getByRole('dialog', { name: 'Manage collections' });
  await dialog.getByRole('combobox', { name: 'Collection', exact: true }).selectOption({ label: 'Operational sources' });
  await dialog.getByRole('checkbox', { name: 'Clinic intake' }).uncheck();
  await dialog.getByRole('button', { name: 'Save collection' }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: 'Manage collections' }).click();
  await dialog.getByRole('combobox', { name: 'Collection', exact: true }).selectOption({ label: startingName });
  page.once('dialog', confirmation => confirmation.accept());
  await dialog.getByRole('button', { name: 'Delete collection' }).click();
  await expect(original).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Ungrouped' }).getByRole('heading', { name: 'Clinic intake' })).toBeVisible();

  await page.goto('/agents');
  await expect(page.getByRole('heading', { name: 'Collating source groups' })).toBeVisible();
  await expect(page.getByText('Each connection belongs to one collating source group for joins.', { exact: false })).toBeVisible();
  await capture(page, 'agents');
});

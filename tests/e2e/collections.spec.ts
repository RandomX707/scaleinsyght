import { expect, test, type Page } from '@playwright/test';
import { collectionsFixture, collectionsPassword, collectionsTestPool } from '../support/collections-fixture.js';

test.use({ viewport: { width: 1440, height: 900 } });
// The acceptance cases of docs/phases/collections.md; captures for the UI report go to docs/acceptance/collections
// (scripts/compose-ui-screens.ts pairs them with the prototype).
const capture = (page: Page, name: string) => page.screenshot({ path: `docs/acceptance/collections/${name}.png`, animations: 'disabled' });

async function signIn(page: Page, options: { admin?: boolean } = {}) {
  const migrate = collectionsTestPool('DATABASE_URL_MIGRATE');
  try {
    const account = await collectionsFixture(migrate, options);
    const result = await page.request.post('/api/auth/login', {
      data: { tenantId: account.tenantId, email: account.email, password: collectionsPassword },
    });
    expect(result.ok(), await result.text()).toBeTruthy();
  } finally { await migrate.end(); }
}

const startingName = 'Clinic intake + Reporting warehouse';
// The Collection dropdown (it replaced the collection tabs): a select-only combobox showing the current collection.
const picker = (page: Page) => page.getByRole('combobox', { name: 'Collection', exact: true });
/** The dropdown is disabled until the collections load (as Manage collections is). */
async function loaded(page: Page) { await expect(picker(page)).toBeEnabled(); }
const option = (page: Page, name: string) => page.getByRole('listbox', { name: 'Collection' }).getByRole('option')
  .filter({ has: page.locator('.ui-menu-select__name').getByText(name, { exact: true }) });
async function choose(page: Page, name: string) {
  await picker(page).click();
  await option(page, name).click();
  await expect(picker(page)).toHaveText(name);
  await expect(picker(page)).toHaveAttribute('aria-expanded', 'false');
}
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

test('lineage_collection_dropdown_scopes_map_tables_and_tiles', async ({ page }) => {
  await signIn(page);
  await page.goto('/lineage');
  await loaded(page);
  await expect(picker(page)).toHaveText('All');
  await expect(picker(page)).toHaveAttribute('aria-expanded', 'false');
  const map = page.getByRole('figure', { name: 'Connections map' });
  await expect(map.getByRole('group', { name: '3 connections and 1 link between them' })).toBeVisible();
  // Open: All, each collection and Ungrouped, the current one marked selected.
  await picker(page).click();
  await expect(picker(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('listbox', { name: 'Collection' }).locator('.ui-menu-select__name')).toHaveText(['All', startingName, 'Ungrouped']);
  await expect(option(page, 'All')).toHaveAttribute('aria-selected', 'true');
  await expect(option(page, startingName)).toContainText('2 connections');
  await capture(page, 'lineage-dropdown');
  await option(page, startingName).click();
  await expect(picker(page)).toHaveText(startingName);
  await expect(page.getByRole('listbox', { name: 'Collection' })).toHaveCount(0);
  await expect(map.getByRole('group', { name: '2 connections and 1 link between them' })).toBeVisible();
  await expect(map.getByRole('button', { name: /Care notes/ })).toHaveCount(0);
  await expect(page.locator('.lineage-tiles > div').nth(1)).toHaveText('2connections');
  // Ungrouped scopes to the connections in no collection.
  await choose(page, 'Ungrouped');
  await expect(map.getByRole('group', { name: /^1 connection/ })).toBeVisible();
  await expect(page.locator('.lineage-tiles > div').nth(1)).toHaveText('1connection');
  // Keyboard: Down opens on the current choice, Home moves to All, Enter chooses it and focus returns to the button.
  await picker(page).focus();
  await page.keyboard.press('ArrowDown');
  await expect(picker(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(option(page, 'Ungrouped')).toHaveAttribute('data-active', 'true');
  await expect(picker(page)).toHaveAttribute('aria-activedescendant', (await option(page, 'Ungrouped').getAttribute('id'))!);
  await page.keyboard.press('Home');
  await expect(option(page, 'All')).toHaveAttribute('data-active', 'true');
  await page.keyboard.press('Enter');
  await expect(picker(page)).toHaveText('All');
  await expect(picker(page)).toBeFocused();
  await expect(map.getByRole('group', { name: '3 connections and 1 link between them' })).toBeVisible();
  await expect(page.getByRole('button', { name: /partial path/ })).toHaveCount(0);
});

test('collection_dropdown_closes_on_escape_and_click_outside_without_changing', async ({ page }) => {
  await signIn(page);
  await page.goto('/lineage');
  await loaded(page);
  await picker(page).focus();
  await page.keyboard.press('Enter');
  await expect(picker(page)).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(option(page, startingName)).toHaveAttribute('data-active', 'true');
  await page.keyboard.press('Escape');
  await expect(picker(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(picker(page)).toHaveText('All');
  await expect(picker(page)).toBeFocused();
  await picker(page).click();
  await page.getByRole('heading', { name: 'Lineage', exact: true }).click();
  await expect(page.getByRole('listbox', { name: 'Collection' })).toHaveCount(0);
  await expect(picker(page)).toHaveText('All');
  // Up and down stop at the ends; End reaches the last; Space chooses.
  await picker(page).focus(); await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(option(page, 'All')).toHaveAttribute('data-active', 'true');
  await page.keyboard.press('End');
  await expect(option(page, 'Ungrouped')).toHaveAttribute('data-active', 'true');
  await page.keyboard.press(' ');
  await expect(picker(page)).toHaveText('Ungrouped');
});

test('manage_collections_is_the_default_button_on_lineage_and_connectors', async ({ page }) => {
  // Fix: the legacy `.phase3-workspace button` rule painted it dark teal on Lineage. Same style on both pages.
  await signIn(page);
  const styles = async () => page.getByRole('button', { name: 'Manage collections' }).evaluate((button) => {
    const style = getComputedStyle(button);
    return { background: style.backgroundColor, color: style.color, border: style.borderTopColor, radius: style.borderTopLeftRadius, height: style.minHeight, weight: style.fontWeight };
  });
  await page.goto('/connectors');
  await loaded(page);
  await expect(page.getByRole('button', { name: 'Manage collections' })).toBeEnabled();
  const onConnectors = await styles();
  expect(onConnectors.background).toBe('rgb(255, 255, 255)');
  await page.goto('/lineage');
  await loaded(page);
  await expect(page.getByRole('button', { name: 'Manage collections' })).toBeEnabled();
  expect(await styles()).toEqual(onConnectors);
  expect((await styles()).background).not.toBe('rgb(7, 88, 121)');
  // The dropdown is not repainted either.
  await expect(picker(page)).toHaveCSS('background-color', 'rgb(255, 255, 255)');
});

test('lineage_discloses_links_cut_by_the_collection_filter', async ({ page }) => {
  await signIn(page);
  await page.goto('/lineage');
  await loaded(page);
  const map = page.getByRole('figure', { name: 'Connections map' });
  // As a person would: open the collection, then edit it so it no longer includes Reporting warehouse.
  await choose(page, startingName);
  await edit(page, 'Clinic only', { existing: startingName, warehouse: false });
  // A rename keeps the selection.
  await expect(picker(page)).toHaveText('Clinic only');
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
  await expect(picker(page)).toBeInViewport();
  await capture(page, 'lineage');
  await choose(page, 'All');
  await expect(map.getByRole('group', { name: '3 connections and 1 link between them' })).toBeVisible();
  await expect(page.getByRole('button', { name: /partial path/ })).toHaveCount(0);
});

test('connectors_show_cards_under_collection_headings', async ({ page }) => {
  await signIn(page);
  await page.goto('/connectors');
  await loaded(page);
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
  await loaded(page);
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

test('connectors_collection_dropdown_filters_the_headings', async ({ page }) => {
  await signIn(page);
  await page.goto('/connectors');
  await loaded(page);
  const regions = page.locator('section.collection-group');
  await expect(picker(page)).toHaveText('All');
  await expect(regions.locator(':scope > h2')).toHaveText([startingName, 'Ungrouped']);
  await choose(page, startingName);
  await expect(regions.locator(':scope > h2')).toHaveText([startingName]);
  await picker(page).click();
  await capture(page, 'connectors-dropdown');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: startingName }).locator('.connector-card')).toHaveCount(2);
  await choose(page, 'Ungrouped');
  await expect(regions.locator(':scope > h2')).toHaveText(['Ungrouped']);
  await expect(page.getByRole('region', { name: 'Ungrouped' }).getByRole('heading', { name: 'Care notes' })).toBeVisible();
  await choose(page, 'All');
  await expect(regions.locator(':scope > h2')).toHaveText([startingName, 'Ungrouped']);
});

test('deleting_the_selected_collection_leaves_a_valid_selection', async ({ page }) => {
  await signIn(page);
  for (const path of ['/connectors', '/lineage']) {
    await page.goto(path);
    await loaded(page);
  await loaded(page);
    if (path === '/lineage') await edit(page, startingName);
    await choose(page, startingName);
    await page.getByRole('button', { name: 'Manage collections' }).click();
    const dialog = page.getByRole('dialog', { name: 'Manage collections' });
    await dialog.getByRole('combobox', { name: 'Collection', exact: true }).selectOption({ label: startingName });
    page.once('dialog', confirmation => confirmation.accept());
    await dialog.getByRole('button', { name: 'Delete collection' }).click();
    await expect(dialog).toBeHidden();
    // Back to All, and the deleted name is no longer offered.
    await expect(picker(page)).toHaveText('All');
    await picker(page).click();
    await expect(page.getByRole('listbox', { name: 'Collection' }).locator('.ui-menu-select__name')).toHaveText(['All', 'Ungrouped']);
    await page.keyboard.press('Escape');
  }
  await expect(page.getByRole('figure', { name: 'Connections map' }).getByRole('group', { name: '3 connections and 1 link between them' })).toBeVisible();
});

test('long_collection_names_are_cut_with_the_full_name_available', async ({ page }) => {
  await signIn(page);
  await page.goto('/connectors');
  await loaded(page);
  const long = 'Riverside Health operational and reporting sources for the quarterly regulatory census review';
  await edit(page, long);
  await choose(page, long);
  const value = picker(page).locator('.ui-menu-select__value');
  expect(await value.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  await expect(picker(page)).toHaveAttribute('title', long);
  expect((await picker(page).boundingBox())!.width).toBeLessThanOrEqual(320.5);
  await picker(page).click();
  const listed = option(page, long);
  await expect(listed).toHaveAttribute('title', long);
  await expect(listed).toHaveAccessibleName(new RegExp(`^${long}`));
  expect(await listed.locator('.ui-menu-select__name').evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  const popup = (await page.locator('.ui-menu-select__popup').boundingBox())!;
  expect(popup.x + popup.width).toBeLessThanOrEqual(1440);
});

test('collection_search_and_scrolling_appear_only_above_eight_collections', async ({ page }) => {
  await signIn(page);
  await page.goto('/connectors');
  await loaded(page);
  await picker(page).click();
  await expect(page.getByRole('combobox', { name: 'Search collections' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  const create = async (name: string) => expect((await page.request.post('/api/collections', { data: { name, add: [], remove: [] } })).ok()).toBe(true);
  for (let n = 2; n <= 8; n++) await create(`Region ${n}`);
  await page.reload();
  await loaded(page);
  await picker(page).click();
  await expect(page.getByRole('combobox', { name: 'Search collections' })).toHaveCount(0); // eight collections
  await page.keyboard.press('Escape');
  await create('Ward sources');
  await page.reload();
  await loaded(page);
  await picker(page).click();
  const search = page.getByRole('combobox', { name: 'Search collections' });
  await expect(search).toBeFocused();
  await expect(page.locator('.ui-menu-select__list')).toHaveCSS('overflow-y', 'auto');
  await search.fill('ward');
  await expect(page.getByRole('listbox', { name: 'Collection' }).locator('.ui-menu-select__name')).toHaveText(['Ward sources']);
  await search.fill('zzz');
  await expect(page.getByText('No matches')).toBeVisible();
  await search.fill('region');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(picker(page)).toHaveText('Region 3');
  await expect(picker(page)).toBeFocused();
});

test('collection_permissions_are_still_enforced', async ({ page }) => {
  // Without tenant.admin: the dropdown and editing work, deleting is not offered and the API refuses it.
  await signIn(page, { admin: false });
  await page.goto('/connectors');
  await loaded(page);
  await choose(page, startingName);
  await expect(page.locator('section.collection-group > h2')).toHaveText([startingName]);
  await page.getByRole('button', { name: 'Manage collections' }).click();
  const dialog = page.getByRole('dialog', { name: 'Manage collections' });
  await dialog.getByRole('combobox', { name: 'Collection', exact: true }).selectOption({ label: startingName });
  await expect(dialog.getByRole('button', { name: 'Delete collection' })).toHaveCount(0);
  const listed = await (await page.request.post('/api/collections/initialize')).json() as { collections: Array<{ id: string }>; canDelete: boolean };
  expect(listed.canDelete).toBe(false);
  expect((await page.request.delete(`/api/collections/${listed.collections[0]!.id}`)).status()).toBe(403);
});

import { expect, test, type Page } from '@playwright/test';
import { collectionsFixture, collectionsPassword, collectionsTestPool } from '../support/collections-fixture.js';

test.use({ viewport: { width: 1440, height: 900 } });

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

test('lineage collection tabs scope map, tables and tiles and disclose the cut path', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/lineage');
  const tabs = page.getByRole('tablist', { name: 'Collections' });
  await expect(tabs.getByRole('tab', { name: startingName })).toBeVisible();
  await expect(tabs.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true');
  const map = page.getByRole('figure', { name: 'Connections map' });
  await expect(map.getByRole('group', { name: '3 connections and 1 link between them' })).toBeVisible();
  await tabs.getByRole('tab', { name: startingName }).click();
  await expect(map.getByRole('group', { name: '2 connections and 1 link between them' })).toBeVisible();
  await expect(map.getByRole('button', { name: /Care notes/ })).toHaveCount(0);

  await edit(page, 'Clinic only', { existing: startingName, warehouse: false });
  await expect(tabs.getByRole('tab', { name: 'Clinic only' })).toHaveAttribute('aria-selected', 'true');
  await expect(map.getByRole('button', { name: /Reporting warehouse/ })).toHaveCount(0);
  await expect(page.locator('.lineage-tiles > div').nth(1)).toHaveText('1connections');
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
  await page.screenshot({ path: info.outputPath('lineage-collections.png'), animations: 'disabled' });

  await tabs.getByRole('tab', { name: 'All' }).click();
  await expect(map.getByRole('group', { name: '3 connections and 1 link between them' })).toBeVisible();
  await expect(page.getByRole('button', { name: /partial path/ })).toHaveCount(0);
});

test('connectors group overlapping memberships and collection deletion keeps the connector', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/connectors');
  const original = page.getByRole('region', { name: startingName });
  await expect(original.getByRole('heading', { name: 'Clinic intake', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Ungrouped' }).getByRole('heading', { name: 'Care notes' })).toBeVisible();
  await edit(page, 'Operational sources', { warehouse: false });
  for (const name of [startingName, 'Operational sources']) {
    const card = page.getByRole('region', { name }).locator('.connector-card').filter({ has: page.getByRole('heading', { name: 'Clinic intake', exact: true }) });
    await expect(card.getByText(`Collections · ${startingName}, Operational sources`, { exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Dictionary', exact: true })).toBeVisible();
  }
  await page.screenshot({ path: info.outputPath('connectors-collections.png'), animations: 'disabled' });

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
  await page.screenshot({ path: info.outputPath('agents-collections.png'), animations: 'disabled' });
});

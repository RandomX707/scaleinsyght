import { expect, test } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import 'dotenv/config';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { importDbtArtifacts } from '@scaleinsyght/graph';
import { createTenant } from '../../scripts/tenant-create.js';

// Decision 89 (second PR, as approved 8 Dec 2026): in Manage, a dbt project's warehouse changes from its stored import,
// with no upload. Cancel changes nothing. A source the new warehouse does not have stays a gap, and the card says so with
// an optional "Upload a manifest built for it". Real API and database.
const platformUrl = new URL(process.env.DATABASE_URL_MIGRATE ?? ''); platformUrl.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`;
const appUrl = new URL(process.env.DATABASE_URL ?? ''); appUrl.pathname = platformUrl.pathname;
const pool = new Pool({ connectionString: platformUrl.toString() }); const appPool = new Pool({ connectionString: appUrl.toString() });
test.afterAll(async () => { await pool.end(); await appPool.end(); });
const manifest = { metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/manifest/v12.json' },
  sources: { 'source.fixture.ops.encounters': { schema: 'public', name: 'encounters' }, 'source.fixture.ops.claims': { schema: 'public', name: 'claims' } },
  nodes: { 'model.fixture.encounter_summary': { resource_type: 'model', schema: 'analytics', name: 'encounter_summary', depends_on: { nodes: ['source.fixture.ops.encounters', 'source.fixture.ops.claims'] } } } };
const catalog = { metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/catalog/v1.json' }, nodes: {}, sources: {} };

test('manage_changes_a_dbt_warehouse_from_its_stored_import_and_the_card_names_sources_not_found', async ({ page }) => {
  const tenantId = `warehouse-${randomUUID()}`; const email = `${tenantId}@example.test`; const password = 'manage-warehouse-password';
  const { userId } = await createTenant(pool, { tenantId, name: 'Warehouse', displayName: 'Reviewer', email, password });
  const warehouses: Record<string, string> = {};
  for (const name of ['Keystone warehouse', 'Harbor warehouse']) {
    const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' }); warehouses[name] = connectionId;
    await withTenant(pool, tenantId, async (db) => {
      await db.query('UPDATE registry.connections SET display_name=$3 WHERE tenant_id=$1 AND connection_id=$2', [tenantId, connectionId, name]);
      // public.claims is only in Keystone: after the change it is a source the new warehouse does not have.
      for (const table of name === 'Keystone warehouse' ? ['public.encounters', 'public.claims', 'analytics.encounter_summary'] : ['public.encounters', 'analytics.encounter_summary'])
        await db.query("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'dataset',$3,$4)", [tenantId, connectionId, table, createHash('sha256').update(`${connectionId}:${table}`).digest()]);
    });
  }
  const dbt = (await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'dbt', sourceRef: `warehouse:${warehouses['Keystone warehouse']}` })).connectionId;
  await withTenant(pool, tenantId, (db) => db.query("UPDATE registry.connections SET display_name='Analytics project' WHERE tenant_id=$1 AND connection_id=$2", [tenantId, dbt]));
  await importDbtArtifacts(appPool, { tenantId, dbtConnectionId: dbt, warehouseConnectionId: warehouses['Keystone warehouse']!, warehouseType: 'postgres', manifest, catalog });
  const state = () => withTenant(pool, tenantId, async (db) => ({
    sourceRef: (await db.query<{ source_ref: string }>('SELECT source_ref FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2', [tenantId, dbt])).rows[0]!.source_ref,
    current: (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM graph.assertions a JOIN graph.relationships r ON r.tenant_id=a.tenant_id AND r.relationship_id=a.relationship_id
      JOIN graph.assets t ON t.tenant_id=r.tenant_id AND t.asset_id=r.to_asset_id WHERE a.tenant_id=$1 AND a.valid_to IS NULL AND a.collector_version='dbt-artifacts-v1' AND t.source_id=$2`, [tenantId, warehouses['Keystone warehouse']])).rows[0]!.n,
  }));
  const before = await state();
  expect(before).toEqual({ sourceRef: `warehouse:${warehouses['Keystone warehouse']}`, current: 2 });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/login?tenant=${tenantId}`); await page.getByLabel('Email').fill(email); await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Reviewer/ })).toBeVisible();
  await page.goto('/connectors');
  await page.locator('.connector-card').filter({ hasText: 'Analytics project' }).getByRole('button', { name: 'Manage' }).click();
  const panel = page.getByRole('dialog', { name: 'Manage Analytics project' });
  const section = panel.getByRole('region', { name: 'Warehouse' });
  await expect(section).toContainText('Built on Keystone warehouse.');
  const change = section.getByRole('button', { name: 'Change warehouse' });
  await expect(change).toBeDisabled();
  await expect(section.getByLabel('manifest.json')).toHaveCount(0); // dbt needs no files
  await section.getByLabel('New warehouse').selectOption({ label: 'Harbor warehouse' });
  await expect(change).toBeEnabled();
  await section.scrollIntoViewIfNeeded(); await section.screenshot({ path: 'docs/acceptance/manage/warehouse-step.png', animations: 'disabled' });
  // Cancel: the choice is cleared and nothing changes.
  await section.getByRole('button', { name: 'Cancel' }).click();
  await expect(section.getByLabel('New warehouse')).toHaveValue('');
  await expect(change).toBeDisabled();
  expect(await state()).toEqual(before);
  // Change: relinked from the stored import; the old lineage is history, and the missing source is named as a gap.
  await section.getByLabel('New warehouse').selectOption({ label: 'Harbor warehouse' });
  await change.click();
  await expect(panel.getByRole('status').filter({ hasText: 'Now built on Harbor warehouse.' })).toContainText('1 source wasn\'t found in the new warehouse; it stays a gap until the warehouse has it.');
  await expect(section).toContainText('Built on Harbor warehouse.');
  expect(await state()).toEqual({ sourceRef: `warehouse:${warehouses['Harbor warehouse']}`, current: 0 });
  await page.screenshot({ path: 'docs/acceptance/manage/warehouse.png', animations: 'disabled' });
  await panel.getByRole('button', { name: 'Close dialog' }).click();
  // The card names what was not found, with the optional upload.
  const card = page.locator('.connector-card').filter({ hasText: 'Analytics project' });
  await expect(card).toContainText('1 source wasn’t found in the new warehouse.');
  await expect(card.getByRole('button', { name: 'Upload a manifest built for it' })).toBeVisible();
  await card.screenshot({ path: 'docs/acceptance/manage/warehouse-card.png', animations: 'disabled' });
  await card.getByRole('button', { name: 'Upload a manifest built for it' }).click();
  await expect(page.getByRole('dialog', { name: 'Upload new manifest' })).toBeVisible();
});

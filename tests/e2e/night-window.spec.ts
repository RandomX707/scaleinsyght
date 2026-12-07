import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { bookFirstNightly } from '@scaleinsyght/profiler';
import { createTenant } from '../../scripts/tenant-create.js';

// Decision 87: the night window is set per tenant in Controls (default 01:00 to 05:00, Asia/Kolkata), with each
// source's next nightly refresh; a night skipped because the window closed shows on the connector card. Real API and database.
const platformUrl = new URL(process.env.DATABASE_URL_MIGRATE ?? ''); platformUrl.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`;
const appUrl = new URL(process.env.DATABASE_URL ?? ''); appUrl.pathname = platformUrl.pathname;
const pool = new Pool({ connectionString: platformUrl.toString() }); const appPool = new Pool({ connectionString: appUrl.toString() });
test.afterAll(async () => { await pool.end(); await appPool.end(); });

test('night_window_is_set_in_controls_and_a_skipped_night_shows_on_the_connector_card', async ({ page }) => {
  const tenantId = `night-${randomUUID()}`; const email = `${tenantId}@example.test`; const password = 'night-window-password';
  await createTenant(pool, { tenantId, name: 'Night', displayName: 'Reviewer', email, password });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/login?tenant=${tenantId}`); await page.getByLabel('Email').fill(email); await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Reviewer/ })).toBeVisible();
  const userId = await withTenant(pool, tenantId, async (db) => (await db.query<{ user_id: string }>('SELECT user_id FROM core.users WHERE tenant_id=$1', [tenantId])).rows[0]!.user_id);
  const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
  await withTenant(pool, tenantId, async (db) => { await db.query("UPDATE registry.connections SET display_name='Keystone copy' WHERE tenant_id=$1 AND connection_id=$2", [tenantId, connectionId]); await bookFirstNightly(db, tenantId, connectionId); });

  await page.goto(`/controls?connection=${connectionId}`);
  const card = page.getByRole('article', { name: 'Night window' });
  await expect(card.getByLabel('Night window starts')).toHaveValue('01:00');
  await expect(card.getByLabel('Night window ends')).toHaveValue('05:00');
  await expect(card.getByLabel('Night window time zone')).toHaveValue('Asia/Kolkata');
  await expect(card.locator('tbody tr').filter({ hasText: 'Keystone copy' })).toContainText('01:00');
  await card.getByLabel('Night window starts').fill('02:00'); await card.getByLabel('Night window ends').fill('04:00');
  await card.getByRole('button', { name: 'Save night window' }).click();
  await expect(card.getByRole('status')).toHaveText('Night window saved. Each source runs at its new slot from the next night.');
  await expect(card.locator('tbody tr').filter({ hasText: 'Keystone copy' })).toContainText('02:00');
  await card.scrollIntoViewIfNeeded(); await card.screenshot({ path: 'docs/acceptance/controls/night-window.png', animations: 'disabled' });
  const booked = await withTenant(pool, tenantId, async (db) => (await db.query<{ local: string }>("SELECT to_char(next_run_at AT TIME ZONE 'Asia/Kolkata','HH24:MI') AS local FROM profiler.nightly_schedules WHERE tenant_id=$1", [tenantId])).rows[0]!.local);
  expect(booked).toBe('02:00');

  // A night the worker missed: the card says so until a profile runs again.
  await withTenant(pool, tenantId, (db) => db.query("UPDATE profiler.nightly_schedules SET last_skipped_at=clock_timestamp() WHERE tenant_id=$1", [tenantId]));
  await page.goto('/connectors');
  await expect(page.locator('.connector-card').filter({ hasText: 'Keystone copy' })).toContainText('Nightly skipped: worker was not running during the night window.');
});

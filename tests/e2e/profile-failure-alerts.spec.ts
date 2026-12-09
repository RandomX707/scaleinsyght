import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { recordProfileProblem } from '@scaleinsyght/profiler';
import { createTenant } from '../../scripts/tenant-create.js';

// Decision 102 (10 Dec 2026): a profile that keeps failing or being skipped shows as one Approval matrix alert (since
// when, how many times, the last reason in plain words), with no Approve or Reject because it closes itself, and one
// notification for the admins and the source's owner. Real API and database; the alert is written as the worker writes it.
const platformUrl = new URL(process.env.DATABASE_URL_MIGRATE ?? ''); platformUrl.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`;
const appUrl = new URL(process.env.DATABASE_URL ?? ''); appUrl.pathname = platformUrl.pathname;
const pool = new Pool({ connectionString: platformUrl.toString() }); const appPool = new Pool({ connectionString: appUrl.toString() });
test.afterAll(async () => { await pool.end(); await appPool.end(); });

test('a_failing_source_shows_one_alert_in_the_approval_matrix_and_one_notification', async ({ page }) => {
  const tenantId = `profile-alert-${randomUUID()}`; const email = `${tenantId}@example.test`; const password = 'profile-alert-password';
  await createTenant(pool, { tenantId, name: 'Profile alerts', displayName: 'Reviewer', email, password });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/login?tenant=${tenantId}`); await page.getByLabel('Email').fill(email); await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Reviewer/ })).toBeVisible();
  const userId = await withTenant(pool, tenantId, async (db) => (await db.query<{ user_id: string }>('SELECT user_id FROM core.users WHERE tenant_id=$1', [tenantId])).rows[0]!.user_id);
  const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
  await withTenant(pool, tenantId, (db) => db.query("UPDATE registry.connections SET display_name='Riverside Aurora' WHERE tenant_id=$1 AND connection_id=$2", [tenantId, connectionId]));
  // A failed profile, then a nightly skipped for a suspended warehouse, then a night skipped because the window closed.
  await withTenant(appPool, tenantId, async (db) => {
    const job = (await db.query<{ job_id: string }>("INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state,phase,failure_code) VALUES($1,$2,'profile','FAILED','profiling','source_unreachable') RETURNING job_id", [tenantId, connectionId])).rows[0]!.job_id;
    await recordProfileProblem(db, { tenantId, connectionId, jobId: job, reason: 'source_unreachable', state: 'FAILED' });
    const nightly = (await db.query<{ job_id: string }>("INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state,phase,failure_code) VALUES($1,$2,'nightly','CANCELLED','listing','source_warehouse_suspended') RETURNING job_id", [tenantId, connectionId])).rows[0]!.job_id;
    await recordProfileProblem(db, { tenantId, connectionId, jobId: nightly, reason: 'source_warehouse_suspended', state: 'CANCELLED' });
    await recordProfileProblem(db, { tenantId, connectionId, jobId: null, reason: 'night_window_closed', state: 'SKIPPED' });
  });

  await page.goto('/approval-matrix');
  await page.getByRole('tab', { name: 'All', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: 'Riverside Aurora: no profile has completed since' });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('3 failed or skipped. Last reason: The nightly run was skipped because the worker was not running during the night window.');
  await expect(row).toContainText('Profile failing');
  await expect(row.getByRole('cell').nth(3)).toHaveText('Riverside Aurora');
  await expect(row).toContainText('Closes when a profile completes');
  await expect(row.getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Approve all/ })).toHaveCount(0);
  await page.screenshot({ path: 'docs/acceptance/approval/profile-alert.png', animations: 'disabled' });

  // One notification, from the first failure: repeats are counted in the alert, not sent again.
  await page.getByRole('button', { name: /^Notifications/ }).click();
  const panel = page.getByRole('complementary', { name: 'Notifications' });
  await expect(panel.getByText(/^Riverside Aurora: profile did not complete\. The server couldn’t be reached\./)).toHaveCount(1);
  await expect(panel.getByText(/Riverside Aurora: (profile did not complete|Nightly skipped)/)).toHaveCount(1);
});

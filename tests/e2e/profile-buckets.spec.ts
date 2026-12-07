import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { createTenant } from '../../scripts/tenant-create.js';

// 7 Dec 2026, 4284: test_emr's 32 objects the login cannot read were counted under both "Listed only" and "Not
// accessible" ("Listed only" was listed minus profiled). Each object is in one bucket: listed only is what scope says to
// list, not accessible is what the login cannot read. Real API and database.
const platformUrl = new URL(process.env.DATABASE_URL_MIGRATE ?? ''); platformUrl.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`;
const appUrl = new URL(process.env.DATABASE_URL ?? ''); appUrl.pathname = platformUrl.pathname;
const pool = new Pool({ connectionString: platformUrl.toString() }); const appPool = new Pool({ connectionString: appUrl.toString() });
test.afterAll(async () => { await pool.end(); await appPool.end(); });

test('profile_buckets_count_each_object_once_listed_only_is_scope_and_not_accessible_is_the_login', async ({ page }) => {
  const tenantId = `buckets-${randomUUID()}`; const email = `${tenantId}@example.test`; const password = 'profile-buckets-password';
  await createTenant(pool, { tenantId, name: 'Buckets', displayName: 'Reviewer', email, password });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/login?tenant=${tenantId}`); await page.getByLabel('Email').fill(email); await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Reviewer/ })).toBeVisible();
  const userId = await withTenant(pool, tenantId, async (db) => (await db.query<{ user_id: string }>('SELECT user_id FROM core.users WHERE tenant_id=$1', [tenantId])).rows[0]!.user_id);
  const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
  await withTenant(pool, tenantId, async (db) => {
    // 6 objects: 2 profiled, 1 listed only and 1 excluded by scope, 2 this login cannot read.
    const job = (await db.query<{ job_id: string }>(`INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state,phase,listed_count,planned_count,profiled_count,inaccessible_count,created_at,updated_at)
      VALUES($1,$2,'discovery','COMPLETED','done',6,2,2,2,now()-interval '1 hour',now()-interval '50 minutes') RETURNING job_id`, [tenantId, connectionId])).rows[0]!.job_id;
    for (const [name, mode, state] of [['keystone.accounts', 'profile', 'COMPLETED'], ['keystone.orders', 'profile', 'COMPLETED'], ['keystone.audit', 'list_only', 'SKIPPED'], ['keystone.scratch', 'exclude', 'SKIPPED'],
      ['backup.copy_a', 'profile', 'INACCESSIBLE'], ['backup.copy_b', 'list_only', 'INACCESSIBLE']])
      await db.query("INSERT INTO profiler.job_objects(tenant_id,job_id,object_name,object_type,scope_mode,state) VALUES($1,$2,$3,'table',$4,$5)", [tenantId, job, name, mode, state]);
  });
  await page.goto(`/profile/${connectionId}`);
  const bucket = (label: string) => page.locator('.profile-categories article').filter({ hasText: label }).locator('strong');
  await expect(bucket('Listed only')).toHaveText('1');
  await expect(bucket('Not accessible')).toHaveText('2');
});

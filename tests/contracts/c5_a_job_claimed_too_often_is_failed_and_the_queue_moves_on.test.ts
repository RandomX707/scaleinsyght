import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { claimDiscovery } from '@scaleinsyght/profiler';
// DISCOVERY_MAX_CLAIMS in packages/profiler/src/discovery-jobs.ts.
const DISCOVERY_MAX_CLAIMS = 3;

// K46 (10 Dec 2026): a job claimed DISCOVERY_MAX_CLAIMS times (its workers died) is failed as discovery_abandoned and
// the claim moves on to the next job. Before the fix the FAILED update ran without the job's tenant; the new row is
// outside the worker claim policy (QUEUED or RUNNING only), so row-level security refused it, every claim threw on that
// same oldest job, and the worker, which claims across every tenant, could never claim any job again.
config({ path: '.env' });
function testUrl(key: 'DATABASE_URL' | 'DATABASE_URL_WORKER' | 'DATABASE_URL_MIGRATE') {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; PostgreSQL contract tests are never skipped`);
  const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString();
}
const app = new Pool({ connectionString: testUrl('DATABASE_URL'), max: 2 });
const worker = new Pool({ connectionString: testUrl('DATABASE_URL_WORKER'), max: 2 });
const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE'), max: 1 });
afterAll(async () => { await app.end(); await worker.end(); await migrate.end(); });

async function tenantWithTwoSources() {
  const tenantId = `k46-${randomUUID()}`;
  const userId = await withTenant(migrate, tenantId, async (db) => {
    await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
    return (await db.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id", [tenantId, `${tenantId}@synthetic.example`])).rows[0]!.user_id;
  });
  const first = (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId;
  const second = (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId;
  // Activation queues a profile per source; clear them so the test owns the queue.
  await withTenant(migrate, tenantId, (db) => db.query("UPDATE profiler.jobs SET state='CANCELLED',lease_expires_at=NULL WHERE tenant_id=$1 AND state IN ('QUEUED','RUNNING')", [tenantId]));
  return { tenantId, first, second };
}
const jobs = (tenantId: string) => withTenant(migrate, tenantId, async (db) => (await db.query<{ job_id: string; state: string; failure_code: string | null }>(
  "SELECT job_id,state,failure_code FROM profiler.jobs WHERE tenant_id=$1 AND state<>'CANCELLED' ORDER BY created_at", [tenantId])).rows);

describe('K46 a job claimed too often never blocks the queue', () => {
  for (const [label, stuck] of [
    ['queued', "'QUEUED',NULL"],
    ['running with an expired lease', "'RUNNING',clock_timestamp()-interval '1 minute'"],
  ] as const) {
    it(`c5_a_job_claimed_too_often_${label.replace(/ /g, '_')}_is_failed_as_abandoned_and_the_next_job_is_claimed`, async () => {
      const { tenantId, first, second } = await tenantWithTwoSources();
      const ids = await withTenant(migrate, tenantId, async (db) => ({
        stuck: (await db.query<{ job_id: string }>(`INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state,lease_expires_at,phase,claim_token,created_at)
          VALUES($1,$2,'nightly',${stuck},'listing',$3,clock_timestamp()-interval '1 hour') RETURNING job_id`, [tenantId, first, DISCOVERY_MAX_CLAIMS])).rows[0]!.job_id,
        next: (await db.query<{ job_id: string }>("INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state,phase,claim_token) VALUES($1,$2,'discovery','QUEUED','listing',0) RETURNING job_id", [tenantId, second])).rows[0]!.job_id,
      }));
      const claimed = await claimDiscovery(worker, undefined, tenantId);
      expect(claimed).toMatchObject({ tenantId, jobId: ids.next, token: 1 });
      expect(await jobs(tenantId)).toEqual([
        { job_id: ids.stuck, state: 'FAILED', failure_code: 'discovery_abandoned' },
        { job_id: ids.next, state: 'RUNNING', failure_code: null },
      ]);
    }, 60_000);
  }
});

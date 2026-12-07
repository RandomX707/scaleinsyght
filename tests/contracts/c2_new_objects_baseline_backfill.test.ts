import { afterAll, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { hashPassword } from '@scaleinsyght/api/server';
import { BASELINE_BACKFILL_SQL } from '../../packages/db/migrations/065_new_object_baselines.js';

// Decision 88: existing connections start from their last completed profile, never a failed or partial run. A whole
// schema first seen after the connection's first completed profile and within the 7 days before the migration is left
// out, so it is alerted about once (on 4284, test_emr's schema of 273 views first seen 5 Dec 2026); a new table in an
// existing schema stays known (test_emr's table first seen 2 Dec 2026).
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`); const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString(); };
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
afterAll(async () => { await appPool.end(); await migratePool.end(); });

it('c2_baseline_backfill_uses_the_last_completed_profile_and_leaves_out_only_a_recent_new_schema', async () => {
  const tenantId = `baseline-${randomUUID()}`;
  const userId = await withTenant(migratePool, tenantId, async (db) => {
    await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
    return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, `${tenantId}@synthetic.example`, hashPassword('synthetic-password')])).rows[0]!.user_id;
  });
  const older = (await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId;
  const newer = (await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId;
  const profile = (connectionId: string, state: string, daysAgo: number, objects: string[]) => withTenant(migratePool, tenantId, async (db) => {
    const job = (await db.query<{ job_id: string }>(
      `INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state,phase,created_at,updated_at) VALUES($1,$2,'discovery',$3,'done',now()-make_interval(days=>$4),now()-make_interval(days=>$4)+interval '20 minutes') RETURNING job_id`,
      [tenantId, connectionId, state, daysAgo])).rows[0]!.job_id;
    for (const name of objects) await db.query(`INSERT INTO profiler.job_objects(tenant_id,job_id,object_name,object_type,scope_mode,state) VALUES($1,$2,$3,'table','profile','COMPLETED')`, [tenantId, job, name]);
  });
  // A connection first profiled 20 days ago: a new table in its schema 10 days ago (known), a new schema 2 days ago
  // (alerted once), and a failed run yesterday that saw another schema (never used).
  await profile(older, 'COMPLETED', 20, ['emr.accounts']);
  await profile(older, 'COMPLETED', 10, ['emr.accounts', 'emr.zz_results']);
  await profile(older, 'COMPLETED', 2, ['emr.accounts', 'emr.zz_results', 'semantic.accounts', 'semantic.orders']);
  await profile(older, 'FAILED', 1, ['emr.accounts', 'other.items']);
  // Its functions: one in the known schema (known), one in the recent new schema (alerted once with it).
  const routine = (connectionId: string, name: string, daysAgo: number) => withTenant(migratePool, tenantId, (db) => db.query(
    `INSERT INTO graph.definitions(tenant_id,source_id,qualified_name,version,kind,scrubbed_text,encrypted,parameters,analysis,captured_at,active)
     VALUES($1,$2,$3,1,'function','SELECT 1',false,'[]'::jsonb,'{}'::jsonb,now()-make_interval(days=>$4),true)`, [tenantId, connectionId, name, daysAgo]));
  await routine(older, 'emr.order_total(p_id integer)', 20);
  await routine(older, 'semantic.refresh()', 2);
  // A connection first profiled 2 days ago: everything in its first profile is known, however recent.
  await profile(newer, 'COMPLETED', 2, ['harbor.items', 'harbor.orders']);
  await withTenant(migratePool, tenantId, async (db) => {
    await db.query('DELETE FROM registry.connection_baselines WHERE tenant_id=$1', [tenantId]);
    await db.query(BASELINE_BACKFILL_SQL);
  });
  const baselines = await withTenant(migratePool, tenantId, async (db) => new Map((await db.query<{ connection_id: string; known_objects: string[] }>(
    'SELECT connection_id,known_objects FROM registry.connection_baselines WHERE tenant_id=$1', [tenantId])).rows.map((row) => [row.connection_id, row.known_objects])));
  expect(baselines.get(older)).toEqual(['emr.accounts', 'emr.order_total(p_id integer)', 'emr.zz_results']);
  expect(baselines.get(newer)).toEqual(['harbor.items', 'harbor.orders']);
});

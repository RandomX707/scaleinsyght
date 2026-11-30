import { resolve } from 'node:path';
import { config } from 'dotenv';
import { Client } from 'pg';
import { adminUrl, backupUrl } from '@scaleinsyght/db';
import { readStamp, recordSpend, runLabel, stamp } from './spend-ledger.js';

config({ path: resolve(process.cwd(), '.env'), override: true });

// SI_TEST_DATABASE lets parallel worktrees use separate test databases (default si_test).
// Only names starting with si_test are accepted, so this script can never drop another database.
const testDatabase = process.env.SI_TEST_DATABASE ?? 'si_test';
if (!/^si_test(_[a-z0-9]+)*$/.test(testDatabase) || testDatabase.startsWith('si_testbed')) {
  throw new Error(`SI_TEST_DATABASE must be si_test or si_test_<suffix>; got ${testDatabase}`);
}

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required to prepare the real PostgreSQL contract-test database');
}

// Decision 74: si_admin, never the superuser. It acts as si_migrate (SET ROLE) only for what the owner must do.
const admin = new Client({ connectionString: adminUrl() });

try {
  await admin.connect();
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  throw new Error(`PostgreSQL is unreachable; check DATABASE_URL and local PostgreSQL availability. ${reason}`);
}

try {
  const state = await admin.query<{ owner: string }>(
    `SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1`,
    [testDatabase],
  );
  if (state.rowCount && state.rows[0]?.owner !== 'si_migrate') {
    throw new Error(`Refusing to reset ${testDatabase} because si_migrate does not own it`);
  }
  // Opt-in spend ledger: record this test database's model cost before it is dropped (SPEND_TALLY_FILE).
  // The line is labelled with the run that used the database (its stamp), not the run that is starting.
  if (state.rowCount && process.env.SPEND_TALLY_FILE) {
    const comment = (await admin.query<{ comment: string | null }>(`SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1`, [testDatabase])).rows[0]?.comment;
    const previous = readStamp(comment);
    // The ledger sums every tenant's model cost, which RLS hides from every other role: read-only si_backup (decision 74).
    const ledger = new Client({ connectionString: backupUrl(testDatabase) });
    try {
      await ledger.connect();
      const usage = (await ledger.query<{ calls: number; cost: string }>(`SELECT count(*)::int AS calls, coalesce(sum(cost_usd),0)::text AS cost FROM core.model_usage`)).rows[0]!;
      const line = recordSpend({ template: process.env.SPEND_TALLY_FILE, at: previous?.startedAt ?? new Date(), label: previous?.label ?? 'unlabelled run', costUsd: Number(usage.cost), calls: usage.calls, database: testDatabase });
      if (line) console.log(`Spend ledger: ${line.trim()}`);
    } catch (error) {
      // A database without core.model_usage (never migrated) has no spend to record.
      if (!(error instanceof Error && /model_usage|does not exist|permission denied for database/.test(error.message))) throw error;
    } finally { await ledger.end().catch(() => undefined); }
  }
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [testDatabase]);
  if (state.rowCount) { await admin.query('SET ROLE si_migrate'); await admin.query(`DROP DATABASE ${testDatabase}`); await admin.query('RESET ROLE'); }
  await admin.query(`CREATE DATABASE ${testDatabase} OWNER si_migrate`);
  await admin.query('SET ROLE si_migrate');
  await admin.query(`REVOKE CONNECT, TEMPORARY ON DATABASE ${testDatabase} FROM PUBLIC`);
  await admin.query(`GRANT TEMPORARY ON DATABASE ${testDatabase} TO si_migrate, si_app, si_worker`);
  await admin.query(`GRANT CONNECT ON DATABASE ${testDatabase} TO si_migrate, si_app, si_worker, si_backup, si_admin`);
  if (process.env.SPEND_TALLY_FILE) await admin.query(`COMMENT ON DATABASE ${testDatabase} IS ${admin.escapeLiteral(stamp(runLabel(), new Date()))}`);
  await admin.query('RESET ROLE');
  console.log(`Reset only ${testDatabase}; development database scale_insyght was not touched.`);
} finally {
  await admin.end();
}

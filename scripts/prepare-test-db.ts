import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config, parse } from 'dotenv';
import { Client } from 'pg';
import { adminUrl } from '@scaleinsyght/db';
import { describeBlocking, sessionsToHandle, type Session } from './test-db-sessions.js';

const envPath = resolve(process.cwd(), '.env');
const requestedDatabase = process.env.SI_TEST_DATABASE;
if (!lstatSync(envPath, { throwIfNoEntry: false })?.isFile()) process.exit(1);
const testDatabase = parse(readFileSync(envPath)).SI_TEST_DATABASE;
if (!testDatabase || !/^si_test(?:_[a-z0-9]+)*$/.test(testDatabase) || testDatabase.startsWith('si_testbed')) {
  process.exit(1);
}
if (requestedDatabase !== undefined && requestedDatabase !== testDatabase) {
  console.error(testDatabase);
  process.exit(1);
}
config({ path: envPath, override: true });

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
  // Model spend is tallied by the gateway as each live call is recorded (SPEND_TALLY_FILE); nothing is read here.
  // End only our own roles' sessions; autovacuum is left to DROP DATABASE; wait for anything else (test-db-sessions.ts).
  const sessions = async () => (await admin.query<Session>(`SELECT pid, usename, backend_type FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [testDatabase])).rows;
  for (let waited = 0; ; waited++) {
    const plan = sessionsToHandle(await sessions());
    if (plan.end.length) await admin.query('SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid', [plan.end]);
    if (!plan.waitFor.length) break;
    if (waited >= 30) throw new Error(describeBlocking(testDatabase, plan.waitFor));
    await new Promise((done) => setTimeout(done, 1_000));
  }
  if (state.rowCount) { await admin.query('SET ROLE si_migrate'); await admin.query(`DROP DATABASE ${testDatabase}`); await admin.query('RESET ROLE'); }
  await admin.query(`CREATE DATABASE ${testDatabase} OWNER si_migrate`);
  await admin.query('SET ROLE si_migrate');
  await admin.query(`REVOKE CONNECT, TEMPORARY ON DATABASE ${testDatabase} FROM PUBLIC`);
  await admin.query(`GRANT TEMPORARY ON DATABASE ${testDatabase} TO si_migrate, si_app, si_worker`);
  await admin.query(`GRANT CONNECT ON DATABASE ${testDatabase} TO si_migrate, si_app, si_worker, si_backup, si_admin`);
  await admin.query('RESET ROLE');
  console.log(testDatabase);
} finally {
  await admin.end();
}

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { chmodSync, mkdirSync } from 'node:fs';
import { config as loadDotEnv } from 'dotenv';
import { Client, type ClientConfig } from 'pg';
import { backupEnvPath } from '@scaleinsyght/db';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const roleNames = ['si_migrate', 'si_app', 'si_worker'] as const;
const databaseNames = ['scale_insyght', 'si_test'] as const;
/** Testbed, sample and test-source databases that si_admin owns from now on (decision 74); the superuser created them before. */
const testbedDatabases = ['si_testbed_pg', 'si_sample_source', 'si_scale_pg', 'si_test_nightly_walkthrough', 'si_test_nightly_source'] as const;

/**
 * Decision 74. Every role logs in, is not a superuser and inherits nothing by default. si_admin can create databases
 * and roles but cannot bypass RLS; si_backup can bypass RLS but is read-only (pg_read_all_data) and creates nothing.
 */
export type RoleSpec = { createdb: boolean; createrole: boolean; bypassrls: boolean };
export const ROLE_SPECS: Record<string, RoleSpec> = {
  si_migrate: { createdb: false, createrole: false, bypassrls: false },
  si_app: { createdb: false, createrole: false, bypassrls: false },
  si_worker: { createdb: false, createrole: false, bypassrls: false },
  si_admin: { createdb: true, createrole: true, bypassrls: false },
  si_backup: { createdb: false, createrole: false, bypassrls: true },
};

export function roleAttributes(spec: RoleSpec): string {
  return ['LOGIN', 'NOSUPERUSER', spec.createdb ? 'CREATEDB' : 'NOCREATEDB', spec.createrole ? 'CREATEROLE' : 'NOCREATEROLE',
    'NOINHERIT', spec.bypassrls ? 'BYPASSRLS' : 'NOBYPASSRLS'].join(' ');
}

export function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

export function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function buildDatabaseUrl(
  role: string,
  password: string,
  database: string,
  port = 5432,
): string {
  const url = new URL(`postgresql://${role}@127.0.0.1:${port}/${database}`);
  url.password = password;
  return url.toString();
}

function localPassword(): string {
  return randomBytes(32).toString('base64url');
}

export function localArtifactMasterKey(): string {
  return randomBytes(32).toString('base64');
}

function createEnvFile(envPath: string, examplePath: string): void {
  if (existsSync(envPath)) return;

  const appPassword = localPassword();
  const workerPassword = localPassword();
  const migratePassword = localPassword();
  // When the environment already names si_admin's URL (CI), the new .env repeats it: scripts that load .env with
  // override must reach the same password the role was created with.
  const adminPassword = localPassword();
  const sessionSecret = randomBytes(48).toString('base64url');
  const contents = readFileSync(examplePath, 'utf8')
    .replace('si_app:replace-me@', `si_app:${appPassword}@`)
    .replace('si_worker:replace-me@', `si_worker:${workerPassword}@`)
    .replace('si_migrate:replace-me@', `si_migrate:${migratePassword}@`)
    .replace(/^DATABASE_URL_ADMIN=.*$/m, (line) => process.env.DATABASE_URL_ADMIN ? `DATABASE_URL_ADMIN=${process.env.DATABASE_URL_ADMIN}` : line.replace('si_admin:replace-me@', `si_admin:${adminPassword}@`))
    .replace('replace-with-a-random-local-secret', sessionSecret)
    .replace('replace-with-base64-for-a-random-32-byte-key', localArtifactMasterKey())
    // One volume per machine, outside any worktree, so every worktree sharing the database reads the same files.
    .replace('replace-with-an-absolute-path', resolve(homedir(), '.scaleinsyght', 'artifacts'));
  writeFileSync(envPath, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
}

function readRolePassword(urlValue: string | undefined, role: string, database = 'scale_insyght'): string {
  if (!urlValue) throw new Error(`Missing DATABASE_URL configuration for ${role}; check .env.example`);
  const url = new URL(urlValue);
  if (decodeURIComponent(url.username) !== role || url.pathname !== `/${database}`) {
    throw new Error(`Database URL for ${role} must point to the ${database} database`);
  }
  return decodeURIComponent(url.password);
}

/** An .env written before decision 74 has no DATABASE_URL_ADMIN: add one with a fresh password (dev and test only). */
function ensureAdminUrl(envPath: string): void {
  if (process.env.DATABASE_URL_ADMIN) return;
  const base = new URL(process.env.DATABASE_URL_MIGRATE ?? 'postgresql://127.0.0.1:5432/scale_insyght');
  const value = buildDatabaseUrl('si_admin', localPassword(), 'postgres', Number(base.port || 5432));
  writeFileSync(envPath, `${readFileSync(envPath, 'utf8').replace(/\n*$/, '\n')}DATABASE_URL_ADMIN=${value}\n`, { mode: 0o600 });
  process.env.DATABASE_URL_ADMIN = value;
}

/** si_backup's URL lives outside every worktree (decision 74), so no .env, and so no API or worker, ever loads it. */
function ensureBackupUrl(): string {
  const path = backupEnvPath();
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const base = new URL(process.env.DATABASE_URL_MIGRATE ?? 'postgresql://127.0.0.1:5432/scale_insyght');
    writeFileSync(path, `DATABASE_URL_BACKUP=${buildDatabaseUrl('si_backup', localPassword(), 'scale_insyght', Number(base.port || 5432))}\n`, { mode: 0o600, flag: 'wx' });
  }
  chmodSync(path, 0o600);
  const line = readFileSync(path, 'utf8').split(/\r?\n/).find((entry) => entry.startsWith('DATABASE_URL_BACKUP='));
  return readRolePassword(line?.slice('DATABASE_URL_BACKUP='.length), 'si_backup');
}

async function ensureRole(client: Client, role: string, password: string, syncPassword = false): Promise<void> {
  const spec = ROLE_SPECS[role]!;
  const existing = await client.query<{
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
    rolinherit: boolean;
    rolbypassrls: boolean;
  }>(
    `SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolbypassrls
       FROM pg_roles WHERE rolname = $1`,
    [role],
  );
  if (existing.rowCount) {
    const current = existing.rows[0]!;
    const valid = current.rolcanlogin && !current.rolsuper && current.rolcreatedb === spec.createdb
      && current.rolcreaterole === spec.createrole && !current.rolinherit && current.rolbypassrls === spec.bypassrls;
    if (!valid) throw new Error(`Existing role ${role} has privileges outside decision 74; refusing to change it`);
    // The operational roles take their password from this machine's configuration, so every worktree can share it.
    if (syncPassword) await client.query(`ALTER ROLE ${quoteIdentifier(role)} PASSWORD ${quoteLiteral(password)}`);
    return;
  }

  await client.query(`CREATE ROLE ${quoteIdentifier(role)} ${roleAttributes(spec)} PASSWORD ${quoteLiteral(password)}`);
}

async function ensureDatabase(client: Client, database: string): Promise<void> {
  const existing = await client.query<{ owner: string }>(
    `SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1`,
    [database],
  );
  if (existing.rowCount) {
    if (existing.rows[0]?.owner !== 'si_migrate') {
      throw new Error(`Existing database ${database} is not owned by si_migrate; refusing to modify it`);
    }
    return;
  }
  await client.query(`CREATE DATABASE ${quoteIdentifier(database)} OWNER ${quoteIdentifier('si_migrate')}`);
}

/** Decision 74: si_admin and si_backup, on development and test machines only. */
async function setupOperationalRoles(admin: Client, backupPassword: string): Promise<void> {
  await ensureRole(admin, 'si_admin', readRolePassword(process.env.DATABASE_URL_ADMIN, 'si_admin', 'postgres'), true);
  await ensureRole(admin, 'si_backup', backupPassword, true);
  // si_admin may act as si_migrate only by SET ROLE (to create, reset and drop the databases si_migrate owns): it does
  // not inherit si_migrate's rights, so it cannot connect to scale_insyght. It may end other sessions before a reset.
  await admin.query('GRANT si_migrate TO si_admin WITH INHERIT FALSE, SET TRUE');
  await admin.query('GRANT pg_signal_backend TO si_admin WITH INHERIT TRUE');
  // si_backup reads every table and sequence and nothing more; it is granted no CREATE anywhere and owns nothing.
  await admin.query('GRANT pg_read_all_data TO si_backup WITH INHERIT TRUE');
  // Roles the testbeds created before si_admin existed (si_testbed_reader and the like): si_admin may now manage them.
  const managed = await admin.query<{ rolname: string }>(`SELECT rolname FROM pg_roles WHERE rolname LIKE 'si\\_%' AND NOT rolsuper
    AND rolname NOT IN ('si_migrate','si_app','si_worker','si_admin','si_backup')`);
  for (const { rolname } of managed.rows) await admin.query(`GRANT ${quoteIdentifier(rolname)} TO si_admin WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`);

}

/** Decision 93: a deployment's si_backup, the same role as on a development machine, for its nightly backup only. */
async function setupDeploymentBackupRole(admin: Client, password: string): Promise<void> {
  await ensureRole(admin, 'si_backup', password, true);
  await admin.query('GRANT pg_read_all_data TO si_backup WITH INHERIT TRUE');
}

export async function setupDatabase(): Promise<void> {
  const envPath = resolve(root, '.env');
  createEnvFile(envPath, resolve(root, '.env.example'));
  loadDotEnv({ path: envPath, override: false });
  // A deployment (compose.yaml) has no si_admin: it is for development and test machines only. It has si_backup only
  // when SI_BACKUP_PASSWORD is set, for its nightly db-backup (decision 93), with access to scale_insyght alone.
  const deployment = process.env.SI_DEPLOYMENT === 'true';
  if (!deployment) ensureAdminUrl(envPath);
  const backupPassword = deployment ? null : ensureBackupUrl();
  const deploymentBackupPassword = deployment && process.env.SI_BACKUP_PASSWORD ? process.env.SI_BACKUP_PASSWORD : null;

  // Decision 74: this script is the only one that uses the PostgreSQL superuser (DATABASE_URL_SUPERUSER, or the local
  // account that owns the Homebrew service). Everything else uses si_admin, si_backup or the runtime roles.
  const superuser = (database: string): ClientConfig => process.env.DATABASE_URL_SUPERUSER
    ? { connectionString: Object.assign(new URL(process.env.DATABASE_URL_SUPERUSER), { pathname: `/${database}` }).toString() }
    : { host: process.env.PGHOST || '/tmp', port: Number(process.env.PGPORT || 5432), user: process.env.USER || process.env.LOGNAME, database };
  const admin = new Client(superuser('postgres'));

  await admin.connect();
  try {
    const identity = await admin.query<{ current_user: string; rolsuper: boolean }>(
      `SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    if (!identity.rows[0]?.rolsuper) {
      throw new Error('pnpm db:setup requires the local PostgreSQL superuser; connect as the macOS account that owns the Homebrew service');
    }

    const passwords = new Map([
      ['si_migrate', readRolePassword(process.env.DATABASE_URL_MIGRATE, 'si_migrate')],
      ['si_app', readRolePassword(process.env.DATABASE_URL, 'si_app')],
      ['si_worker', readRolePassword(process.env.DATABASE_URL_WORKER, 'si_worker')],
    ]);
    for (const role of roleNames) await ensureRole(admin, role, passwords.get(role)!);
    if (backupPassword !== null) await setupOperationalRoles(admin, backupPassword);
    if (deploymentBackupPassword !== null) await setupDeploymentBackupRole(admin, deploymentBackupPassword);

    for (const database of databaseNames) {
      await ensureDatabase(admin, database);
      // TEMPORARY is granted to PUBLIC by default; it is kept for the runtime roles only, so si_backup creates nothing.
      await admin.query(`REVOKE CONNECT, TEMPORARY ON DATABASE ${quoteIdentifier(database)} FROM PUBLIC`);
      await admin.query(`GRANT TEMPORARY ON DATABASE ${quoteIdentifier(database)} TO ${roleNames.map(quoteIdentifier).join(', ')}`);
      await admin.query(
        `GRANT CONNECT ON DATABASE ${quoteIdentifier(database)} TO ${[...roleNames, ...(backupPassword === null ? [] : ['si_backup', ...(database === 'scale_insyght' ? [] : ['si_admin'])]),
          ...(deploymentBackupPassword !== null && database === 'scale_insyght' ? ['si_backup'] : [])].map(quoteIdentifier).join(', ')}`,
      );
    }

    for (const database of backupPassword === null ? [] : testbedDatabases) {
      const owner = await admin.query<{ owner: string; rolsuper: boolean }>(
        `SELECT r.rolname AS owner, r.rolsuper FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE d.datname = $1`, [database]);
      const current = owner.rows[0];
      if (!current) continue;
      if (current.owner !== 'si_admin') {
        if (!current.rolsuper) throw new Error(`${database} is owned by ${current.owner}, not a superuser or si_admin; refusing to change it`);
        await admin.query(`ALTER DATABASE ${quoteIdentifier(database)} OWNER TO si_admin`);
      }
      // Objects still owned by a superuser move one statement at a time (a single transaction runs out of lock slots
      // on the scale testbed), and this runs on every setup, so an interrupted move completes next time.
      const inside = new Client(superuser(database));
      await inside.connect();
      try {
        const statements = await inside.query<{ statement: string }>(transferOwnershipSql());
        for (const { statement } of statements.rows) await inside.query(statement);
      } finally { await inside.end(); }
    }
  } finally {
    await admin.end();
  }

  console.log('Scale Insyght databases and runtime roles are ready.');
  console.log('Development data: scale_insyght. Integration and contract tests: si_test.');
  console.log(`Operational roles: si_admin (DATABASE_URL_ADMIN in .env) and si_backup (${backupEnvPath()}). Other worktrees need the same DATABASE_URL_ADMIN line.`);
}

/** The statements that move a testbed database's schemas, relations, routines and types from superusers to si_admin.
 *  Run inside that database, by the superuser, from this script only. Sequences owned by a column move with their table. */
export function transferOwnershipSql(): string {
  const user = `n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'`;
  const superusers = `(SELECT oid FROM pg_roles WHERE rolsuper)`;
  return `SELECT format('ALTER SCHEMA %I OWNER TO si_admin', n.nspname) AS statement, 1 AS step FROM pg_namespace n WHERE n.nspowner IN ${superusers} AND ${user}
  UNION ALL SELECT format('ALTER %s %I.%I OWNER TO si_admin', CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END, n.nspname, c.relname), 2
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relowner IN ${superusers} AND c.relkind IN ('r','p','v','m','f','S') AND ${user}
      AND NOT (c.relkind = 'S' AND EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a','i')))
      AND NOT c.relispartition
  UNION ALL SELECT format('ALTER ROUTINE %s OWNER TO si_admin', p.oid::regprocedure), 3 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.proowner IN ${superusers} AND ${user}
  UNION ALL SELECT format('ALTER %s %s OWNER TO si_admin', CASE WHEN t.typtype = 'd' THEN 'DOMAIN' ELSE 'TYPE' END, t.oid::regtype), 4
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typowner IN ${superusers} AND t.typtype IN ('e','d','r','m') AND ${user}
  ORDER BY step`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  setupDatabase().catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`Database setup failed: ${reason}`);
    process.exitCode = 1;
  });
}

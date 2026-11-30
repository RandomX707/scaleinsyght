import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { assertAllowedDatabase } from './database-allowlist.js';

/**
 * Decision 74: the operational roles. Neither is used by the API or the worker, which run as si_app and si_worker
 * (non-negotiable 4); only `pnpm db:setup` uses the local superuser.
 *   - si_admin (DATABASE_URL_ADMIN, dev and test .env files only): resets test databases, builds the testbeds and runs
 *     the tests that create roles. Not a superuser, no BYPASSRLS; it may act as si_migrate only by SET ROLE.
 *   - si_backup (DATABASE_URL_BACKUP, in ~/.scaleinsyght/backup.env, outside every worktree, so the API and the
 *     worker never load it): read-only, BYPASSRLS, owns nothing. Used by the backup step (and the spend ledger's read
 *     of a test database before it is reset).
 */
export const ADMIN_ROLE = 'si_admin';
export const BACKUP_ROLE = 'si_backup';
const OPERATIONAL_ROLES = new Set([ADMIN_ROLE, BACKUP_ROLE]);

const roleOf = (url: string) => decodeURIComponent(new URL(url).username);

/** si_admin's URL for one allowed database (the maintenance database by default). Never falls back to the superuser. */
export function adminUrl(database = 'postgres'): string {
  const configured = process.env.DATABASE_URL_ADMIN;
  if (!configured) throw new Error('DATABASE_URL_ADMIN is required (the si_admin role); run pnpm db:setup to create it');
  if (roleOf(configured) !== ADMIN_ROLE) throw new Error(`DATABASE_URL_ADMIN must use the ${ADMIN_ROLE} role, not the superuser or another role`);
  assertAllowedDatabase(database, { maintenance: database === 'postgres' });
  const url = new URL(configured); url.pathname = `/${database}`;
  return url.toString();
}

/** Where si_backup's URL lives: outside every worktree, so no .env (and so no API or worker) ever holds it. */
export function backupEnvPath(): string {
  return process.env.SCALEINSYGHT_BACKUP_ENV ?? resolve(homedir(), '.scaleinsyght', 'backup.env');
}

/** si_backup's URL for one allowed database, read from the backup file, never from process.env. */
export function backupUrl(database: string): string {
  const path = backupEnvPath();
  if (!existsSync(path)) throw new Error(`${path} is missing; run pnpm db:setup to create the si_backup role`);
  const line = readFileSync(path, 'utf8').split(/\r?\n/).find((entry) => entry.startsWith('DATABASE_URL_BACKUP='));
  if (!line) throw new Error(`${path} has no DATABASE_URL_BACKUP; run pnpm db:setup`);
  const configured = line.slice('DATABASE_URL_BACKUP='.length).trim();
  if (roleOf(configured) !== BACKUP_ROLE) throw new Error(`DATABASE_URL_BACKUP must use the ${BACKUP_ROLE} role`);
  assertAllowedDatabase(database);
  const url = new URL(configured); url.pathname = `/${database}`;
  return url.toString();
}

/**
 * The API and the worker call this before opening their pool: their database URL must be an allowed database and
 * must not use an operational role, and the backup URL must not be in their environment. Errors name the variable
 * and the role, never the URL.
 */
export function assertRuntimeDatabaseUrl(key: 'DATABASE_URL' | 'DATABASE_URL_WORKER', env: NodeJS.ProcessEnv = process.env): string {
  if (env.DATABASE_URL_BACKUP) throw new Error('runtime_role_refused: DATABASE_URL_BACKUP must never be in the API or worker environment');
  const value = env[key];
  if (!value) throw new Error(`${key} is required; set it in .env`);
  assertAllowedDatabase(value);
  const role = roleOf(value);
  if (OPERATIONAL_ROLES.has(role)) throw new Error(`runtime_role_refused: ${key} uses ${role}, an operational role; the API and worker run as si_app and si_worker`);
  return value;
}

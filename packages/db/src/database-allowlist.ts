/**
 * The only PostgreSQL databases Scale Insyght tooling may connect to (known issue K17, 30 Nov 2026). The local server
 * also holds other projects' databases, including INSYGHT's, which must never get a connection (non-negotiable 1).
 *   - scale_insyght: the application database (the review app on 4284 and CI).
 *   - si_*: test databases (si_test, si_test_<worktree>), the testbeds (si_testbed_pg, si_testbed_sqlserver,
 *     si_scale_pg) and the sample source (si_sample_source).
 *   - postgres: the maintenance database, only for the admin steps that create or drop the databases above, and only
 *     when the caller says so ({ maintenance: true }).
 * Database names always come from configuration (.env URLs, SI_TEST_DATABASE) or a constant in the script; no tool
 * lists the server's databases. tests/unit/database-allowlist.test.ts enforces both.
 */
export const ALLOWED_DATABASE = /^(scale_insyght|si_[a-z0-9_]+)$/;
export const MAINTENANCE_DATABASE = 'postgres';

/** The database a PostgreSQL URL names (its path), or the name itself when given a bare name. */
export function databaseNameOf(urlOrName: string): string {
  if (!/^postgres(ql)?:\/\//.test(urlOrName)) return urlOrName;
  return decodeURIComponent(new URL(urlOrName).pathname.replace(/^\//, ''));
}

/** Throws `database_not_allowed` (naming the database, never the URL) unless the database is on the allowlist. */
export function assertAllowedDatabase(urlOrName: string, options: { maintenance?: boolean } = {}): string {
  const name = databaseNameOf(urlOrName);
  if (ALLOWED_DATABASE.test(name) || (options.maintenance === true && name === MAINTENANCE_DATABASE)) return name;
  throw new Error(`database_not_allowed: "${name}" is not a Scale Insyght database (allowed: scale_insyght, si_*)`);
}

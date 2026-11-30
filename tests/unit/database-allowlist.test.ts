import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALLOWED_DATABASE, MAINTENANCE_DATABASE, assertAllowedDatabase } from '@scaleinsyght/db';

/**
 * Known issue K17 (30 Nov 2026): a loop over every local database opened catalog connections to INSYGHT's database.
 * Tooling may only connect to Scale Insyght databases, named in configuration or as a constant, and never list the
 * server's databases. This scans every script and configuration file that opens connections.
 */
const ROOTS = ['scripts', 'testbed', 'tests/support', 'tests/e2e', 'tests/testbed', 'tests/contracts', 'tests/integration'];
const FILES = ['package.json', '.env.example', ...readdirSync('.github/workflows').map((file) => `.github/workflows/${file}`)];
const SOURCE = /\.(ts|mts|mjs|js|sh|sql|ya?ml|json)$/;
/** The admin steps that create, reset or drop allowed databases and so connect to the maintenance database. */
const MAINTENANCE_FILES = new Set([
  'scripts/db-setup.ts', 'scripts/prepare-test-db.ts', 'scripts/setup-sample-source.ts', 'scripts/backup-drill.ts',
  'scripts/testbed-dbt.ts', 'scripts/testbed-warehouse-login.ts', 'testbed/up.ts', 'testbed/scale/generate.ts',
  '.github/workflows/ci.yml',
  // si_admin's URL (decision 74) names the maintenance database it creates and resets the allowed ones from.
  '.env.example',
  // Tests that create a role or database through DATABASE_URL_ADMIN (falling back to the local maintenance database).
  'tests/e2e/real-product-s6-nightly.spec.ts', 'tests/testbed/c6_nightly_refresh.test.ts', 'tests/integration/phase6-backup-restore.test.ts',
  'tests/contracts/c2_postgres_activation_requires_read_only_role.test.ts', 'tests/contracts/c2_postgres_connector_survives_closed_connections.test.ts',
]);
/** A local TCP stub that speaks just enough of the protocol to stall; its "database" is not on any server. */
const STUB_SERVER_FILES = new Set(['tests/support/stalled-postgres.ts']);

function walk(dir: string): string[] {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return []; }
  return entries.flatMap((entry) => {
    const path = join(dir, entry);
    if (entry === 'node_modules' || entry === 'target' || entry === 'results' || entry.startsWith('.')) return [];
    return statSync(path).isDirectory() ? walk(path) : SOURCE.test(entry) ? [path] : [];
  });
}

/** Statements that list databases: pg_database read without a single-name filter, psql -l, \l. */
export function listingFindings(file: string, text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/\bpg_database\b/g)) {
    const statement = text.slice(match.index, match.index + 240);
    // One named database (datname =), or a count of the databases one role owns (datdba =): neither lists names.
    if (!/datname\s*=\s*(\$\d+|'[a-z0-9_]+')|datdba\s*=/.test(statement)) found.push(`${file}: pg_database read without a datname = filter`);
  }
  if (/\bdatistemplate\b/.test(text)) found.push(`${file}: datistemplate (database listing)`);
  if (/\bpsql\b[^\n]*\s-l\b|\bpsql\b[^\n]*--list\b/.test(text)) found.push(`${file}: psql -l`);
  if (/(^|[\s'"`])\\l\+?(\s|$|['"`])/m.test(text)) found.push(`${file}: \\l`);
  return found;
}

/** Every database a file names: URL paths, pathname assignments, database constants, SI_TEST_DATABASE fallbacks, psql -d. */
export function namedDatabases(text: string): string[] {
  const names = [
    ...[...text.matchAll(/postgres(?:ql)?:\/\/[^\s'"`/]*\/([A-Za-z0-9_]+)(?=[\s'"`?]|$)/gm)].map((m) => m[1]!),
    // Pathname assignments on database URLs only; an app URL (appUrl, publicUrl) names a page, not a database.
    ...[...text.matchAll(/(\w+)\.pathname\s*=\s*['"`]\/([A-Za-z0-9_]+)['"`]/g)].filter((m) => !/app|public|web/i.test(m[1]!)).map((m) => m[2]!),
    ...[...text.matchAll(/\b(?:const|let)\s+(?:database|databaseName|testDatabase)\s*=\s*['"]([A-Za-z0-9_]+)['"]/g)].map((m) => m[1]!),
    ...[...text.matchAll(/SI_TEST_DATABASE\s*(?:\?\?|\|\||=|:)\s*['"]?([A-Za-z0-9_]+)/g)].map((m) => m[1]!),
    ...[...text.matchAll(/\b(?:psql|pg_dump|pg_restore|createdb|dropdb)\b[^\n]*?\s(?:-d|--dbname[= ])\s*['"]?([A-Za-z0-9_]+)/g)].map((m) => m[1]!),
  ];
  return [...new Set(names)];
}

export function nameFindings(file: string, text: string): string[] {
  if (STUB_SERVER_FILES.has(file)) return [];
  return namedDatabases(text).filter((name) => !(ALLOWED_DATABASE.test(name) || (name === MAINTENANCE_DATABASE && MAINTENANCE_FILES.has(file))))
    .map((name) => `${file}: connects to "${name}"`);
}

const files = () => [...ROOTS.flatMap(walk), ...FILES];

describe('database allowlist (known issue K17)', () => {
  it('database_allowlist_admits_only_scale_insyght_databases', () => {
    for (const name of ['scale_insyght', 'si_test', 'si_test_tb', 'si_testbed_pg', 'si_testbed_sqlserver', 'si_scale_pg', 'si_sample_source']) expect(assertAllowedDatabase(name)).toBe(name);
    expect(assertAllowedDatabase('postgresql://role@127.0.0.1:5432/si_test_cc')).toBe('si_test_cc');
    for (const name of ['insyght_dev', 'channel360_test', 'postgres', 'template1', 'scale_insyght_copy', 'SI_TEST']) expect(() => assertAllowedDatabase(name)).toThrow(/database_not_allowed/);
    expect(assertAllowedDatabase('postgres', { maintenance: true })).toBe('postgres');
    expect(() => assertAllowedDatabase('postgresql://role:secret@127.0.0.1/insyght_dev')).toThrow(/^database_not_allowed: "insyght_dev"/);
    expect(() => assertAllowedDatabase('postgresql://role:secret@127.0.0.1/insyght_dev')).not.toThrow(/secret/);
  });

  it('no_script_lists_the_servers_databases', () => {
    expect(files().flatMap((file) => listingFindings(file, readFileSync(file, 'utf8')))).toEqual([]);
  });

  it('every_script_connects_only_to_allowed_databases', () => {
    const scanned = files();
    expect(scanned.length).toBeGreaterThan(50);
    expect(scanned.flatMap((file) => nameFindings(file, readFileSync(file, 'utf8')))).toEqual([]);
  });

  it('the_scan_catches_planted_listings_and_foreign_names', () => {
    expect(listingFindings('planted.ts', 'SELECT datname FROM pg_database WHERE NOT datistemplate')).toHaveLength(2);
    expect(listingFindings('planted.sh', 'for d in $(psql -h 127.0.0.1 -At -l); do')).toHaveLength(1);
    expect(listingFindings('planted.ts', "SELECT 1 FROM pg_database WHERE datname=$1")).toEqual([]);
    expect(nameFindings('planted.sh', 'psql -h 127.0.0.1 -d insyght_dev -c "select 1"')).toEqual(['planted.sh: connects to "insyght_dev"']);
    expect(nameFindings('planted.ts', "const url = 'postgresql://reader@127.0.0.1:5432/channel360_test';")).toHaveLength(1);
    expect(nameFindings('planted.ts', "url.pathname = '/postgres';")).toHaveLength(1);
    expect(nameFindings('planted.ts', "appUrl.pathname = '/login';")).toEqual([]);
    expect(nameFindings('scripts/db-setup.ts', "url.pathname = '/postgres';")).toEqual([]);
    expect(nameFindings('planted.ts', "const database = 'si_testbed_pg'; process.env.SI_TEST_DATABASE ?? 'si_test'")).toEqual([]);
  });
});

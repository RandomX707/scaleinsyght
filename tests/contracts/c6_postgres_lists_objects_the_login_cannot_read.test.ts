import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { config } from 'dotenv';
import { Client, Pool } from 'pg';
import { adminUrl, withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { openNewObjects, runProfile } from '@scaleinsyght/profiler';
import { hashPassword } from '@scaleinsyght/api/server';
import { PostgresConnector, type ReadOnlyConnector } from '@scaleinsyght/connectors';

// Decision 88 follow-up (7 Dec 2026). On 4284, test_emr's login never saw 32 tables and views that other roles created
// without granting it access: information_schema.tables hides any table the login has no privilege on, so they were
// neither listed nor counted as not accessible, and raised no alert. They are now listed from the system catalog, by
// name and type only (non-negotiable 11), counted as not accessible, and alerted so someone can grant access.
config({ path: '.env' });
const database = process.env.SI_TEST_DATABASE ?? 'si_test';
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`); const parsed = new URL(value); parsed.pathname = `/${database}`; return parsed.toString(); };
const admin = new Client({ connectionString: adminUrl(database) });
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
const reader = `c6_reader_${nonce}`; const password = randomUUID();
const open = `c6_open_${nonce}`; const closed = `c6_closed_${nonce}`;
const readerUrl = () => { const value = new URL(url('DATABASE_URL_MIGRATE')); value.username = reader; value.password = password; return value.toString(); };

/** The reader's real connector, seeing only this test's two schemas. */
const connector = (): ReadOnlyConnector => {
  const real = new PostgresConnector({ connectionString: readerUrl(), statementTimeoutMs: 10_000 });
  const mine = <T extends { qualifiedName: string }>(items: T[]) => items.filter((item) => [open, closed].includes(item.qualifiedName.slice(0, item.qualifiedName.indexOf('.'))));
  return new Proxy(real, { get: (target, key) => {
    if (key === 'discover') return async (input: Parameters<ReadOnlyConnector['discover']>[0]) => {
      const found = await target.discover(input);
      const result = { ...found, objects: mine(found.objects), unchangedObjects: mine(found.unchangedObjects), listOnlyObjects: mine(found.listOnlyObjects), excludedObjects: mine(found.excludedObjects), inaccessibleObjects: mine(found.inaccessibleObjects) };
      const listed = result.objects.length + result.unchangedObjects.length + result.listOnlyObjects.length + result.excludedObjects.length;
      return { ...result, unchanged: result.unchangedObjects.length, coverage: { listed: listed + result.inaccessibleObjects.length, accessible: listed, inaccessible: result.inaccessibleObjects.length } };
    };
    if (key === 'viewDefinitions' || key === 'routines') return async () => [];
    const value = Reflect.get(target, key, target) as unknown; return typeof value === 'function' ? value.bind(target) : value;
  } }) as ReadOnlyConnector;
};

afterAll(async () => {
  await migratePool.query(`DROP SCHEMA IF EXISTS ${open} CASCADE; DROP SCHEMA IF EXISTS ${closed} CASCADE`).catch(() => undefined);
  await admin.query(`DROP ROLE IF EXISTS ${reader}`).catch(() => undefined);
  await admin.end().catch(() => undefined); await appPool.end(); await migratePool.end();
});

it('c6_objects_the_login_cannot_read_are_listed_by_name_counted_as_not_accessible_and_alerted', async () => {
  await admin.connect();
  await admin.query(`CREATE ROLE ${reader} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`);
  // Another role's objects: one granted table, one table and one view without a grant, and a schema the login cannot use.
  await migratePool.query(`GRANT CONNECT ON DATABASE ${database} TO ${reader};
    CREATE SCHEMA ${open}; GRANT USAGE ON SCHEMA ${open} TO ${reader};
    CREATE TABLE ${open}.granted(id integer PRIMARY KEY); INSERT INTO ${open}.granted SELECT generate_series(1, 10); GRANT SELECT ON ${open}.granted TO ${reader};
    CREATE TABLE ${open}.ungranted(id integer PRIMARY KEY); CREATE VIEW ${open}.ungranted_view AS SELECT id FROM ${open}.ungranted;
    CREATE SCHEMA ${closed}; CREATE TABLE ${closed}.backup_a(id integer); CREATE TABLE ${closed}.backup_b(id integer);
    ANALYZE ${open}.granted;`);
  const found = await connector().discover({ mode: 'profile' });
  expect(found.objects.map((object) => object.qualifiedName)).toEqual([`${open}.granted`]);
  expect(found.inaccessibleObjects.map((object) => `${object.qualifiedName}:${object.type}`).sort())
    .toEqual([`${closed}.backup_a:table`, `${closed}.backup_b:table`, `${open}.ungranted:table`, `${open}.ungranted_view:view`]);
  expect(found.coverage).toEqual({ listed: 5, accessible: 1, inaccessible: 4 });

  // Through a connection: the first profile counts them as not accessible; objects added later without a grant alert.
  const tenantId = `unreadable-${randomUUID()}`;
  const userId = await withTenant(migratePool, tenantId, async (db) => {
    await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
    return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, `${tenantId}@synthetic.example`, hashPassword('synthetic-password')])).rows[0]!.user_id;
  });
  const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
  const first = await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'discovery' });
  expect(first).toMatchObject({ listed: 5, profiled: 1, inaccessible: 4 });
  expect(await openNewObjects(appPool, tenantId, connectionId)).toEqual([]);
  await migratePool.query(`CREATE SCHEMA ${closed}_new; CREATE TABLE ${closed}_new.copy_a(id integer); CREATE TABLE ${closed}_new.copy_b(id integer)`);
  try {
    const wide = (): ReadOnlyConnector => { const inner = connector(); const real = new PostgresConnector({ connectionString: readerUrl(), statementTimeoutMs: 10_000 });
      return new Proxy(inner, { get: (target, key) => key === 'discover' ? async (input: Parameters<ReadOnlyConnector['discover']>[0]) => {
        const all = await real.discover(input); const base = await target.discover(input);
        const added = all.inaccessibleObjects.filter((object) => object.qualifiedName.startsWith(`${closed}_new.`));
        return { ...base, inaccessibleObjects: [...base.inaccessibleObjects, ...added], coverage: { ...base.coverage, listed: base.coverage.listed + added.length, inaccessible: base.coverage.inaccessible + added.length } };
      } : (() => { const value = Reflect.get(target, key, target) as unknown; return typeof value === 'function' ? value.bind(target) : value; })() }) as ReadOnlyConnector; };
    await runProfile(appPool, { tenantId, connectionId, connector: wide(), jobType: 'profile' });
    expect((await openNewObjects(appPool, tenantId, connectionId)).map(({ schema, status, newSchema, objects, tables }) => ({ schema, status, newSchema, objects, tables })))
      .toEqual([{ schema: `${closed}_new`, status: 'inaccessible', newSchema: true, objects: 2, tables: 2 }]);
  } finally { await migratePool.query(`DROP SCHEMA IF EXISTS ${closed}_new CASCADE`); }
}, 120_000);

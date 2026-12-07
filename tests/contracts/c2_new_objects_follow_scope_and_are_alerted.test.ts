import { afterAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { decideNewObjects, openNewObjects, runNextDiscovery, runProfile } from '@scaleinsyght/profiler';
import { hashPassword } from '@scaleinsyght/api/server';
import { createPostgresConnector, type ReadOnlyConnector } from '@scaleinsyght/connectors';

// Decision 88 (5 Dec 2026, amended 7 Dec 2026). On 4284 a schema of 273 views appeared in test_emr's database and was
// profiled without anyone being told. The scope chosen when connecting (and later in Controls) decides what is profiled:
// new objects inside scope (including "all schemas") are profiled with an alert; outside scope they are recorded by
// name and type only, with an alert asking whether to add them; "Hold new objects until approved" in Controls holds
// even those inside scope. Every profile after the first, whether or not Controls were ever saved.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE' | 'DATABASE_URL_WORKER') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`); const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString(); };
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
const workerPool = new Pool({ connectionString: url('DATABASE_URL_WORKER') });
const tag = randomUUID().replaceAll('-', '').slice(0, 8);
const [known, kept, listed, gone, added] = ['ka', 'kb', 'kc', 'kd', 'ke'].map((prefix) => `${prefix}_${tag}`) as [string, string, string, string, string];
const schemas = [known, kept, listed, gone, added];

/** The real PostgreSQL connector, seeing only the schemas currently in `visible`. */
const visible = new Set<string>();
const connector = (): ReadOnlyConnector => {
  const real = createPostgresConnector({ connectionString: url('DATABASE_URL_MIGRATE'), statementTimeoutMs: 10_000 });
  const mine = <T extends { qualifiedName: string }>(items: T[]) => items.filter((item) => visible.has(item.qualifiedName.slice(0, item.qualifiedName.indexOf('.'))));
  return new Proxy(real, { get: (target, key) => {
    if (key === 'discover') return async (input: Parameters<ReadOnlyConnector['discover']>[0]) => {
      const found = await target.discover(input);
      const result = { ...found, objects: mine(found.objects), unchangedObjects: mine(found.unchangedObjects), listOnlyObjects: mine(found.listOnlyObjects), excludedObjects: mine(found.excludedObjects), inaccessibleObjects: mine(found.inaccessibleObjects) };
      const listedCount = result.objects.length + result.unchangedObjects.length + result.listOnlyObjects.length + result.excludedObjects.length;
      return { ...result, unchanged: result.unchangedObjects.length, coverage: { listed: listedCount + result.inaccessibleObjects.length, accessible: listedCount, inaccessible: result.inaccessibleObjects.length } };
    };
    if (key === 'viewDefinitions') return async () => [];
    if (key === 'routines') return async () => (await target.routines!()).filter((routine) => visible.has(routine.qualifiedName.slice(0, routine.qualifiedName.indexOf('.'))));
    const value = Reflect.get(target, key, target) as unknown; return typeof value === 'function' ? value.bind(target) : value;
  } }) as ReadOnlyConnector;
};

async function tenantWithConnection(admin: boolean) {
  const tenantId = `new-objects-${randomUUID()}`;
  const userId = await withTenant(migratePool, tenantId, async (db) => {
    await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
    const user = (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, `${tenantId}@synthetic.example`, hashPassword('synthetic-password')])).rows[0]!.user_id;
    if (admin) await db.query("INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,allowed) VALUES($1,$2,'tenant.admin',true)", [tenantId, user]);
    return user;
  });
  const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
  return { tenantId, userId, connectionId };
}

/** Each object of the connection's latest job: its scope mode and state. */
const lastJob = (tenantId: string, connectionId: string) => withTenant(migratePool, tenantId, async (db) => new Map((await db.query<{ object_name: string; scope_mode: string; state: string }>(
  `SELECT object_name,scope_mode,state FROM profiler.job_objects WHERE tenant_id=$1 AND job_id=(SELECT job_id FROM profiler.jobs WHERE tenant_id=$1 AND connection_id=$2 ORDER BY created_at DESC LIMIT 1)`,
  [tenantId, connectionId])).rows.map((row) => [row.object_name, `${row.scope_mode}/${row.state}`])));
/** Profiled fields of one schema (an object recorded by name only has none). */
const fieldsIn = (tenantId: string, connectionId: string, schema: string) => withTenant(migratePool, tenantId, async (db) => Number((await db.query<{ n: string }>(
  "SELECT count(*)::text AS n FROM graph.assets WHERE tenant_id=$1 AND source_id=$2 AND asset_type='field' AND active AND qualified_name LIKE $3", [tenantId, connectionId, `${schema}.%`])).rows[0]!.n));
const alerts = async (tenantId: string, connectionId: string) => (await openNewObjects(appPool, tenantId, connectionId)).map(({ schema, status, newSchema, objects, tables, views }) => ({ schema, status, newSchema, objects, tables, views }));

describe('decision 88: scope decides what is profiled; new objects are always alerted', () => {
  afterAll(async () => { for (const schema of schemas) await migratePool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await appPool.end(); await migratePool.end(); await workerPool.end(); });

  it('c2_new_objects_inside_scope_are_profiled_with_an_alert_and_each_answer_does_what_it_says', async () => {
    for (const schema of schemas) await migratePool.query(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.accounts(account_id integer PRIMARY KEY, label text); INSERT INTO ${schema}.accounts SELECT n, 'a' || n FROM generate_series(1, 30) n;
      CREATE TABLE ${schema}.orders(order_id integer PRIMARY KEY, account_id integer); INSERT INTO ${schema}.orders SELECT n, 1 + n % 30 FROM generate_series(1, 60) n;
      CREATE VIEW ${schema}.recent_orders AS SELECT order_id FROM ${schema}.orders; ANALYZE ${schema}.accounts; ANALYZE ${schema}.orders;
      CREATE FUNCTION ${schema}.order_count() RETURNS bigint LANGUAGE sql STABLE AS 'SELECT count(*) FROM ${schema}.orders';`);
    // No scope stored and Controls never saved: "all schemas", as test_emr on 4284.
    const { tenantId, userId, connectionId } = await tenantWithConnection(true);

    // The first profile alerts about nothing: everything it finds is the connection's baseline.
    visible.clear(); visible.add(known);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'discovery' });
    expect(await alerts(tenantId, connectionId)).toEqual([]);

    // New schemas and a new table in a known schema appear: inside scope, so "Run profile now" profiles them, and alerts.
    for (const schema of [kept, listed, gone]) visible.add(schema);
    await migratePool.query(`CREATE TABLE ${known}.invoices(invoice_id integer PRIMARY KEY); INSERT INTO ${known}.invoices SELECT generate_series(1, 5); ANALYZE ${known}.invoices;
      CREATE PROCEDURE ${known}.close_invoices() LANGUAGE sql AS 'SELECT 1';`);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'profile' });
    const run = await lastJob(tenantId, connectionId);
    expect(run.get(`${known}.accounts`)).toBe('profile/COMPLETED');
    expect(run.get(`${known}.invoices`)).toBe('profile/COMPLETED');
    for (const schema of [kept, listed, gone]) { expect(run.get(`${schema}.accounts`)).toBe('profile/COMPLETED'); expect(await fieldsIn(tenantId, connectionId, schema)).toBeGreaterThan(0); }
    // New functions and procedures are recorded and alerted too (they matter for lineage), with no scope of their own;
    // the function that was there at the first profile is known.
    expect(await alerts(tenantId, connectionId)).toEqual([
      { schema: known, status: 'profiled', newSchema: false, objects: 1, tables: 1, views: 0 },
      { schema: known, status: 'recorded', newSchema: false, objects: 1, tables: 0, views: 0 },
      { schema: kept, status: 'profiled', newSchema: true, objects: 3, tables: 2, views: 1 },
      { schema: kept, status: 'recorded', newSchema: true, objects: 1, tables: 0, views: 0 },
      { schema: listed, status: 'profiled', newSchema: true, objects: 3, tables: 2, views: 1 },
      { schema: listed, status: 'recorded', newSchema: true, objects: 1, tables: 0, views: 0 },
      { schema: gone, status: 'profiled', newSchema: true, objects: 3, tables: 2, views: 1 },
      { schema: gone, status: 'recorded', newSchema: true, objects: 1, tables: 0, views: 0 }]);
    const notified = await withTenant(migratePool, tenantId, async (db) => { await db.query("SELECT set_config('app.principal_id',$1,true)", [userId]);
      return db.query<{ safe_summary: { schemas: Array<{ schema: string; status: string }> } }>("SELECT safe_summary FROM core.notifications WHERE tenant_id=$1 AND notification_type='new_objects'", [tenantId]); });
    expect(notified.rows).toHaveLength(1);
    expect(notified.rows[0]!.safe_summary.schemas.map((item) => `${item.schema}:${item.status}`)).toEqual([known, kept, listed, gone].flatMap((schema) => [`${schema}:profiled`, `${schema}:recorded`]));

    // A nightly run alerts about nothing twice.
    const ids = (await openNewObjects(appPool, tenantId, connectionId)).map((item) => item.findingId);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'nightly' });
    expect((await openNewObjects(appPool, tenantId, connectionId)).map((item) => item.findingId)).toEqual(ids);

    // Answering needs the tenant admin right, and only the actions offered for the alert's status.
    const open = await openNewObjects(appPool, tenantId, connectionId);
    const byName = new Map(open.filter((item) => item.status === 'profiled').map((item) => [item.schema, item.findingId]));
    const recorded = open.filter((item) => item.status === 'recorded');
    await expect(decideNewObjects(appPool, { tenantId, principalId: userId, findingId: recorded[0]!.findingId, choice: 'exclude' })).rejects.toThrow('new_objects_choice_not_offered');
    for (const item of recorded) await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: item.findingId, choice: 'keep' });
    const outsider = await tenantWithConnection(false);
    await expect(decideNewObjects(appPool, { tenantId: outsider.tenantId, principalId: outsider.userId, findingId: byName.get(kept)!, choice: 'keep' })).rejects.toThrow('tenant_admin_required');
    await expect(decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(kept)!, choice: 'ignore' })).rejects.toThrow('new_objects_choice_not_offered');
    await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(known)!, choice: 'keep' });
    await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(kept)!, choice: 'keep' });
    await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(listed)!, choice: 'list_only' });
    await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(gone)!, choice: 'exclude' });
    await expect(decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(gone)!, choice: 'keep' })).rejects.toThrow('finding_not_open');

    // Keep changes nothing; List only and Exclude apply from now on, as each object's own scope; nothing is alerted again.
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'profile' });
    const after = await lastJob(tenantId, connectionId);
    expect([after.get(`${known}.invoices`), after.get(`${kept}.accounts`), after.get(`${listed}.accounts`), after.get(`${gone}.accounts`)])
      .toEqual(['profile/COMPLETED', 'profile/COMPLETED', 'list_only/SKIPPED', 'exclude/SKIPPED']);
    const scopes = await withTenant(migratePool, tenantId, (db) => db.query<{ scope_mode: string; n: string }>('SELECT scope_mode,count(*)::text AS n FROM registry.connection_scopes WHERE tenant_id=$1 AND connection_id=$2 GROUP BY 1 ORDER BY 1', [tenantId, connectionId]));
    expect(scopes.rows.map((row) => `${row.scope_mode}:${row.n}`)).toEqual(['exclude:3', 'list_only:3']);
    expect(await alerts(tenantId, connectionId)).toEqual([]);
  }, 240_000);

  it('c2_new_objects_outside_scope_are_recorded_by_name_only_and_add_to_scope_profiles_only_them', async () => {
    // Activation chose one table, so the rest of the source is outside scope.
    const { tenantId, userId, connectionId } = await tenantWithConnection(true);
    await withTenant(migratePool, tenantId, (db) => db.query("INSERT INTO registry.connection_scopes(tenant_id,connection_id,qualified_name,object_type,scope_mode) VALUES($1,$2,$3,'table','profile')", [tenantId, connectionId, `${known}.accounts`]));
    visible.clear(); visible.add(known);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'discovery' });
    visible.add(added); visible.add(listed);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'profile' });
    const run = await lastJob(tenantId, connectionId);
    expect([run.get(`${known}.accounts`), run.get(`${known}.orders`), run.get(`${added}.accounts`)]).toEqual(['profile/COMPLETED', 'exclude/SKIPPED', 'exclude/SKIPPED']);
    expect(await fieldsIn(tenantId, connectionId, added)).toBe(0);
    // Their functions are recorded either way (no scope of their own).
    expect(await alerts(tenantId, connectionId)).toEqual([
      { schema: listed, status: 'outside', newSchema: true, objects: 3, tables: 2, views: 1 },
      { schema: listed, status: 'recorded', newSchema: true, objects: 1, tables: 0, views: 0 },
      { schema: added, status: 'outside', newSchema: true, objects: 3, tables: 2, views: 1 },
      { schema: added, status: 'recorded', newSchema: true, objects: 1, tables: 0, views: 0 }]);
    const open = await openNewObjects(appPool, tenantId, connectionId);
    for (const item of open.filter((alert) => alert.status === 'recorded')) await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: item.findingId, choice: 'keep' });
    const byName = new Map(open.filter((alert) => alert.status === 'outside').map((item) => [item.schema, item.findingId]));
    await expect(decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(added)!, choice: 'keep' })).rejects.toThrow('new_objects_choice_not_offered');
    const profiled = await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(added)!, choice: 'profile' });
    expect(profiled).toMatchObject({ choice: 'profile', jobId: expect.any(String) });
    await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(listed)!, choice: 'ignore' });
    // Add to scope and profile: a profile of only those objects; everything else is skipped and keeps its scope.
    while (await runNextDiscovery(workerPool, async () => connector(), tenantId)) { /* until none is queued */ }
    const only = await lastJob(tenantId, connectionId);
    expect([only.get(`${added}.accounts`), only.get(`${added}.orders`), only.get(`${known}.accounts`), only.get(`${known}.orders`), only.get(`${listed}.accounts`)])
      .toEqual(['profile/COMPLETED', 'profile/COMPLETED', 'profile/SKIPPED', 'exclude/SKIPPED', 'exclude/SKIPPED']);
    expect(await fieldsIn(tenantId, connectionId, added)).toBeGreaterThan(0);
    expect(await alerts(tenantId, connectionId)).toEqual([]);
  }, 240_000);

  it('c2_an_alert_answered_while_a_profile_runs_is_not_raised_again_by_that_profile', async () => {
    // 4284, 7 Dec 2026: OK was clicked 5 s after "Run profile now" started; the profile had read the known objects at its
    // start and raised the same alert again.
    const { tenantId, userId, connectionId } = await tenantWithConnection(true);
    visible.clear(); visible.add(known);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'discovery' });
    visible.add(added);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'profile' });
    const first = await openNewObjects(appPool, tenantId, connectionId);
    expect(first.map((item) => item.status).sort()).toEqual(['profiled', 'recorded']);
    // The next profile reads its scope, then each alert is answered while it is discovering.
    const answering = (): ReadOnlyConnector => { const inner = connector(); let answered = false;
      return new Proxy(inner, { get: (target, key) => key === 'discover' ? async (input: Parameters<ReadOnlyConnector['discover']>[0]) => {
        if (!answered) { answered = true; for (const item of first) await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: item.findingId, choice: 'keep' }); }
        return target.discover(input);
      } : (() => { const value = Reflect.get(target, key, target) as unknown; return typeof value === 'function' ? value.bind(target) : value; })() }) as ReadOnlyConnector; };
    await runProfile(appPool, { tenantId, connectionId, connector: answering(), jobType: 'profile' });
    expect(await openNewObjects(appPool, tenantId, connectionId)).toEqual([]);
  }, 240_000);

  it('c2_hold_new_objects_until_approved_holds_them_even_inside_scope', async () => {
    const { tenantId, userId, connectionId } = await tenantWithConnection(true);
    visible.clear(); visible.add(known);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'discovery' });
    // Controls saved with "Hold new objects until approved" (for warehouses that charge for queries).
    await withTenant(migratePool, tenantId, (db) => db.query(
      `INSERT INTO registry.connection_controls(tenant_id,connection_id,policy,known_objects,revision) SELECT $1,$2,$3::jsonb,known_objects,1 FROM registry.connection_baselines WHERE tenant_id=$1 AND connection_id=$2`,
      [tenantId, connectionId, JSON.stringify({ groups: {}, nameRules: [], columnRules: [], newObjects: 'approve', leavingScope: 'keep', approval: true })]));
    visible.add(added);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'nightly' });
    expect((await lastJob(tenantId, connectionId)).get(`${added}.accounts`)).toBe('list_only/SKIPPED');
    expect(await fieldsIn(tenantId, connectionId, added)).toBe(0);
    expect(await alerts(tenantId, connectionId)).toEqual([{ schema: added, status: 'held', newSchema: true, objects: 3, tables: 2, views: 1 },
      { schema: added, status: 'recorded', newSchema: true, objects: 1, tables: 0, views: 0 }]);
    const [alert] = await openNewObjects(appPool, tenantId, connectionId);
    await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: alert!.findingId, choice: 'profile' });
    while (await runNextDiscovery(workerPool, async () => connector(), tenantId)) { /* until none is queued */ }
    expect((await lastJob(tenantId, connectionId)).get(`${added}.accounts`)).toBe('profile/COMPLETED');
  }, 240_000);
});

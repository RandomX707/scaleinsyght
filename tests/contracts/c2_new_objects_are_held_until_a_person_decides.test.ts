import { afterAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { decideNewObjects, openNewObjects, runNextDiscovery, runProfile } from '@scaleinsyght/profiler';
import { hashPassword } from '@scaleinsyght/api/server';
import { createPostgresConnector, type ReadOnlyConnector } from '@scaleinsyght/connectors';

// Decision 88 (5 Dec 2026): on 4284 a schema that appeared in test_emr's database (273 tables) was profiled in full by
// "Run profile now", because the "Send new objects to the Approval matrix" default only applied once Controls had been
// saved, and only nightly runs asked. Now every connection keeps the objects it knew at its last completed profile;
// anything else is recorded by name and type only and asked about once per schema, whatever the job type.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE' | 'DATABASE_URL_WORKER') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`); const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString(); };
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
const workerPool = new Pool({ connectionString: url('DATABASE_URL_WORKER') });
const tag = randomUUID().replaceAll('-', '').slice(0, 8);
const [known, gone, listed, chosen, ruled] = ['ka', 'kb', 'kc', 'kd', 'ke'].map((prefix) => `${prefix}_${tag}`) as [string, string, string, string, string];
const schemas = [known, gone, listed, chosen, ruled];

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
    if (key === 'viewDefinitions' || key === 'routines') return async () => [];
    const value = Reflect.get(target, key, target) as unknown; return typeof value === 'function' ? value.bind(target) : value;
  } }) as ReadOnlyConnector;
};

async function tenantWithConnection(admin: boolean) {
  const tenantId = `held-${randomUUID()}`;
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
/** Profiled fields of one schema (a held table has none). */
const fieldsIn = (tenantId: string, connectionId: string, schema: string) => withTenant(migratePool, tenantId, async (db) => Number((await db.query<{ n: string }>(
  "SELECT count(*)::text AS n FROM graph.assets WHERE tenant_id=$1 AND source_id=$2 AND asset_type='field' AND active AND qualified_name LIKE $3", [tenantId, connectionId, `${schema}.%`])).rows[0]!.n));

describe('decision 88: new objects and schemas are held until a person decides', () => {
  afterAll(async () => { for (const schema of schemas) await migratePool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await appPool.end(); await migratePool.end(); await workerPool.end(); });

  it('c2_a_new_schema_between_two_profiles_is_held_and_each_choice_does_what_it_says', async () => {
    for (const schema of schemas) await migratePool.query(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.accounts(account_id integer PRIMARY KEY, label text); INSERT INTO ${schema}.accounts SELECT n, 'a' || n FROM generate_series(1, 30) n;
      CREATE TABLE ${schema}.orders(order_id integer PRIMARY KEY, account_id integer); INSERT INTO ${schema}.orders SELECT n, 1 + n % 30 FROM generate_series(1, 60) n; ANALYZE ${schema}.accounts; ANALYZE ${schema}.orders;`);
    const { tenantId, userId, connectionId } = await tenantWithConnection(true);

    // First profile: everything in scope is profiled and becomes the connection's baseline; nothing is asked.
    visible.clear(); visible.add(known);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'discovery' });
    expect(await openNewObjects(appPool, tenantId, connectionId)).toEqual([]);
    expect(await fieldsIn(tenantId, connectionId, known)).toBe(4);

    // New schemas and a new table in a known schema appear; "Run profile now" (a profile job) holds them all.
    for (const schema of [gone, listed, chosen]) visible.add(schema);
    await migratePool.query(`CREATE TABLE ${known}.invoices(invoice_id integer PRIMARY KEY); INSERT INTO ${known}.invoices SELECT generate_series(1, 5); ANALYZE ${known}.invoices;`);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'profile' });
    const held = await lastJob(tenantId, connectionId);
    expect(held.get(`${known}.accounts`)).toBe('profile/COMPLETED'); // existing scope is unaffected
    expect(held.get(`${known}.invoices`)).toBe('list_only/SKIPPED');
    for (const schema of [gone, listed, chosen]) {
      expect(held.get(`${schema}.accounts`)).toBe('list_only/SKIPPED');
      expect(await fieldsIn(tenantId, connectionId, schema)).toBe(0);
    }
    const questions = await openNewObjects(appPool, tenantId, connectionId);
    expect(questions.map(({ schema, newSchema, objects }) => ({ schema, newSchema, objects }))).toEqual([
      { schema: known, newSchema: false, objects: 1 }, { schema: gone, newSchema: true, objects: 2 }, { schema: listed, newSchema: true, objects: 2 }, { schema: chosen, newSchema: true, objects: 2 }]);
    // Notifications are visible to their own person only (as getNotifications reads them).
    const notified = await withTenant(migratePool, tenantId, async (db) => { await db.query("SELECT set_config('app.principal_id',$1,true)", [userId]);
      return db.query<{ safe_summary: { schemas: Array<{ schema: string }> } }>("SELECT safe_summary FROM core.notifications WHERE tenant_id=$1 AND notification_type='new_objects'", [tenantId]); });
    expect(notified.rows).toHaveLength(1);
    expect(notified.rows[0]!.safe_summary.schemas.map((item) => item.schema)).toEqual([known, gone, listed, chosen]);

    // A nightly run asks nothing twice: the same open questions, no new notification.
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'nightly' });
    expect((await openNewObjects(appPool, tenantId, connectionId)).map((item) => item.findingId)).toEqual(questions.map((item) => item.findingId));

    // Deciding needs the tenant admin right; a plain approve or reject cannot decide it.
    const outsider = await tenantWithConnection(false);
    await expect(decideNewObjects(appPool, { tenantId: outsider.tenantId, principalId: outsider.userId, findingId: questions[1]!.findingId, choice: 'exclude' })).rejects.toThrow('tenant_admin_required');

    const byName = new Map(questions.map((item) => [item.schema, item.findingId]));
    expect(await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(gone)!, choice: 'exclude' })).toEqual({ status: 'decided', choice: 'exclude' });
    expect(await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(listed)!, choice: 'list_only' })).toEqual({ status: 'decided', choice: 'list_only' });
    expect(await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(known)!, choice: 'list_only' })).toMatchObject({ choice: 'list_only' });
    const profiled = await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(chosen)!, choice: 'profile' });
    expect(profiled).toMatchObject({ status: 'decided', choice: 'profile', jobId: expect.any(String) });
    await expect(decideNewObjects(appPool, { tenantId, principalId: userId, findingId: byName.get(chosen)!, choice: 'exclude' })).rejects.toThrow('finding_not_open');

    // Choosing Profile queues a profile of only those objects: they are profiled, everything else is skipped.
    while (await runNextDiscovery(workerPool, async () => connector(), tenantId)) { /* until none is queued */ }
    const after = await lastJob(tenantId, connectionId);
    expect(after.get(`${chosen}.accounts`)).toBe('profile/COMPLETED');
    expect(after.get(`${chosen}.orders`)).toBe('profile/COMPLETED');
    expect(after.get(`${known}.accounts`)).toBe('profile/SKIPPED');
    expect(after.get(`${gone}.accounts`)).toBe('exclude/SKIPPED');
    expect(after.get(`${listed}.accounts`)).toBe('list_only/SKIPPED');
    expect(after.get(`${known}.invoices`)).toBe('list_only/SKIPPED');
    expect(await fieldsIn(tenantId, connectionId, chosen)).toBe(4);
    expect(await fieldsIn(tenantId, connectionId, gone)).toBe(0);
    // List only and Exclude are recorded as per-object scope in Controls. Profile, on a connection without saved Controls
    // or a list of chosen objects, joins the known objects (profiled by default): an explicit "profile" list there would
    // mean "only these" and exclude the rest. Nothing decided is asked about again.
    const scopes = await withTenant(migratePool, tenantId, (db) => db.query<{ qualified_name: string; scope_mode: string }>('SELECT qualified_name,scope_mode FROM registry.connection_scopes WHERE tenant_id=$1 AND connection_id=$2 ORDER BY 1', [tenantId, connectionId]));
    expect(scopes.rows.map((row) => `${row.qualified_name}=${row.scope_mode}`)).toEqual([`${known}.invoices=list_only`, `${gone}.accounts=exclude`, `${gone}.orders=exclude`,
      `${listed}.accounts=list_only`, `${listed}.orders=list_only`]);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'profile' });
    expect(await openNewObjects(appPool, tenantId, connectionId)).toEqual([]);
    const full = await lastJob(tenantId, connectionId);
    expect(full.get(`${known}.accounts`)).toBe('profile/COMPLETED');
    expect(full.get(`${chosen}.accounts`)).toBe('profile/COMPLETED');
    expect(full.get(`${gone}.accounts`)).toBe('exclude/SKIPPED');
  }, 240_000);

  it('c2_a_connection_that_chose_objects_at_activation_keeps_its_scope', async () => {
    // Activation chose one table, so the rest of the source stays excluded; a new schema is held, and choosing Profile
    // adds exactly its objects.
    const { tenantId, userId, connectionId } = await tenantWithConnection(true);
    await withTenant(migratePool, tenantId, (db) => db.query("INSERT INTO registry.connection_scopes(tenant_id,connection_id,qualified_name,object_type,scope_mode) VALUES($1,$2,$3,'table','profile')", [tenantId, connectionId, `${known}.accounts`]));
    visible.clear(); visible.add(known);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'discovery' });
    expect((await lastJob(tenantId, connectionId)).get(`${known}.orders`)).toBe('exclude/SKIPPED');
    visible.add(chosen);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'profile' });
    const held = await lastJob(tenantId, connectionId);
    expect([held.get(`${known}.accounts`), held.get(`${known}.orders`), held.get(`${chosen}.accounts`)]).toEqual(['profile/COMPLETED', 'exclude/SKIPPED', 'list_only/SKIPPED']);
    const [question] = await openNewObjects(appPool, tenantId, connectionId);
    await decideNewObjects(appPool, { tenantId, principalId: userId, findingId: question!.findingId, choice: 'profile' });
    while (await runNextDiscovery(workerPool, async () => connector(), tenantId)) { /* until none is queued */ }
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'profile' });
    const after = await lastJob(tenantId, connectionId);
    expect([after.get(`${known}.accounts`), after.get(`${known}.orders`), after.get(`${chosen}.accounts`), after.get(`${chosen}.orders`)])
      .toEqual(['profile/COMPLETED', 'exclude/SKIPPED', 'profile/COMPLETED', 'profile/COMPLETED']);
  }, 240_000);

  it('c2_apply_name_rules_automatically_still_skips_the_question', async () => {
    const { tenantId, connectionId } = await tenantWithConnection(true);
    visible.clear(); visible.add(known);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'discovery' });
    // Controls saved with "Apply name rules automatically" and a rule that profiles the new schema.
    await withTenant(migratePool, tenantId, (db) => db.query(
      `INSERT INTO registry.connection_controls(tenant_id,connection_id,policy,known_objects,revision) SELECT $1,$2,$3::jsonb,known_objects,1 FROM registry.connection_baselines WHERE tenant_id=$1 AND connection_id=$2`,
      [tenantId, connectionId, JSON.stringify({ groups: {}, nameRules: [{ pattern: `${ruled}.*`, mode: 'profile', reason: 'synthetic' }], columnRules: [], newObjects: 'rules', leavingScope: 'keep', approval: true })]));
    visible.add(ruled);
    await runProfile(appPool, { tenantId, connectionId, connector: connector(), jobType: 'profile' });
    expect((await lastJob(tenantId, connectionId)).get(`${ruled}.accounts`)).toBe('profile/COMPLETED');
    expect(await openNewObjects(appPool, tenantId, connectionId)).toEqual([]);
  }, 240_000);
});

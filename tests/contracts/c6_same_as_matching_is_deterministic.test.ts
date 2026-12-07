import { afterAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { matchTenantIdentifiers, queueDiscovery, runNextDiscovery, runProfile, whenProfilesFinished } from '@scaleinsyght/profiler';
import { hashPassword } from '@scaleinsyght/api/server';
import { createPostgresConnector, type ReadOnlyConnector } from '@scaleinsyght/connectors';

// K21: SAME_AS matches decided which cross-source candidates the planner was offered, and they differed between runs
// (different pairs, sometimes flipped), so cross-source requests could never replay. Matching now runs over every
// connection once the tenant's profiles have finished, chooses each field's best match from both sides with ties broken
// by name, and stores each pair in one direction. The same sources profiled twice, in opposite orders, give an
// identical SAME_AS list.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE' | 'DATABASE_URL_WORKER') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`); const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString(); };
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
const workerPool = new Pool({ connectionString: url('DATABASE_URL_WORKER') });
const tag = randomUUID().replaceAll('-', '').slice(0, 8);
// Two systems holding the same identifiers in two tables each: orders.encounter_id is a subset of encounters.encounter_id,
// so every field has two cross-source fields it fully overlaps, and which one is "best" depends on whose side is asked
// (the case that made the matches differ between runs).
const systems = [`sa_${tag}`, `sb_${tag}`];
/** The real PostgreSQL connector, seeing only one schema (one "system"). */
const only = (schema: string): ReadOnlyConnector => {
  const real = createPostgresConnector({ connectionString: url('DATABASE_URL_MIGRATE'), statementTimeoutMs: 10_000 });
  return new Proxy(real, { get: (target, key) => {
    if (key === 'discover') return async (input: Parameters<ReadOnlyConnector['discover']>[0]) => {
      const found = await target.discover(input); const mine = found.objects.filter((object) => object.qualifiedName.startsWith(`${schema}.`));
      return { ...found, objects: mine, unchangedObjects: [], listOnlyObjects: [], excludedObjects: [], inaccessibleObjects: [], coverage: { listed: mine.length, accessible: mine.length, inaccessible: 0 } };
    };
    if (key === 'viewDefinitions' || key === 'routines') return async () => [];
    const value = Reflect.get(target, key, target) as unknown; return typeof value === 'function' ? value.bind(target) : value;
  } }) as ReadOnlyConnector;
};

async function profileAll(order: 'forward' | 'reverse'): Promise<{ tenantId: string; list: string[] }> {
  const tenantId = `same-as-${order}-${randomUUID()}`;
  const userId = await withTenant(migratePool, tenantId, async (db) => {
    await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
    return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, `${tenantId}@synthetic.example`, hashPassword('synthetic-password')])).rows[0]!.user_id;
  });
  for (const schema of order === 'forward' ? systems : [...systems].reverse()) {
    const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
    // Matching runs after every profile here (no profile job is open), so earlier matches are made against a partly
    // profiled tenant and must be replaced by the same final list whatever the order.
    await runProfile(appPool, { tenantId, connectionId, connector: only(schema), jobType: 'discovery' });
  }
  return { tenantId, list: await sameAsList(tenantId) };
}
const sameAsList = (tenantId: string) => withTenant(migratePool, tenantId, async (db) => (await db.query<{ pair: string }>(
  `SELECT f.qualified_name||' -> '||t.qualified_name AS pair FROM graph.relationships r JOIN graph.assertions a ON a.tenant_id=r.tenant_id AND a.relationship_id=r.relationship_id AND a.valid_to IS NULL
   JOIN graph.assets f ON f.tenant_id=r.tenant_id AND f.asset_id=r.from_asset_id JOIN graph.assets t ON t.tenant_id=r.tenant_id AND t.asset_id=r.to_asset_id
   WHERE r.tenant_id=$1 AND r.relationship_type='SAME_AS' ORDER BY 1`, [tenantId])).rows.map((row) => row.pair));

describe('contract 6 deterministic SAME_AS matching (K21)', () => {
  afterAll(async () => { for (const schema of systems) await migratePool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await appPool.end(); await migratePool.end(); await workerPool.end(); });

  it('c6_profiling_the_same_sources_twice_gives_an_identical_same_as_list', async () => {
    process.env.ARTIFACT_MASTER_KEY ??= Buffer.alloc(32, 9).toString('base64');
    for (const schema of systems) await migratePool.query(`CREATE SCHEMA ${schema};
      CREATE TABLE ${schema}.encounters(encounter_id text PRIMARY KEY); COMMENT ON COLUMN ${schema}.encounters.encounter_id IS 'sensitivity:identifier';
      INSERT INTO ${schema}.encounters SELECT 'E' || lpad(n::text, 5, '0') FROM generate_series(1, 500) n;
      CREATE TABLE ${schema}.orders(encounter_id text NOT NULL REFERENCES ${schema}.encounters(encounter_id)); COMMENT ON COLUMN ${schema}.orders.encounter_id IS 'sensitivity:identifier';
      INSERT INTO ${schema}.orders SELECT 'E' || lpad((1 + n % 400)::text, 5, '0') FROM generate_series(1, 1200) n;
      ANALYZE ${schema}.encounters; ANALYZE ${schema}.orders;`);
    const forward = await profileAll('forward');
    const reverse = await profileAll('reverse');
    // K20: besides each field's closest twin, orders.encounter_id (a subset, declared as a key to encounters) matches
    // encounters.encounter_id across the two systems, because both belong to the encounters entities linked by the twins.
    const [a, b] = systems as [string, string];
    expect(forward.list).toEqual([`${a}.encounters.encounter_id -> ${b}.encounters.encounter_id`, `${a}.encounters.encounter_id -> ${b}.orders.encounter_id`,
      `${a}.orders.encounter_id -> ${b}.encounters.encounter_id`, `${a}.orders.encounter_id -> ${b}.orders.encounter_id`]);
    expect(reverse.list).toEqual(forward.list);
    // Each pair in one canonical direction: from the field whose qualified name sorts first.
    for (const pair of forward.list) { const [from, to] = pair.split(' -> ') as [string, string]; expect(from <= to, pair).toBe(true); }
    // Matching again changes nothing: the same pairs, and no new assertion.
    const count = async (tenantId: string) => withTenant(migratePool, tenantId, async (db) => Number((await db.query<{ n: string }>("SELECT count(*)::text AS n FROM graph.assertions a JOIN graph.relationships r USING(tenant_id,relationship_id) WHERE a.tenant_id=$1 AND r.relationship_type='SAME_AS'", [tenantId])).rows[0]!.n));
    const before = await count(forward.tenantId);
    await matchTenantIdentifiers(appPool, forward.tenantId);
    expect(await sameAsList(forward.tenantId)).toEqual(forward.list);
    expect(await count(forward.tenantId)).toBe(before);
  }, 180_000);

  it('c6_id_matching_runs_once_per_profile_job_with_the_same_matches', async () => {
    // Since K37 the worker matched twice in the last profile job (once after the ID agent, once in the follow-ups),
    // with the same inputs: about 4-6 minutes each on a large source. It now matches once, at the end of the job.
    process.env.ARTIFACT_MASTER_KEY ??= Buffer.alloc(32, 9).toString('base64');
    const tenantId = `same-as-once-${randomUUID()}`;
    const userId = await withTenant(migratePool, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, `${tenantId}@synthetic.example`, hashPassword('synthetic-password')])).rows[0]!.user_id;
    });
    const schemaOf = new Map<string, string>();
    for (const schema of systems) {
      const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
      schemaOf.set(connectionId, schema);
      await withTenant(appPool, tenantId, (db) => queueDiscovery(db, tenantId, connectionId));
    }
    // Both profiles queued: the first sees the second still open and leaves matching to it (K21).
    while (await runNextDiscovery(workerPool, async (_tenant, connectionId) => only(schemaOf.get(connectionId)!), tenantId)) { /* until none is queued */ }
    const jobs = await withTenant(migratePool, tenantId, (db) => db.query<{ state: string }>('SELECT state FROM profiler.jobs WHERE tenant_id=$1', [tenantId]));
    expect(jobs.rows.map((row) => row.state)).toEqual(['COMPLETED', 'COMPLETED']);
    const matchRuns = async () => withTenant(migratePool, tenantId, async (db) => (await db.query<{ matches: number }>(
      "SELECT (safe_payload->>'matches')::int AS matches FROM registry.events WHERE tenant_id=$1 AND event_type='agent_run' AND safe_payload->>'action'='match' ORDER BY created_at", [tenantId])).rows.map((row) => row.matches));
    expect(await matchRuns()).toEqual([4]);
    const [a, b] = systems as [string, string];
    const list = await sameAsList(tenantId);
    expect(list).toEqual([`${a}.encounters.encounter_id -> ${b}.encounters.encounter_id`, `${a}.encounters.encounter_id -> ${b}.orders.encounter_id`,
      `${a}.orders.encounter_id -> ${b}.encounters.encounter_id`, `${a}.orders.encounter_id -> ${b}.orders.encounter_id`]);
    // The removed second match, run as before: the same pairs and the same assertions, so dropping it changes no match.
    const assertions = async () => withTenant(migratePool, tenantId, async (db) => (await db.query<{ assertion_id: string }>(
      "SELECT a.assertion_id FROM graph.assertions a JOIN graph.relationships r USING(tenant_id,relationship_id) WHERE a.tenant_id=$1 AND r.relationship_type='SAME_AS' ORDER BY 1", [tenantId])).rows.map((row) => row.assertion_id));
    const before = await assertions();
    expect(await whenProfilesFinished(appPool, tenantId)).toEqual({ matches: 4 });
    expect(await sameAsList(tenantId)).toEqual(list);
    expect(await assertions()).toEqual(before);
  }, 180_000);

  it('c6_matching_is_skipped_when_nothing_it_reads_changed_and_gives_the_same_matches', async () => {
    // Approved 7 Dec 2026: on 4284 each nightly after test_emr ran a ~4 minute match with the same result. Matching is
    // skipped when the identifier fields, their fingerprints and the keyed fields are unchanged since the last match.
    const { tenantId, list } = await profileAll('forward');
    const actions = async () => withTenant(migratePool, tenantId, async (db) => (await db.query<{ action: string }>(
      "SELECT safe_payload->>'action' AS action FROM registry.events WHERE tenant_id=$1 AND event_type='agent_run' AND safe_payload->>'action' LIKE 'match%' ORDER BY created_at", [tenantId])).rows.map((row) => row.action));
    const assertions = async () => withTenant(migratePool, tenantId, async (db) => (await db.query<{ assertion_id: string }>(
      "SELECT a.assertion_id FROM graph.assertions a JOIN graph.relationships r USING(tenant_id,relationship_id) WHERE a.tenant_id=$1 AND r.relationship_type='SAME_AS' AND a.valid_to IS NULL ORDER BY 1", [tenantId])).rows.map((row) => row.assertion_id));
    const before = await actions(); const kept = await assertions();
    expect(before.at(-1)).toBe('match');
    // Nothing changed: skipped, with the same result.
    expect(await whenProfilesFinished(appPool, tenantId)).toEqual({ matches: list.length });
    expect((await actions()).slice(before.length)).toEqual(['match_skipped']);
    expect(await sameAsList(tenantId)).toEqual(list);
    // A full match on the same inputs (no stored signature) gives exactly what the skip kept.
    await withTenant(migratePool, tenantId, (db) => db.query('DELETE FROM graph.id_match_state WHERE tenant_id=$1', [tenantId]));
    expect(await whenProfilesFinished(appPool, tenantId)).toEqual({ matches: list.length });
    expect((await actions()).at(-1)).toBe('match');
    expect(await sameAsList(tenantId)).toEqual(list);
    expect(await assertions()).toEqual(kept);
    // New values in a source: its next profile changes that field's fingerprints, so the next match runs in full.
    const [, b] = systems as [string, string];
    await migratePool.query(`INSERT INTO ${b}.encounters SELECT 'E' || lpad(n::text, 5, '0') FROM generate_series(501, 520) n; ANALYZE ${b}.encounters;`);
    const connection = (await withTenant(migratePool, tenantId, (db) => db.query<{ connection_id: string }>(
      "SELECT c.connection_id FROM registry.connections c WHERE c.tenant_id=$1 AND c.status='active' AND EXISTS (SELECT 1 FROM graph.assets a WHERE a.tenant_id=c.tenant_id AND a.source_id=c.connection_id AND a.qualified_name LIKE $2)",
      [tenantId, `${b}.%`]))).rows[0]!.connection_id;
    const count = (await actions()).length;
    await runProfile(appPool, { tenantId, connectionId: connection, connector: only(b), jobType: 'profile' });
    expect((await actions()).slice(count)).toEqual(['match']);
  }, 180_000);

  it('c6_matching_waits_while_another_profile_of_the_tenant_is_open', async () => {
    const { tenantId } = await profileAll('forward');
    const connection = (await withTenant(migratePool, tenantId, (db) => db.query<{ connection_id: string }>("SELECT connection_id FROM registry.connections WHERE tenant_id=$1 AND status='active' LIMIT 1", [tenantId]))).rows[0]!.connection_id;
    const job = (await withTenant(migratePool, tenantId, (db) => db.query<{ job_id: string }>("INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state) VALUES($1,$2,'discovery','RUNNING') RETURNING job_id", [tenantId, connection]))).rows[0]!.job_id;
    expect(await whenProfilesFinished(appPool, tenantId)).toBeNull();
    expect(await whenProfilesFinished(appPool, tenantId, job)).toMatchObject({ matches: expect.any(Number) });
  }, 180_000);

  it('c6_identifiers_match_across_differently_named_tables_k20', async () => {
    // A third system that renamed its tables (pat_enc.enc_id): same values, no same-named table anywhere.
    const renamed = `sc_${tag}`;
    await migratePool.query(`CREATE SCHEMA ${renamed}; CREATE TABLE ${renamed}.pat_enc(enc_id text NOT NULL); COMMENT ON COLUMN ${renamed}.pat_enc.enc_id IS 'sensitivity:identifier';
      INSERT INTO ${renamed}.pat_enc SELECT 'E' || lpad(n::text, 5, '0') FROM generate_series(1, 450) n; ANALYZE ${renamed}.pat_enc;`);
    try {
      const tenantId = `same-as-renamed-${randomUUID()}`;
      const userId = await withTenant(migratePool, tenantId, async (db) => {
        await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
        return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, `${tenantId}@synthetic.example`, hashPassword('synthetic-password')])).rows[0]!.user_id;
      });
      for (const schema of [systems[0]!, renamed]) {
        const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
        await runProfile(appPool, { tenantId, connectionId, connector: only(schema), jobType: 'discovery' });
      }
      // 450 of pat_enc's values are among encounters' 500 (containment 1); orders' 400 are all among pat_enc's 450.
      expect(await sameAsList(tenantId)).toEqual([`${systems[0]}.encounters.encounter_id -> ${renamed}.pat_enc.enc_id`, `${systems[0]}.orders.encounter_id -> ${renamed}.pat_enc.enc_id`]);
    } finally { await migratePool.query(`DROP SCHEMA IF EXISTS ${renamed} CASCADE`); }
  }, 180_000);

  it('c6_unrelated_keys_with_overlapping_numbers_are_never_linked_k20', async () => {
    // Patient numbers 1-300 are all among encounter numbers 1-500 in both systems; only the same entity may match.
    const pair = [`pa_${tag}`, `pb_${tag}`];
    for (const schema of pair) await migratePool.query(`CREATE SCHEMA ${schema};
      CREATE TABLE ${schema}.patients(patient_id integer PRIMARY KEY); COMMENT ON COLUMN ${schema}.patients.patient_id IS 'sensitivity:identifier';
      INSERT INTO ${schema}.patients SELECT n FROM generate_series(1, 300) n;
      CREATE TABLE ${schema}.encounters(encounter_id integer PRIMARY KEY, patient_id integer NOT NULL REFERENCES ${schema}.patients(patient_id));
      COMMENT ON COLUMN ${schema}.encounters.encounter_id IS 'sensitivity:identifier'; COMMENT ON COLUMN ${schema}.encounters.patient_id IS 'sensitivity:identifier';
      INSERT INTO ${schema}.encounters SELECT n, 1 + n % 300 FROM generate_series(1, 500) n; ANALYZE ${schema}.patients; ANALYZE ${schema}.encounters;`);
    try {
      const tenantId = `same-as-numbers-${randomUUID()}`;
      const userId = await withTenant(migratePool, tenantId, async (db) => {
        await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
        return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, `${tenantId}@synthetic.example`, hashPassword('synthetic-password')])).rows[0]!.user_id;
      });
      for (const schema of pair) {
        const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
        await runProfile(appPool, { tenantId, connectionId, connector: only(schema), jobType: 'discovery' });
      }
      const list = await sameAsList(tenantId);
      expect(list).toContain(`${pair[0]}.encounters.encounter_id -> ${pair[1]}.encounters.encounter_id`);
      expect(list).toContain(`${pair[0]}.patients.patient_id -> ${pair[1]}.patients.patient_id`);
      for (const item of list) { const [from, to] = item.split(' -> ') as [string, string]; expect(from.endsWith('encounter_id') === to.endsWith('encounter_id'), item).toBe(true); }
    } finally { for (const schema of pair) await migratePool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
  }, 180_000);

  it('c6_unbroken_runs_with_different_names_and_no_shared_key_are_not_matched_decision_80', async () => {
    // Order numbers 1-1,500 contain encounter numbers 1-1,291 in both systems; nothing but the counters links them.
    const pair = [`ra_${tag}`, `rb_${tag}`];
    // As in the testbed, the second system's orders have no order number, so the first system's order_id has no twin
    // there and its closest set is the second system's encounter numbers.
    for (const schema of pair) await migratePool.query(`CREATE SCHEMA ${schema};
      CREATE TABLE ${schema}.encounters(encounter_id integer PRIMARY KEY); COMMENT ON COLUMN ${schema}.encounters.encounter_id IS 'sensitivity:identifier';
      INSERT INTO ${schema}.encounters SELECT n FROM generate_series(1, 1291) n;
      ${schema === pair[0] ? `CREATE TABLE ${schema}.orders(order_id integer PRIMARY KEY, encounter_id integer NOT NULL REFERENCES ${schema}.encounters(encounter_id));
      COMMENT ON COLUMN ${schema}.orders.order_id IS 'sensitivity:identifier'; INSERT INTO ${schema}.orders SELECT n, 1 + n % 804 FROM generate_series(1, 1500) n;`
      : `CREATE TABLE ${schema}.orders(encounter_id integer NOT NULL REFERENCES ${schema}.encounters(encounter_id)); INSERT INTO ${schema}.orders SELECT 1 + n % 804 FROM generate_series(1, 1500) n;`}
      COMMENT ON COLUMN ${schema}.orders.encounter_id IS 'sensitivity:identifier'; ANALYZE ${schema}.encounters; ANALYZE ${schema}.orders;`);
    try {
      const tenantId = `same-as-runs-${randomUUID()}`;
      const userId = await withTenant(migratePool, tenantId, async (db) => {
        await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
        return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, `${tenantId}@synthetic.example`, hashPassword('synthetic-password')])).rows[0]!.user_id;
      });
      for (const schema of pair) {
        const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
        await runProfile(appPool, { tenantId, connectionId, connector: only(schema), jobType: 'discovery' });
      }
      const runs = await withTenant(migratePool, tenantId, (db) => db.query<{ field_name: string; unbroken_run: boolean }>('SELECT field_name,unbroken_run FROM graph.id_fields WHERE tenant_id=$1 ORDER BY 1', [tenantId]));
      expect(runs.rows.filter((row) => row.field_name.endsWith('order_id') || row.field_name.endsWith('encounters.encounter_id')).every((row) => row.unbroken_run)).toBe(true);
      const list = await sameAsList(tenantId);
      const [a, b] = pair as [string, string];
      // Same column name: matched (twins, and orders.encounter_id keyed to encounters).
      expect(list).toEqual(expect.arrayContaining([`${a}.encounters.encounter_id -> ${b}.encounters.encounter_id`, `${a}.encounters.encounter_id -> ${b}.orders.encounter_id`,
        `${a}.orders.encounter_id -> ${b}.encounters.encounter_id`, `${a}.orders.encounter_id -> ${b}.orders.encounter_id`]));
      // Different names, no key to the same entity: never matched, though every encounter number is an order number.
      for (const item of list) expect(/order_id -> .*encounter_id|encounter_id -> .*order_id/.test(item), item).toBe(false);
    } finally { for (const schema of pair) await migratePool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
  }, 180_000);

  it('c6_a_whole_number_set_inside_an_unbroken_run_is_not_matched_without_a_shared_name_or_key_decision_80', async () => {
    // As in the testbed: the second system's orders reference only some encounters (not an unbroken run), and every one
    // of those numbers is inside the first system's order numbers 1-1,500.
    const pair = [`ua_${tag}`, `ub_${tag}`];
    await migratePool.query(`CREATE SCHEMA ${pair[0]}; CREATE TABLE ${pair[0]}.orders(order_id integer PRIMARY KEY); COMMENT ON COLUMN ${pair[0]}.orders.order_id IS 'sensitivity:identifier';
      INSERT INTO ${pair[0]}.orders SELECT n FROM generate_series(1, 1500) n; ANALYZE ${pair[0]}.orders;
      CREATE SCHEMA ${pair[1]}; CREATE TABLE ${pair[1]}.orders(encounter_id integer NOT NULL); COMMENT ON COLUMN ${pair[1]}.orders.encounter_id IS 'sensitivity:identifier';
      INSERT INTO ${pair[1]}.orders SELECT n FROM generate_series(1, 1291) n WHERE n % 3 <> 0; ANALYZE ${pair[1]}.orders;`);
    try {
      const tenantId = `same-as-subset-${randomUUID()}`;
      const userId = await withTenant(migratePool, tenantId, async (db) => {
        await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
        return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, `${tenantId}@synthetic.example`, hashPassword('synthetic-password')])).rows[0]!.user_id;
      });
      for (const schema of pair) {
        const { connectionId } = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
        await runProfile(appPool, { tenantId, connectionId, connector: only(schema), jobType: 'discovery' });
      }
      const flags = await withTenant(migratePool, tenantId, (db) => db.query<{ field_name: string; unbroken_run: boolean }>('SELECT field_name,unbroken_run FROM graph.id_fields WHERE tenant_id=$1 ORDER BY 1', [tenantId]));
      expect(flags.rows.map((row) => [row.field_name.split('.').slice(1).join('.'), row.unbroken_run])).toEqual([['orders.order_id', true], ['orders.encounter_id', false]]);
      expect(await sameAsList(tenantId)).toEqual([]);
    } finally { for (const schema of pair) await migratePool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
  }, 180_000);
});

import { afterAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Pool, type PoolClient } from 'pg';
import { buildServer, hashPassword } from '@scaleinsyght/api/server';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { decideFinding, inferProbableCopies, PROBABLE_COPY_COLLECTOR } from '@scaleinsyght/profiler';
import { answerLineageRequest, getLineageGraph } from '@scaleinsyght/graph';

// Decision 76, contract 6: a probable copy across connections is found from stored metadata alone, recorded per table and
// per column as inferred and unverified, shown in Lineage at once, offered in the Approval matrix, and can be flipped or
// rejected by anyone; nothing ever sets its verification, and inference never re-creates a link that was flipped or rejected.
config({ path: '.env' });
const run = promisify(execFile);
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE' | 'DATABASE_URL_WORKER') => {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`);
  const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString();
};
const appPool = new Pool({ connectionString: url('DATABASE_URL') });
const workerPool = new Pool({ connectionString: url('DATABASE_URL_WORKER') });
const migratePool = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });

type Column = { name: string; data_type: string };
async function dataset(db: PoolClient, tenantId: string, sourceId: string, name: string, columns: Column[], rowCount: number) {
  const id = (await db.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'dataset',$3,$4) RETURNING asset_id",
    [tenantId, sourceId, name, createHash('sha256').update(`${sourceId}\0${name}`).digest()])).rows[0]!.asset_id;
  await db.query('INSERT INTO graph.asset_versions(tenant_id,asset_id,version,structural_attributes,statistics) VALUES($1,$2,1,$3::jsonb,$4::jsonb)',
    [tenantId, id, JSON.stringify({ object_type: 'table', columns }), JSON.stringify({ row_count: rowCount })]);
  for (const column of columns) {
    const field = (await db.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'field',$3,$4) RETURNING asset_id",
      [tenantId, sourceId, `${name}.${column.name}`, createHash('sha256').update(`${sourceId}\0${name}.${column.name}`).digest()])).rows[0]!.asset_id;
    await db.query("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural','CONTAINS',$2,$3,'field')", [tenantId, id, field]);
  }
  return id;
}

describe('contract 6 probable copies (decision 76)', () => {
  afterAll(async () => { await appPool.end(); await workerPool.end(); await migratePool.end(); });

  it('c6_probable_copies_are_inferred_unverified_shown_and_reviewable', async () => {
    const tenantId = `probable-copy-${randomUUID()}`; const email = `${tenantId}@synthetic.example`; const password = 'synthetic-password';
    const userId = await withTenant(migratePool, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, email, hashPassword(password)])).rows[0]!.user_id;
    });
    const pg = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
    const sf = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'snowflake' });
    const ids = await withTenant(migratePool, tenantId, async (db) => {
      await db.query("UPDATE registry.connections SET display_name=CASE WHEN connector_type='postgres' THEN 'Keystone' ELSE 'Aurora Cloud' END WHERE tenant_id=$1", [tenantId]);
      const job = async (connectionId: string) => (await db.query<{ job_id: string }>("INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state) VALUES($1,$2,'discovery','COMPLETED') RETURNING job_id", [tenantId, connectionId])).rows[0]!.job_id;
      const pgColumns = [{ name: 'patient_id', data_type: 'integer' }, { name: 'name', data_type: 'text' }];
      const sfColumns = [{ name: 'PATIENT_ID', data_type: 'NUMBER' }, { name: 'NAME', data_type: 'TEXT' }];
      return {
        pgJob: await job(pg.connectionId), sfJob: await job(sf.connectionId),
        pgPatients: await dataset(db, tenantId, pg.connectionId, 'public.patients', pgColumns, 1000),
        sfPatients: await dataset(db, tenantId, sf.connectionId, 'RAW.PATIENTS', sfColumns, 1003),
        // Same name, different row counts: not a copy. Same name, one more column: not a copy.
        pgVisits: await dataset(db, tenantId, pg.connectionId, 'public.visits', pgColumns, 1000),
        sfVisits: await dataset(db, tenantId, sf.connectionId, 'RAW.VISITS', sfColumns, 5000),
        pgOrders: await dataset(db, tenantId, pg.connectionId, 'public.orders', pgColumns, 10),
        sfOrders: await dataset(db, tenantId, sf.connectionId, 'RAW.ORDERS', [...sfColumns, { name: '_LOADED_AT', data_type: 'TIMESTAMP_NTZ' }], 10),
      };
    });

    // Stored profile statistics (decision 76): a null rate that differs on patient_id; name is tagged, so never compared.
    await withTenant(migratePool, tenantId, async (db) => {
      for (const [table, column, tags, nullRate] of [['public.patients', 'patient_id', [], 0], ['public.patients', 'name', ['personal'], null], ['RAW.PATIENTS', 'PATIENT_ID', [], 0.031], ['RAW.PATIENTS', 'NAME', ['personal'], null]] as const) {
        const field = (await db.query<{ asset_id: string }>('SELECT asset_id FROM graph.assets WHERE tenant_id=$1 AND qualified_name=$2', [tenantId, `${table}.${column}`])).rows[0]!.asset_id;
        await db.query("INSERT INTO graph.asset_versions(tenant_id,asset_id,version,structural_attributes,statistics) VALUES($1,$2,1,'{}'::jsonb,'{}'::jsonb) ON CONFLICT DO NOTHING", [tenantId, field]);
        await db.query('INSERT INTO profiler.field_profiles(tenant_id,asset_id,profile_version,field_name,data_type,is_nullable,sensitivity_tags,null_rate,distinct_count) VALUES($1,$2,1,$3,$4,true,$5,$6,$7)',
          [tenantId, field, column, 'text', [...tags], nullRate, nullRate === null ? null : 1000]);
      }
    });
    // Inferred when the warehouse is profiled: from PostgreSQL to Snowflake, one table link and one per column.
    expect(await withTenant(workerPool, tenantId, (client) => inferProbableCopies(client, { tenantId, connectionId: sf.connectionId, jobId: ids.sfJob }))).toEqual({ tables: 1, columns: 2 });
    // Running again, or from the other side, records nothing new.
    expect(await withTenant(workerPool, tenantId, (client) => inferProbableCopies(client, { tenantId, connectionId: pg.connectionId, jobId: ids.pgJob }))).toEqual({ tables: 0, columns: 0 });
    const assertions = await withTenant(migratePool, tenantId, (db) => db.query<{ granularity: string; from_asset_id: string; to_asset_id: string; evidence_method: string; review_status: string; verification: string; transformation: { kind: string; direction: string } }>(
      `SELECT r.granularity,r.from_asset_id,r.to_asset_id,a.evidence_method,a.review_status,a.verification,a.transformation FROM graph.assertions a JOIN graph.relationships r USING(tenant_id,relationship_id)
       WHERE a.tenant_id=$1 AND a.collector_version=$2 AND r.family='data_flow' ORDER BY r.granularity`, [tenantId, PROBABLE_COPY_COLLECTOR]));
    expect(assertions.rows.map((row) => row.granularity)).toEqual(['dataset', 'field', 'field']);
    expect(assertions.rows.every((row) => row.evidence_method === 'inferred' && row.review_status === 'unreviewed' && row.verification === 'unverified' && row.transformation.kind === 'probable_copy' && row.transformation.direction === 'operational_to_warehouse')).toBe(true);
    expect(assertions.rows[0]).toMatchObject({ from_asset_id: ids.pgPatients, to_asset_id: ids.sfPatients });
    const evidence = await withTenant(migratePool, tenantId, (db) => db.query("SELECT safe_metadata FROM graph.evidence WHERE tenant_id=$1 AND evidence_type='probable_copy'", [tenantId]));
    expect(evidence.rows).toEqual([{ safe_metadata: expect.objectContaining({ from_row_count: 1000, to_row_count: 1003, columns: 2, from_table: 'public.patients', to_table: 'RAW.PATIENTS',
      differences: [{ column: 'patient_id', measure: 'null rate', from: '0%', to: '3.1%' }], not_compared: ['name'] }) }]);
    const explained = await withTenant(migratePool, tenantId, (db) => db.query<{ granularity: string; explanation: string }>(
      'SELECT r.granularity,a.explanation FROM graph.assertions a JOIN graph.relationships r USING(tenant_id,relationship_id) WHERE a.tenant_id=$1 AND a.collector_version=$2 ORDER BY r.granularity,a.explanation', [tenantId, PROBABLE_COPY_COLLECTOR]));
    expect(explained.rows[0]!.explanation).toMatch(/row counts that agree \(1,000 in Keystone, 1,003 in Aurora Cloud\)\. These columns differ: patient_id null rate 0% vs 3\.1%\. Not compared \(tagged sensitive, so no statistics are collected\): name\.$/);
    expect(explained.rows.slice(1).map((row) => row.explanation).sort()).toEqual([
      'Probable copy of the column of the same name; it differs: null rate 0% vs 3.1%.',
      'Probable copy of the column of the same name; not compared (tagged sensitive, so no statistics are collected).']);

    // Shown in Lineage at once (no approval), as inferred, unverified, with its direction.
    const graph = await getLineageGraph(appPool, tenantId);
    expect(graph.tableEdges).toEqual([expect.objectContaining({ from: ids.pgPatients, to: ids.sfPatients, method: 'inferred', verification: 'unverified', reviewStatus: 'unreviewed', probableCopy: { direction: 'operational_to_warehouse' } })]);
    expect(graph.columnEdges).toHaveLength(2);

    const server = await buildServer({ pool: appPool, sessionSecret: randomUUID() + randomUUID(), testAccounts: [{ tenantId, email }] });
    try {
      const cookie = String((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password } })).headers['set-cookie']).split(';')[0]!;
      // In the Approval matrix as an optional suggestion.
      const findings = (await server.inject({ method: 'GET', url: '/api/findings', headers: { cookie } })).json<{ findings: Array<{ findingId: string; kind: string; status: string; detail: Record<string, unknown> }> }>().findings;
      expect(findings).toEqual([expect.objectContaining({ kind: 'probable_copy', status: 'open', detail: expect.objectContaining({ fromTable: 'public.patients', toTable: 'RAW.PATIENTS', direction: 'operational_to_warehouse' }) })]);

      // Flip from the link's detail panel (a column link resolves to its table link): the old assertions end, the reverse is asserted.
      const flipped = await server.inject({ method: 'POST', url: `/api/lineage/probable-copies/${graph.columnEdges[0]!.relationshipId}/flip`, headers: { cookie } });
      expect(flipped.statusCode).toBe(200);
      const after = await getLineageGraph(appPool, tenantId);
      expect(after.tableEdges).toEqual([expect.objectContaining({ from: ids.sfPatients, to: ids.pgPatients, method: 'inferred', verification: 'unverified', probableCopy: { direction: 'set_by_person' } })]);
      expect(after.tableEdges[0]!.relationshipId).toBe(flipped.json<{ relationshipId: string }>().relationshipId);
      expect(after.columnEdges.every((edge) => edge.probableCopy?.direction === 'set_by_person')).toBe(true);
      const ended = await withTenant(migratePool, tenantId, (db) => db.query<{ n: number }>("SELECT count(*)::int AS n FROM graph.assertions WHERE tenant_id=$1 AND collector_version=$2 AND valid_to IS NOT NULL", [tenantId, PROBABLE_COPY_COLLECTOR]));
      expect(ended.rows[0]!.n).toBe(3); // kept for past dates, never deleted
      // Inference does not re-create the original direction.
      expect(await withTenant(workerPool, tenantId, (client) => inferProbableCopies(client, { tenantId, connectionId: sf.connectionId, jobId: ids.sfJob }))).toEqual({ tables: 0, columns: 0 });

      // Approving in the Approval matrix sets review status only, on the table and its columns.
      await decideFinding(appPool, { tenantId, principalId: userId, findingId: findings[0]!.findingId, decision: 'approved' });
      const reviewed = await withTenant(migratePool, tenantId, (db) => db.query<{ review_status: string; verification: string }>("SELECT review_status,verification FROM graph.assertions WHERE tenant_id=$1 AND collector_version=$2 AND valid_to IS NULL", [tenantId, PROBABLE_COPY_COLLECTOR]));
      expect(reviewed.rows).toEqual(Array(3).fill({ review_status: 'accepted', verification: 'unverified' }));

      // Rejected from the panel: gone from Lineage, kept in the graph, and never re-created.
      const rejected = await server.inject({ method: 'POST', url: `/api/lineage/probable-copies/${after.tableEdges[0]!.relationshipId}/reject`, headers: { cookie } });
      expect(rejected.statusCode).toBe(200);
      expect((await getLineageGraph(appPool, tenantId)).tableEdges).toEqual([]);
      expect((await server.inject({ method: 'POST', url: `/api/lineage/probable-copies/${after.tableEdges[0]!.relationshipId}/reject`, headers: { cookie } })).statusCode).toBe(404);
      expect((await server.inject({ method: 'POST', url: `/api/lineage/probable-copies/${after.tableEdges[0]!.relationshipId}/verify`, headers: { cookie } })).statusCode).toBe(404);

      // The backfill script (worker role, stored metadata only) leaves the rejected pair alone.
      const backfill = await run('node_modules/.bin/tsx', ['scripts/probable-copies.ts', '--tenant', tenantId], { env: { ...process.env, DATABASE_URL_WORKER: url('DATABASE_URL_WORKER') }, timeout: 60_000 });
      expect(backfill.stdout).toMatch(/Total: 0 probable copies, 0 column links/);
      const kept = await withTenant(migratePool, tenantId, (db) => db.query<{ n: number }>("SELECT count(*)::int AS n FROM graph.assertions WHERE tenant_id=$1 AND collector_version=$2", [tenantId, PROBABLE_COPY_COLLECTOR]));
      expect(kept.rows[0]!.n).toBe(6);
    } finally { await server.close(); }
  }, 120_000);

  it('c6_lineage_answers_never_walk_a_copy_with_direction_unknown', async () => {
    // Two operational sources holding the same table (the testbed's twins): a probable copy with direction unknown is
    // "same data in both", never upstream or downstream; a copy with a known direction is walked and says "probably".
    const tenantId = `copy-answer-${randomUUID()}`;
    const userId = await withTenant(migratePool, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, `${tenantId}@synthetic.example`, hashPassword('synthetic-password')])).rows[0]!.user_id;
    });
    const pg = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
    const ms = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'sql_server' });
    const sf = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'snowflake' });
    const jobs = await withTenant(migratePool, tenantId, async (db) => {
      await db.query("UPDATE registry.connections SET display_name=CASE connector_type WHEN 'postgres' THEN 'Keystone' WHEN 'sql_server' THEN 'Lumen' ELSE 'Aurora Cloud' END WHERE tenant_id=$1", [tenantId]);
      const job = async (connectionId: string) => (await db.query<{ job_id: string }>("INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state) VALUES($1,$2,'discovery','COMPLETED') RETURNING job_id", [tenantId, connectionId])).rows[0]!.job_id;
      await dataset(db, tenantId, pg.connectionId, 'public.orders', [{ name: 'amount', data_type: 'numeric' }], 1500);
      await dataset(db, tenantId, ms.connectionId, 'dbo.orders', [{ name: 'amount', data_type: 'decimal' }], 1500);
      await dataset(db, tenantId, sf.connectionId, 'RAW.ORDERS', [{ name: 'AMOUNT', data_type: 'NUMBER' }], 1500);
      return { ms: await job(ms.connectionId), sf: await job(sf.connectionId) };
    });
    await withTenant(workerPool, tenantId, (client) => inferProbableCopies(client, { tenantId, connectionId: ms.connectionId, jobId: jobs.ms }));
    await withTenant(workerPool, tenantId, (client) => inferProbableCopies(client, { tenantId, connectionId: sf.connectionId, jobId: jobs.sf }));
    const downstream = await answerLineageRequest(appPool, { tenantId, sourceId: pg.connectionId, sourceName: 'Keystone', asset: 'public.orders.amount', direction: 'downstream' });
    // Only the warehouse copy (operational to warehouse) is downstream; the SQL Server twin is stated, not counted.
    expect(downstream.value).toBe(1);
    expect(downstream.lineage.steps.map((step) => [step.to, step.how])).toEqual([['RAW.ORDERS.AMOUNT', 'Inferred, not verified: probably copied from public.orders.amount']]);
    expect(downstream.claims.map((claim) => claim.statement)).toContain('dbo.orders.amount holds the same data as public.orders.amount (probable copy, direction unknown; inferred, not verified), so it is not counted as downstream.');
    const upstream = await answerLineageRequest(appPool, { tenantId, sourceId: ms.connectionId, sourceName: 'Lumen', asset: 'dbo.orders.amount', direction: 'upstream' });
    expect(upstream.value).toBe(0);
    expect(upstream.claims.some((claim) => /^public\.orders\.amount holds the same data as dbo\.orders\.amount/.test(claim.statement))).toBe(true);
    expect(upstream.evidence.every((ref) => !/parsed from the source's view SQL/.test(ref.redacted_summary))).toBe(true);
  }, 60_000);

  it('c6_lineage_graph_loads_ordinary_edges_beside_probable_copies', async () => {
    // Regression (replay of #105): an edge with no probable-copy assertion aggregated its copy directions to NULL, and
    // the Lineage graph answered 500 for any tenant with ordinary lineage.
    const tenantId = `copy-mixed-${randomUUID()}`;
    const userId = await withTenant(migratePool, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, `${tenantId}@synthetic.example`, hashPassword('synthetic-password')])).rows[0]!.user_id;
    });
    const source = (await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres', sourceRef: `mixed-${randomUUID()}` })).connectionId;
    await withTenant(migratePool, tenantId, async (db) => {
      const base = await dataset(db, tenantId, source, 'public.orders', [{ name: 'id', data_type: 'integer' }], 10);
      const view = await dataset(db, tenantId, source, 'public.v_orders', [{ name: 'id', data_type: 'integer' }], 10);
      const relationship = (await db.query<{ relationship_id: string }>("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'data_flow','MAPS_TO',$2,$3,'dataset') RETURNING relationship_id", [tenantId, base, view])).rows[0]!.relationship_id;
      const evidence = (await db.query<{ evidence_id: string }>("INSERT INTO graph.evidence(tenant_id,evidence_type,safe_metadata) VALUES($1,'parsed_sql','{}'::jsonb) RETURNING evidence_id", [tenantId])).rows[0]!.evidence_id;
      await db.query(`INSERT INTO graph.assertions(tenant_id,relationship_id,evidence_method,review_status,verification,evidence_ids,confidence_score,explanation,transformation,collector_version,valid_from)
        VALUES($1,$2,'parsed','unreviewed','unverified',ARRAY[$3::uuid],1,'Parsed from the view SQL','{"kind":"derived"}'::jsonb,'sqlglot-test',clock_timestamp())`, [tenantId, relationship, evidence]);
    });
    const graph = await getLineageGraph(appPool, tenantId);
    expect(graph.tableEdges.map((edge) => ({ method: edge.method, probableCopy: edge.probableCopy }))).toEqual([{ method: 'parsed', probableCopy: null }]);
  }, 60_000);

  it('c6_probable_copy_backfill_records_existing_profiles', async () => {
    const tenantId = `probable-copy-backfill-${randomUUID()}`;
    const userId = await withTenant(migratePool, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'x') RETURNING user_id", [tenantId, `${tenantId}@synthetic.example`])).rows[0]!.user_id;
    });
    const pg = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'postgres' });
    const dbx = await activateConnection(appPool, { tenantId, principalId: userId, connectorType: 'databricks' });
    await withTenant(migratePool, tenantId, async (db) => {
      for (const connectionId of [pg.connectionId, dbx.connectionId]) await db.query("INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state) VALUES($1,$2,'discovery','COMPLETED')", [tenantId, connectionId]);
      for (let index = 0; index < 3; index++) {
        await dataset(db, tenantId, pg.connectionId, `public.t${index}`, [{ name: 'id', data_type: 'bigint' }], 100 + index);
        await dataset(db, tenantId, dbx.connectionId, `lake.t${index}`, [{ name: 'id', data_type: 'bigint' }], 100 + index);
      }
    });
    const backfill = await run('node_modules/.bin/tsx', ['scripts/probable-copies.ts', '--tenant', tenantId], { env: { ...process.env, DATABASE_URL_WORKER: url('DATABASE_URL_WORKER') }, timeout: 60_000 });
    expect(backfill.stdout).toMatch(/Total: 3 probable copies, 3 column links/);
    const graph = await getLineageGraph(appPool, tenantId);
    expect(graph.tableEdges.map((edge) => edge.probableCopy?.direction)).toEqual(['operational_to_warehouse', 'operational_to_warehouse', 'operational_to_warehouse']);
  }, 120_000);
});

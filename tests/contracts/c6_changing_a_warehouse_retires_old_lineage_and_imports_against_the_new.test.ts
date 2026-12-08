import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { importDbtArtifacts, importTableauWorkbook } from '@scaleinsyght/graph';
import { buildServer, hashPassword } from '@scaleinsyght/api/server';
import { createTenant } from '../../scripts/tenant-create.js';
import { startSqlParser } from '../support/sqlparse-server.js';

// Decision 89 (second PR, as approved by Yashaswi on 8 Dec 2026): a dbt project's warehouse is changed in Manage from its
// stored import with the existing relink step, no upload. In one transaction its lineage against the old warehouse becomes
// inactive (never deleted), each declared source is relinked in the new warehouse or stays an open gap, the change is
// audited and a model whose column lineage cannot be rebuilt from the stored import gets an open gap asking for a manifest.
// Tableau needs the workbook in the same step (its data sources' tables are recorded only in the .twb).
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`);
  const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString();
};
const app = new Pool({ connectionString: url('DATABASE_URL') }); const migrate = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
let parser: Awaited<ReturnType<typeof startSqlParser>>;
beforeAll(async () => { parser = await startSqlParser(); });
afterAll(async () => { parser?.stop(); await app.end(); await migrate.end(); });

// analytics.encounter_summary is the dbt model as materialized in each warehouse: its lineage edges end in the old
// warehouse's asset, which the new import never writes again, so only the warehouse change can retire them.
// public.claims exists only in the old warehouse: after the change it must stay an open gap, never shown as linked.
// analytics.encounter_rollup reads the summary model: its column lineage and that model-to-model step come from compiled
// SQL, which the stored import does not keep.
const TABLES: Record<string, string[]> = { 'public.encounters': ['encounter_id', 'department_id', 'admitted_at', 'discharged_at'], 'public.departments': ['department_id', 'department_name'], 'public.orders': ['order_id', 'order_type'],
  'analytics.encounter_summary': ['encounter_id'], 'analytics.encounter_rollup': ['encounter_id'] };
const OLD_ONLY: Record<string, string[]> = { 'public.claims': ['claim_id'] };
const manifest = {
  metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/manifest/v12.json' },
  sources: { 'source.fixture.ops.encounters': { schema: 'public', name: 'encounters' }, 'source.fixture.ops.claims': { schema: 'public', name: 'claims' } },
  nodes: {
    'model.fixture.encounter_summary': { resource_type: 'model', schema: 'analytics', name: 'encounter_summary', depends_on: { nodes: ['source.fixture.ops.encounters', 'source.fixture.ops.claims'] } },
    'model.fixture.encounter_rollup': { resource_type: 'model', schema: 'analytics', name: 'encounter_rollup', compiled_code: 'select encounter_id from analytics.encounter_summary', depends_on: { nodes: ['model.fixture.encounter_summary'] } },
  },
};
const catalog = { metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/catalog/v1.json' },
  nodes: { 'model.fixture.encounter_summary': { metadata: { schema: 'analytics', name: 'encounter_summary' }, columns: { encounter_id: { name: 'encounter_id', type: 'integer' } } },
    'model.fixture.encounter_rollup': { metadata: { schema: 'analytics', name: 'encounter_rollup' }, columns: { encounter_id: { name: 'encounter_id', type: 'integer' } } } }, sources: {} };

async function setUp() {
  const tenantId = `warehouse-${randomUUID()}`; const email = `admin@${tenantId}.synthetic.example`; const password = 'warehouse-change-password';
  const { userId } = await createTenant(migrate, { tenantId, name: 'Warehouse change', displayName: 'Admin', email, password });
  const old = (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId;
  const next = (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId;
  await withTenant(migrate, tenantId, async (db) => {
    for (const [id, name] of [[old, 'Keystone warehouse'], [next, 'Harbor warehouse']]) await db.query('UPDATE registry.connections SET display_name=$3 WHERE tenant_id=$1 AND connection_id=$2', [tenantId, id, name]);
    for (const source of [old, next]) for (const [table, columns] of Object.entries(source === old ? { ...TABLES, ...OLD_ONLY } : TABLES)) {
      const asset = async (type: string, name: string) => (await db.query<{ asset_id: string }>('INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,$3,$4,$5) RETURNING asset_id',
        [tenantId, source, type, name, createHash('sha256').update(`${source}:${name}`).digest()])).rows[0]!.asset_id;
      const dataset = await asset('dataset', table);
      for (const column of columns) await db.query("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural','CONTAINS',$2,$3,'field')", [tenantId, dataset, await asset('field', `${table}.${column}`)]);
    }
  });
  const server = await buildServer({ pool: app, sessionSecret: randomUUID() + randomUUID(), testAccounts: [{ tenantId, email }] });
  const cookie = String((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password } })).headers['set-cookie']).split(';')[0]!;
  return { tenantId, userId, old, next, server, cookie };
}

/** Assertions of the connection's collector touching each warehouse: how many, and how many are still current. */
const lineage = (tenantId: string, collectors: string[], warehouse: string) => withTenant(migrate, tenantId, async (db) => (await db.query<{ total: number; current: number }>(
  `SELECT count(*)::int AS total,count(*) FILTER (WHERE a.valid_to IS NULL)::int AS current FROM graph.assertions a JOIN graph.relationships r ON r.tenant_id=a.tenant_id AND r.relationship_id=a.relationship_id
   WHERE a.tenant_id=$1 AND a.collector_version=ANY($2::text[]) AND EXISTS (SELECT 1 FROM graph.assets x WHERE x.tenant_id=r.tenant_id AND x.asset_id IN (r.from_asset_id,r.to_asset_id) AND x.source_id=$3)`,
  [tenantId, collectors, warehouse])).rows[0]!);
const sourceRef = (tenantId: string, connectionId: string) => withTenant(migrate, tenantId, async (db) => (await db.query<{ source_ref: string }>('SELECT source_ref FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2', [tenantId, connectionId])).rows[0]!.source_ref);
const audits = (tenantId: string) => withTenant(migrate, tenantId, async (db) => (await db.query<{ safe_details: Record<string, string> }>("SELECT safe_details FROM core.activity_events WHERE tenant_id=$1 AND event_type='connection_warehouse_changed'", [tenantId])).rows);

describe('decision 89: changing a warehouse', () => {
  it('c6_changing_a_dbt_warehouse_relinks_from_the_stored_import_and_keeps_a_missing_source_as_an_open_gap', async () => {
    const { tenantId, userId, old, next, server, cookie } = await setUp();
    try {
      const dbt = (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'dbt', sourceRef: `warehouse:${old}` })).connectionId;
      await importDbtArtifacts(app, { tenantId, dbtConnectionId: dbt, warehouseConnectionId: old, warehouseType: 'postgres', manifest, catalog });
      const collectors = ['dbt-artifacts-v1', 'dbt-source-relink-v1'];
      const before = await lineage(tenantId, collectors, old);
      expect(before.current).toBeGreaterThan(0);
      const change = (payload: Record<string, unknown>) => server.inject({ method: 'POST', url: `/api/connections/${dbt}/warehouse`, headers: { cookie }, payload });
      // An import made before source dependencies were kept cannot be relinked: refused, and nothing changes.
      const stored = await withTenant(migrate, tenantId, async (db) => (await db.query<{ dbt_import: Record<string, unknown> }>('SELECT dbt_import FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2', [tenantId, dbt])).rows[0]!.dbt_import);
      await withTenant(migrate, tenantId, (db) => db.query("UPDATE registry.connections SET dbt_import=dbt_import-'sourceDependencies' WHERE tenant_id=$1 AND connection_id=$2", [tenantId, dbt]));
      expect((await change({ warehouseConnectionId: next })).json()).toEqual({ error: 'dbt_import_has_no_dependencies' });
      expect(await sourceRef(tenantId, dbt)).toBe(`warehouse:${old}`);
      expect(await lineage(tenantId, collectors, old)).toEqual(before);
      expect(await audits(tenantId)).toEqual([]);
      await withTenant(migrate, tenantId, (db) => db.query('UPDATE registry.connections SET dbt_import=$3::jsonb WHERE tenant_id=$1 AND connection_id=$2', [tenantId, dbt, JSON.stringify(stored)]));
      // No files: the project is relinked from its stored import. The old lineage is inactive but kept.
      const changed = await change({ warehouseConnectionId: next });
      expect(changed.statusCode).toBe(200);
      expect(changed.json().relinked).toEqual({ dependencies: 2, sourcesNotFound: ['public.claims'], modelsNeedingManifest: ['analytics.encounter_rollup'] });
      expect(await sourceRef(tenantId, dbt)).toBe(`warehouse:${next}`);
      expect(await lineage(tenantId, collectors, old)).toEqual({ total: before.total, current: 0 });
      expect(await audits(tenantId)).toEqual([{ safe_details: { from: old, to: next } }]);
      const view = await withTenant(migrate, tenantId, async (db) => ({
        // The declared source the new warehouse has is linked as declared, to the model as the new warehouse holds it.
        linked: (await db.query<{ source: string; model: string; method: string; verification: string | null }>(
          `SELECT s.qualified_name AS source,m.qualified_name AS model,a.evidence_method AS method,a.verification FROM graph.assertions a JOIN graph.relationships r USING (tenant_id,relationship_id)
           JOIN graph.assets s ON s.tenant_id=r.tenant_id AND s.asset_id=r.from_asset_id JOIN graph.assets m ON m.tenant_id=r.tenant_id AND m.asset_id=r.to_asset_id
           WHERE a.tenant_id=$1 AND a.valid_to IS NULL AND s.source_id=$2 AND m.source_id=$2 AND a.collector_version=ANY($3::text[]) ORDER BY 1,2`, [tenantId, next, collectors])).rows,
        // The source it lacks, and the model whose column lineage needs a manifest, are open gaps on the new warehouse's model.
        open: (await db.query<{ model: string; reason: string }>(
          `SELECT m.qualified_name AS model,g.reason FROM graph.gaps g JOIN graph.assets m ON m.tenant_id=g.tenant_id AND m.asset_id=g.between_asset_ids[1]
           WHERE g.tenant_id=$1 AND g.closed_by_assertion_id IS NULL AND m.source_id=$2 ORDER BY 1,2`, [tenantId, next])).rows,
      }));
      expect(view.linked).toEqual([{ source: 'public.encounters', model: 'analytics.encounter_summary', method: 'declared', verification: 'unverified' }]);
      expect(view.open).toEqual(expect.arrayContaining([
        { model: 'analytics.encounter_rollup', reason: 'Column lineage and steps from other models were read from a manifest built for Keystone warehouse; upload a manifest built for Harbor warehouse to trace them' },
        { model: 'analytics.encounter_summary', reason: 'dbt reads public.claims, which no connected source exposes' }]));
      expect(view.open.some((gap) => gap.reason.includes('public.encounters,'))).toBe(false);
      // The card says what was not found, and offers the optional upload until a manifest replaces the stored import.
      const card = () => server.inject({ method: 'GET', url: '/api/connections', headers: { cookie } }).then((response) => response.json().connections.find((item: { connectionId: string }) => item.connectionId === dbt));
      expect((await card()).warehouseChange).toEqual({ changedAt: expect.any(String), sourcesNotFound: 1, modelsNeedingManifest: 1 });
      // Uploading a manifest built for the new warehouse closes the column-lineage gap and clears the card's note.
      expect((await server.inject({ method: 'POST', url: `/api/connections/${dbt}/dbt-artifacts`, headers: { cookie }, payload: { manifest, catalog } })).statusCode).toBe(200);
      const after = await withTenant(migrate, tenantId, async (db) => (await db.query<{ reason: string }>(
        `SELECT g.reason FROM graph.gaps g JOIN graph.assets m ON m.tenant_id=g.tenant_id AND m.asset_id=g.between_asset_ids[1]
         WHERE g.tenant_id=$1 AND g.closed_by_assertion_id IS NULL AND m.qualified_name='analytics.encounter_rollup'`, [tenantId])).rows.map((row) => row.reason));
      expect(after.filter((reason) => reason.startsWith('Column lineage and steps'))).toEqual([]);
      expect((await card()).warehouseChange).toBeNull();
    } finally { await server.close(); }
  }, 120_000);

  it('c6_changing_a_tableau_warehouse_retires_old_lineage_without_deleting_it_and_imports_against_the_new_one', async () => {
    const { tenantId, userId, old, next, server, cookie } = await setUp();
    try {
      const tableau = (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'tableau', sourceRef: `warehouse:${old}` })).connectionId;
      const workbook = readFileSync('tests/golden/tableau/sample-operations.twb', 'utf8');
      await importTableauWorkbook(app, { tenantId, tableauConnectionId: tableau, warehouseConnectionId: old, warehouseType: 'postgres', workbookName: 'Operations', workbook });
      const before = await lineage(tenantId, ['tableau-twb-v1'], old);
      expect(before.current).toBeGreaterThan(0);
      const change = (payload: Record<string, unknown>) => server.inject({ method: 'POST', url: `/api/connections/${tableau}/warehouse`, headers: { cookie }, payload });
      expect((await change({ warehouseConnectionId: next })).json()).toEqual({ error: 'tableau_workbook_required' });
      expect((await change({ warehouseConnectionId: next, workbook: '<not-a-workbook/>' })).statusCode).toBe(400);
      expect(await sourceRef(tenantId, tableau)).toBe(`warehouse:${old}`);
      expect(await lineage(tenantId, ['tableau-twb-v1'], old)).toEqual(before);
      const changed = await change({ warehouseConnectionId: next, workbook });
      expect(changed.statusCode).toBe(200);
      expect(await sourceRef(tenantId, tableau)).toBe(`warehouse:${next}`);
      expect(await lineage(tenantId, ['tableau-twb-v1'], old)).toEqual({ total: before.total, current: 0 });
      expect((await lineage(tenantId, ['tableau-twb-v1'], next)).current).toBe(before.current);
      expect(await audits(tenantId)).toEqual([{ safe_details: { from: old, to: next } }]);
      // The same warehouse is not a change; a connection that is not a warehouse cannot be chosen.
      expect((await change({ warehouseConnectionId: next, workbook })).json()).toEqual({ error: 'warehouse_unchanged' });
      expect((await change({ warehouseConnectionId: tableau, workbook })).json()).toEqual({ error: 'warehouse_not_usable' });
    } finally { await server.close(); }
  }, 120_000);

  it('c6_a_warehouse_change_is_refused_to_a_member_and_to_a_change_made_at_the_same_time', async () => {
    const { tenantId, userId, old, next, server: first } = await setUp(); await first.close();
    const third = (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId;
    const admin = `admin@${tenantId}.synthetic.example`; const member = `member@${tenantId}.synthetic.example`; const password = 'warehouse-change-password';
    await withTenant(migrate, tenantId, (db) => db.query('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3)', [tenantId, member, hashPassword(password)]));
    const server = await buildServer({ pool: app, sessionSecret: randomUUID() + randomUUID(), testAccounts: [{ tenantId, email: admin }, { tenantId, email: member }] });
    const login = async (email: string) => String((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password } })).headers['set-cookie']).split(';')[0]!;
    const held = await migrate.connect();
    try {
      const dbt = (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'dbt', sourceRef: `warehouse:${old}` })).connectionId;
      await importDbtArtifacts(app, { tenantId, dbtConnectionId: dbt, warehouseConnectionId: old, warehouseType: 'postgres', manifest, catalog });
      const collectors = ['dbt-artifacts-v1', 'dbt-source-relink-v1'];
      const before = await lineage(tenantId, collectors, old);
      const change = (cookie: string) => server.inject({ method: 'POST', url: `/api/connections/${dbt}/warehouse`, headers: { cookie }, payload: { warehouseConnectionId: next } });
      // A member is refused, and nothing changes.
      const refused = await change(await login(member));
      expect(refused.statusCode).toBe(403); expect(refused.json()).toEqual({ error: 'admin_required' });
      expect(await sourceRef(tenantId, dbt)).toBe(`warehouse:${old}`);
      // Another change commits while this one waits on the connection's row: this one finds the warehouse already
      // changed and rolls back, so only the other change stands and no lineage is retired by this one.
      const adminCookie = await login(admin);
      await held.query('BEGIN'); await held.query('SELECT set_config($1,$2,true)', ['app.tenant_id', tenantId]);
      const xid = (await held.query<{ xid: string }>('SELECT txid_current()::text AS xid')).rows[0]!.xid;
      await held.query("UPDATE registry.connections SET source_ref='warehouse:'||$3::text WHERE tenant_id=$1 AND connection_id=$2", [tenantId, dbt, third]);
      const racing = change(adminCookie);
      const deadline = Date.now() + 30_000; let waiting = 0;
      while (Date.now() < deadline) {
        waiting = (await app.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='transactionid' AND transactionid::text=$1 AND NOT granted", [xid])).rows[0]!.n;
        if (waiting > 0) break; await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (waiting === 0) throw new Error('the change never waited on the held row within 30 s; cannot check the race');
      await held.query('COMMIT');
      const raced = await racing;
      expect(raced.statusCode).toBe(409); expect(raced.json()).toEqual({ error: 'warehouse_changed_meanwhile' });
      expect(await sourceRef(tenantId, dbt)).toBe(`warehouse:${third}`);
      expect(await lineage(tenantId, collectors, old)).toEqual(before);
      expect((await lineage(tenantId, collectors, next)).total).toBe(0);
      expect(await audits(tenantId)).toEqual([]);
    } finally { await held.query('ROLLBACK').catch(() => undefined); held.release(); await server.close(); }
  }, 120_000);
});

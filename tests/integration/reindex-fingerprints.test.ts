import { afterAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { matchTenantIdentifiers, replaceFieldFingerprints } from '@scaleinsyght/profiler';
import { listIdEntities } from '@scaleinsyght/graph';
import { inIdSample } from '@scaleinsyght/connectors';
import { LOOKUP_SQL, listTenants, reindexFingerprints } from '../../scripts/reindex-fingerprints.js';

// Decision 86 (3): the two fingerprint indexes are rebuilt once with REINDEX CONCURRENTLY by the migration role. The
// ID data read through both indexes, ID matching and the ID trace are the same before and after; it refuses to start
// while a profile is queued or running, and refuses any role but the table's owner.
config({ path: '.env' });
const testUrl = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; these tests need real PostgreSQL`); const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString(); };
const app = new Pool({ connectionString: testUrl('DATABASE_URL') }); const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE') });
afterAll(async () => { await app.end(); await migrate.end(); });
const print = (tenantId: string, value: string) => createHash('sha256').update(`${tenantId}:${value}`).digest();
const values = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => `P${((from + index) * 7919 % 99991).toString(36).toUpperCase().padStart(4, '0')}`);

describe('decision 86 (3) fingerprint index rebuild', () => {
  it('d86_reindex_rebuilds_both_indexes_and_id_data_matching_and_trace_are_unchanged', async () => {
    const tenantId = `rx-${randomUUID()}`;
    const userId = await withTenant(migrate, tenantId, async (db) => { await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id", [tenantId, `${tenantId}@synthetic.example`])).rows[0]!.user_id; });
    const sources = [(await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId, (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId];
    const fields = await withTenant(migrate, tenantId, async (db) => {
      const make = async (source: string, table: string, column: string) => {
        const name = `${table}.${column}`;
        const dataset = (await db.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'dataset',$3,$4) RETURNING asset_id", [tenantId, source, table, print(tenantId, `d:${source}:${table}`)])).rows[0]!.asset_id;
        const field = (await db.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'field',$3,$4) RETURNING asset_id", [tenantId, source, name, print(tenantId, `f:${source}:${name}`)])).rows[0]!.asset_id;
        await db.query("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural','CONTAINS',$2,$3,'dataset')", [tenantId, dataset, field]);
        await db.query("INSERT INTO graph.id_fields(tenant_id,asset_id,field_name,format_pattern,detection,confidence) VALUES($1,$2,$3,'alphanumeric','inferred',1)", [tenantId, field, name]);
        return { id: field, name };
      };
      return [await make(sources[0]!, 'public.patients', 'patient_id'), await make(sources[1]!, 'dbo.visits', 'patient_ref')];
    });
    // Churn as before decision 84 (3): each field's set rewritten several times, leaving dead index entries.
    for (let night = 0; night < 4; night++) for (const [index, field] of fields.entries()) {
      const set = values(1 + night * 50 + index * 20, 2_000 + night * 50);
      await withTenant(app, tenantId, (db) => replaceFieldFingerprints(db, tenantId, field.id, field.name, set.map((value) => print(tenantId, value)), set.map(inIdSample)));
    }
    const matched = await matchTenantIdentifiers(app, tenantId); const entities = await listIdEntities(app, tenantId);
    expect(matched.matches).toBeGreaterThan(0);

    // The lookup checksum is read through the lookup index when sequential and bitmap scans are off, as the script sets.
    const plan = await withTenant(migrate, tenantId, async (db) => { await db.query('SET LOCAL enable_seqscan=off'); await db.query('SET LOCAL enable_bitmapscan=off');
      return (await db.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${LOOKUP_SQL}`, [tenantId])).rows.map((row) => row['QUERY PLAN']).join('\n'); });
    expect(plan).toContain('id_fingerprints_lookup');

    // Refused while one of the tenant's profiles is running, and as a role that does not own the table.
    const job = await withTenant(migrate, tenantId, async (db) => (await db.query<{ job_id: string }>("INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state) VALUES($1,$2,'profile','RUNNING') RETURNING job_id", [tenantId, sources[0]])).rows[0]!.job_id);
    await expect(reindexFingerprints(migrate, { tenants: [tenantId] })).rejects.toThrow(/1 profile\(s\) queued or running/);
    await withTenant(migrate, tenantId, (db) => db.query("UPDATE profiler.jobs SET state='COMPLETED' WHERE tenant_id=$1 AND job_id=$2", [tenantId, job]));
    await expect(reindexFingerprints(app, { tenants: [tenantId] })).rejects.toThrow(/Run as the migration role/);

    const report = await reindexFingerprints(migrate, { tenants: [tenantId] });
    expect(report.sizes.map((item) => item.index)).toEqual(['graph.id_fingerprints_pkey', 'graph.id_fingerprints_lookup']);
    expect(report.sizes.every((item) => item.beforeBytes > 0 && item.afterBytes > 0)).toBe(true);
    expect(report.before[tenantId]!.fingerprints).toBeGreaterThan(3_000);
    expect(report.identical).toBe(true);
    expect(report.after).toEqual(report.before);
    expect(await listIdEntities(app, tenantId)).toEqual(entities);
    expect(await matchTenantIdentifiers(app, tenantId)).toEqual(matched);
  }, 240_000);

  // 9 Dec 2026, found on 4284: run with no tenant list, the script read core.tenants as the migration role, which row-level
  // security hides, and checked "no profile running" and "data identical" over zero tenants.
  it('d86_reindex_default_path_lists_every_tenant_and_refuses_while_any_profile_runs', async () => {
    const tenantId = `rx-default-${randomUUID()}`;
    const userId = await withTenant(migrate, tenantId, async (db) => { await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id", [tenantId, `${tenantId}@synthetic.example`])).rows[0]!.user_id; });
    const source = (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId;
    const job = await withTenant(migrate, tenantId, async (db) => (await db.query<{ job_id: string }>("INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state) VALUES($1,$2,'profile','RUNNING') RETURNING job_id", [tenantId, source])).rows[0]!.job_id);
    try {
      expect(await listTenants(migrate)).toContain(tenantId);
      await expect(reindexFingerprints(migrate)).rejects.toThrow(/profile\(s\) queued or running/);
    } finally {
      await withTenant(migrate, tenantId, (db) => db.query("UPDATE profiler.jobs SET state='COMPLETED' WHERE tenant_id=$1 AND job_id=$2", [tenantId, job]));
    }
  });

  it('d86_reindex_refuses_when_it_sees_no_tenants', async () => {
    await expect(reindexFingerprints(migrate, { tenants: [] })).rejects.toThrow(/No tenants visible/);
  });
});

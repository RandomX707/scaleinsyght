import { afterAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool, type PoolClient } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { erNeighbourhood, erOverview } from '../../apps/api/src/dictionary.js';

// The full-screen ER view's data (2 Dec 2026): every table with its column count and every link, with the same
// evidence rules as the neighbourhood view (declared, inferred above 0.90, and possible links only when asked).
config({ path: '.env' });
function testUrl(key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE'): string {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; these tests need real PostgreSQL`);
  const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString();
}
const app = new Pool({ connectionString: testUrl('DATABASE_URL'), max: 2 });
const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE'), max: 2 });
afterAll(async () => { await app.end(); await migrate.end(); });

describe('ER overview', () => {
  it('er_overview_lists_every_table_and_link_with_the_neighbourhood_evidence_rules', async () => {
    const tenantId = `er-overview-${randomUUID()}`;
    const userId = await withTenant(migrate, tenantId, async (client) => {
      await client.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await client.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id", [tenantId, `${tenantId}@synthetic.example`])).rows[0]!.user_id;
    });
    const { connectionId } = await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' });
    const asset = async (client: PoolClient, type: string, name: string) => (await client.query<{ asset_id: string }>(
      'INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,$3,$4,$5) RETURNING asset_id', [tenantId, connectionId, type, name, createHash('sha256').update(name).digest()])).rows[0]!.asset_id;
    const relate = async (client: PoolClient, type: 'CONTAINS' | 'REFERENCES', from: string, to: string) => (await client.query<{ relationship_id: string }>(
      "INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural',$2,$3,$4,'field') RETURNING relationship_id", [tenantId, type, from, to])).rows[0]!.relationship_id;
    const assert = (client: PoolClient, relationship: string, method: string, confidence: number | null, review = 'unreviewed') => client.query(
      "INSERT INTO graph.assertions(tenant_id,relationship_id,evidence_method,evidence_ids,collector_version,confidence_score,review_status) VALUES($1,$2,$3,ARRAY[gen_random_uuid()],'test',$4,$5)", [tenantId, relationship, method, confidence, review]);
    await withTenant(migrate, tenantId, async (client) => {
      const fields: Record<string, string> = {};
      for (const [table, columns] of [['public.patients', ['id', 'name']], ['public.encounters', ['id', 'patient_id', 'ward_id', 'old_ref']], ['public.wards', ['id']], ['public.audit', ['id', 'note', 'at']]] as const) {
        const dataset = await asset(client, 'dataset', table);
        for (const column of columns) { fields[`${table}.${column}`] = await asset(client, 'field', `${table}.${column}`); await relate(client, 'CONTAINS', dataset, fields[`${table}.${column}`]!); }
      }
      await assert(client, await relate(client, 'REFERENCES', fields['public.encounters.patient_id']!, fields['public.patients.id']!), 'declared', null);
      await assert(client, await relate(client, 'REFERENCES', fields['public.encounters.ward_id']!, fields['public.wards.id']!), 'inferred', 0.8);
      await assert(client, await relate(client, 'REFERENCES', fields['public.encounters.old_ref']!, fields['public.patients.id']!), 'inferred', 0.97, 'rejected');
    });
    const read = (possible: boolean) => withTenant(app, tenantId, (client) => erOverview(client, { tenantId, connectionId, possible }));
    const plain = await read(false);
    expect(plain.tables).toEqual([{ name: 'public.audit', objectType: 'table', columns: 3 }, { name: 'public.encounters', objectType: 'table', columns: 4 }, { name: 'public.patients', objectType: 'table', columns: 2 }, { name: 'public.wards', objectType: 'table', columns: 1 }]);
    expect(plain.links.map((link) => [link.fromTable, link.toTable, link.evidence, link.lowConfidence])).toEqual([['public.encounters', 'public.patients', 'declared', false]]);
    const possible = await read(true);
    expect(possible.links.map((link) => [link.fromColumn, link.toColumn, link.evidence, link.confidence, link.lowConfidence]).sort()).toEqual([
      ['public.encounters.patient_id', 'public.patients.id', 'declared', null, false], ['public.encounters.ward_id', 'public.wards.id', 'inferred', 0.8, true]]);
    // The same links the neighbourhood view draws around the busiest table.
    const around = await withTenant(app, tenantId, (client) => erNeighbourhood(client, { tenantId, connectionId, focus: 'public.encounters', depth: 2, possible: true }));
    expect(around!.relationships.map((link) => [link.from_name, link.to_name]).sort()).toEqual(possible.links.map((link) => [link.fromColumn, link.toColumn]).sort());
  });

  it('er_overview_lists_what_each_view_is_built_on_from_current_lineage_never_as_a_key_link', async () => {
    // 7 Dec 2026: an optional "built on" line from a view to the tables it reads, from parsed or declared lineage only.
    const tenantId = `er-built-on-${randomUUID()}`;
    const userId = await withTenant(migrate, tenantId, async (client) => {
      await client.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await client.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id", [tenantId, `${tenantId}@synthetic.example`])).rows[0]!.user_id;
    });
    const { connectionId } = await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' });
    await withTenant(migrate, tenantId, async (client) => {
      const dataset = async (name: string, objectType: 'table' | 'view') => {
        const id = (await client.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'dataset',$3,$4) RETURNING asset_id", [tenantId, connectionId, name, createHash('sha256').update(name).digest()])).rows[0]!.asset_id;
        await client.query('INSERT INTO graph.asset_versions(tenant_id,asset_id,version,structural_attributes) VALUES($1,$2,1,$3::jsonb)', [tenantId, id, JSON.stringify({ object_type: objectType })]);
        return id;
      };
      const flow = async (from: string, to: string, method: string, review = 'unreviewed', closed = false) => {
        const relationship = (await client.query<{ relationship_id: string }>("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'data_flow','DERIVES_FROM',$2,$3,'dataset') RETURNING relationship_id", [tenantId, from, to])).rows[0]!.relationship_id;
        await client.query(`INSERT INTO graph.assertions(tenant_id,relationship_id,evidence_method,evidence_ids,collector_version,review_status,valid_to) VALUES($1,$2,$3,ARRAY[gen_random_uuid()],'test',$4,${closed ? 'clock_timestamp()' : 'NULL'})`, [tenantId, relationship, method, review]);
      };
      const patients = await dataset('public.patients', 'table'); const notes = await dataset('public.notes', 'table'); const visits = await dataset('public.visits', 'table');
      const audit = await dataset('public.audit', 'table'); const wards = await dataset('public.wards', 'table');
      const view = await dataset('semantic.patients', 'view');
      await flow(patients, view, 'parsed');                       // current parsed lineage: shown
      await flow(visits, view, 'declared');                       // declared (dbt): shown
      await flow(notes, view, 'parsed', 'unreviewed', true);      // no longer current: not shown
      await flow(audit, view, 'parsed', 'rejected');              // rejected: not shown
      await flow(wards, view, 'inferred');                        // inferred is not "built on": not shown
      await flow(patients, notes, 'parsed');                      // into a table, not a view: not shown
    });
    const overview = await withTenant(app, tenantId, (client) => erOverview(client, { tenantId, connectionId, possible: true }));
    expect(overview.builtOn).toEqual([{ view: 'semantic.patients', table: 'public.patients', evidence: 'parsed' }, { view: 'semantic.patients', table: 'public.visits', evidence: 'declared' }]);
    expect(overview.links).toEqual([]);
    expect(overview.tables.find((table) => table.name === 'semantic.patients')!.objectType).toBe('view');
  });
});

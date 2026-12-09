import { afterAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { matchTenantIdentifiers, runIdAgent } from '@scaleinsyght/profiler';
import type { ReadOnlyConnector } from '@scaleinsyght/connectors';

// 9 Dec 2026, found on 4284: a field that references more than one table took whichever reference the database returned
// last as its home table (entity_hint). A full re-read could change the hint with nothing else changed, so matching across
// connections never skipped on "Run profile now", and since the hint decides which entities are linked (K20 step 2) and
// the unbroken-run rule, it could change which SAME_AS matches are made. Real PostgreSQL; only the source is a stub.
config({ path: '.env' });
const testUrl = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; these tests need real PostgreSQL`); const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString(); };
const app = new Pool({ connectionString: testUrl('DATABASE_URL') }); const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE') });
afterAll(async () => { await app.end(); await migrate.end(); });
const print = (tenantId: string, value: string) => createHash('sha256').update(`${tenantId}:${value}`).digest();
const codes = (from: number, count: number) => Array.from({ length: count }, (_, index) => `PT${String(from + index * 7).padStart(6, '0')}`);

describe('ID agent home table', () => {
  it('k20_a_field_referencing_several_tables_gets_the_same_home_and_matches_whatever_order_and_the_next_match_skips', async () => {
    const tenantId = `home-${randomUUID()}`;
    const userId = await withTenant(migrate, tenantId, async (db) => { await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id", [tenantId, `${tenantId}@synthetic.example`])).rows[0]!.user_id; });
    const keystone = (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId;
    const lumen = (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId;
    const values: Record<string, string[]> = {
      'public.visits.patient_ref': codes(1, 300), 'public.patients.patient_id': codes(1, 300), 'public.patients_archive.patient_id': codes(9_000, 200),
      'dbo.admissions.ptn_ref': codes(1, 300), 'dbo.ptn.ptn_id': codes(1, 300),
    };
    const fieldIds = await withTenant(migrate, tenantId, async (db) => {
      const ids: Record<string, string> = {};
      const field = async (source: string, table: string, column: string) => {
        const dataset = (await db.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'dataset',$3,$4) RETURNING asset_id", [tenantId, source, table, print(tenantId, `d:${source}:${table}`)])).rows[0]!.asset_id;
        const name = `${table}.${column}`;
        ids[name] = (await db.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'field',$3,$4) RETURNING asset_id", [tenantId, source, name, print(tenantId, `f:${source}:${name}`)])).rows[0]!.asset_id;
        await db.query("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural','CONTAINS',$2,$3,'dataset')", [tenantId, dataset, ids[name]]);
      };
      await field(keystone, 'public.visits', 'patient_ref'); await field(keystone, 'public.patients', 'patient_id'); await field(keystone, 'public.patients_archive', 'patient_id');
      await field(lumen, 'dbo.admissions', 'ptn_ref'); await field(lumen, 'dbo.ptn', 'ptn_id');
      return ids;
    });
    // Declared references: visits.patient_ref to both patients tables; admissions.ptn_ref to ptn.ptn_id.
    const reference = async (from: string, to: string) => withTenant(migrate, tenantId, async (db) => {
      const relationship = (await db.query<{ relationship_id: string }>("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural','REFERENCES',$2,$3,'field') RETURNING relationship_id",
        [tenantId, fieldIds[from], fieldIds[to]])).rows[0]!.relationship_id;
      const evidence = (await db.query<{ evidence_id: string }>("INSERT INTO graph.evidence(tenant_id,evidence_type,safe_metadata) VALUES($1,'declared_foreign_key','{}'::jsonb) RETURNING evidence_id", [tenantId])).rows[0]!.evidence_id;
      await db.query("INSERT INTO graph.assertions(tenant_id,relationship_id,evidence_method,evidence_ids,confidence_score,explanation,collector_version) VALUES($1,$2,'declared',ARRAY[$3::uuid],1,'foreign key','test')", [tenantId, relationship, evidence]);
      return relationship;
    });
    const toPatients = await reference('public.visits.patient_ref', 'public.patients.patient_id');
    await reference('public.visits.patient_ref', 'public.patients_archive.patient_id');
    await reference('dbo.admissions.ptn_ref', 'dbo.ptn.ptn_id');

    const source = { type: 'postgres', distinctValues: async (table: string, column: string) => values[`${table}.${column}`] ?? [] } as unknown as ReadOnlyConnector;
    const masterKey = Buffer.alloc(32, 7);
    const profile = async () => {
      for (const connectionId of [keystone, lumen]) await runIdAgent(app, { tenantId, connectionId, connector: source, masterKey });
      const matched = await matchTenantIdentifiers(app, tenantId);
      return withTenant(migrate, tenantId, async (db) => ({
        matched,
        hint: (await db.query<{ entity_hint: string }>('SELECT entity_hint FROM graph.id_fields WHERE tenant_id=$1 AND asset_id=$2', [tenantId, fieldIds['public.visits.patient_ref']])).rows[0]!.entity_hint,
        sameAs: (await db.query<{ pair: string }>(`SELECT f.qualified_name||' = '||t.qualified_name AS pair FROM graph.assertions a JOIN graph.relationships r ON r.tenant_id=a.tenant_id AND r.relationship_id=a.relationship_id
          JOIN graph.assets f ON f.tenant_id=r.tenant_id AND f.asset_id=r.from_asset_id JOIN graph.assets t ON t.tenant_id=r.tenant_id AND t.asset_id=r.to_asset_id
          WHERE a.tenant_id=$1 AND r.relationship_type='SAME_AS' AND a.valid_to IS NULL ORDER BY 1`, [tenantId])).rows.map((row) => row.pair),
        actions: (await db.query<{ action: string }>("SELECT safe_payload->>'action' AS action FROM registry.events WHERE tenant_id=$1 AND event_type='agent_run' AND safe_payload->>'action' LIKE 'match%' ORDER BY created_at, event_id", [tenantId])).rows.map((row) => row.action),
      }));
    };

    const first = await profile();
    expect(first.sameAs.length).toBeGreaterThan(0);
    // Both references are declared fields of this source, so the name decides: patients before patients_archive.
    expect(first.hint).toBe('public.patients');
    // A discovery rewrites its REFERENCES rows (ON CONFLICT DO UPDATE), as here. Whether that reorders what the database
    // returns depends on the plan, so independence from order itself is proven in tests/unit/id-home-choice.test.ts;
    // this test proves the whole run: same hint, same SAME_AS matches, and the second match skipped.
    await withTenant(migrate, tenantId, (db) => db.query('UPDATE graph.relationships SET granularity=granularity WHERE tenant_id=$1 AND relationship_id=$2', [tenantId, toPatients]));
    const second = await profile();
    expect(second.hint).toBe(first.hint);
    expect(second.sameAs).toEqual(first.sameAs);
    // Nothing matching reads changed, so the second match is skipped.
    expect(second.actions).toEqual(['match', 'match_skipped']);
  }, 120_000);
});

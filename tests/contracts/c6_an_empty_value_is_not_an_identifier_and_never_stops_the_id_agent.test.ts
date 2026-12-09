import { afterAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { runIdAgent } from '@scaleinsyght/profiler';
import type { ReadOnlyConnector } from '@scaleinsyght/connectors';

// K47 (10 Dec 2026, found on 4284): test_emr_snowflake's profile ended PARTIAL at its third ID step. The column
// (8,633 distinct values, under the 20,000 kept whole) held one empty string; fingerprintIdentifier refuses an empty
// value (invalid_identifier_input), and that error stopped the whole profile. Larger columns were unaffected only because
// the sampling rule happens to drop ''. An empty value is not an identifier, as NULL is not: it is never fingerprinted
// and never counted. Real PostgreSQL; only the source is a stub.
config({ path: '.env' });
const testUrl = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; PostgreSQL contract tests are never skipped`); const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString(); };
const app = new Pool({ connectionString: testUrl('DATABASE_URL') }); const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE') });
afterAll(async () => { await app.end(); await migrate.end(); });
const print = (tenantId: string, value: string) => createHash('sha256').update(`${tenantId}:${value}`).digest();
const codes = (count: number) => Array.from({ length: count }, (_, index) => `MD-${String(index * 7).padStart(5, '0')}`);

describe('K47 an empty value is not an identifier', () => {
  it('c6_an_empty_string_in_an_id_column_kept_whole_is_skipped_and_the_id_agent_finishes', async () => {
    const tenantId = `k47-${randomUUID()}`;
    const userId = await withTenant(migrate, tenantId, async (db) => { await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id", [tenantId, `${tenantId}@synthetic.example`])).rows[0]!.user_id; });
    const source = (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'snowflake' })).connectionId;
    const values: Record<string, string[]> = {
      'SILVER.SUPPLIES.MODELNUMBER': ['', ...codes(300)],
      'SILVER.MODELS.MODELNUMBER': [...codes(300), ''],
      'SILVER.SUPPLIES.EMPTY_REF': [''],
    };
    const ids = await withTenant(migrate, tenantId, async (db) => {
      const out: Record<string, string> = {};
      for (const name of Object.keys(values)) {
        const table = name.slice(0, name.lastIndexOf('.'));
        const dataset = (await db.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'dataset',$3,$4) ON CONFLICT DO NOTHING RETURNING asset_id", [tenantId, source, table, print(tenantId, `d:${table}`)])).rows[0]?.asset_id
          ?? (await db.query<{ asset_id: string }>("SELECT asset_id FROM graph.assets WHERE tenant_id=$1 AND qualified_name=$2 AND asset_type='dataset'", [tenantId, table])).rows[0]!.asset_id;
        out[name] = (await db.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'field',$3,$4) RETURNING asset_id", [tenantId, source, name, print(tenantId, `f:${name}`)])).rows[0]!.asset_id;
        await db.query("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural','CONTAINS',$2,$3,'dataset')", [tenantId, dataset, out[name]]);
      }
      // Declared references make every field an ID candidate.
      for (const [from, to] of [['SILVER.SUPPLIES.MODELNUMBER', 'SILVER.MODELS.MODELNUMBER'], ['SILVER.SUPPLIES.EMPTY_REF', 'SILVER.MODELS.MODELNUMBER']] as const) {
        const relationship = (await db.query<{ relationship_id: string }>("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural','REFERENCES',$2,$3,'field') RETURNING relationship_id", [tenantId, out[from], out[to]])).rows[0]!.relationship_id;
        const evidence = (await db.query<{ evidence_id: string }>("INSERT INTO graph.evidence(tenant_id,evidence_type,safe_metadata) VALUES($1,'declared_foreign_key','{}'::jsonb) RETURNING evidence_id", [tenantId])).rows[0]!.evidence_id;
        await db.query("INSERT INTO graph.assertions(tenant_id,relationship_id,evidence_method,evidence_ids,confidence_score,explanation,collector_version) VALUES($1,$2,'declared',ARRAY[$3::uuid],1,'foreign key','test')", [tenantId, relationship, evidence]);
      }
      return out;
    });

    const connector = { type: 'snowflake', distinctValues: async (table: string, column: string) => values[`${table}.${column}`] ?? [] } as unknown as ReadOnlyConnector;
    const result = await runIdAgent(app, { tenantId, connectionId: source, connector, masterKey: Buffer.alloc(32, 7) });
    expect(result).toMatchObject({ fields: 3, skipped: 0 });
    const stored = await withTenant(migrate, tenantId, async (db) => Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([name, assetId]) =>
      [name, Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM graph.id_fingerprints WHERE tenant_id=$1 AND asset_id=$2', [tenantId, assetId])).rows[0]!.n)]))));
    expect(stored).toEqual({ 'SILVER.SUPPLIES.MODELNUMBER': 300, 'SILVER.MODELS.MODELNUMBER': 300, 'SILVER.SUPPLIES.EMPTY_REF': 0 });
  }, 60_000);
});

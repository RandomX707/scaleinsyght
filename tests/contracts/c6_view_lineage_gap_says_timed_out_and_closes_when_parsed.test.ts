import { afterAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { collectViewLineage } from '@scaleinsyght/profiler';
import type { ReadOnlyConnector } from '@scaleinsyght/connectors';
import { startSqlParser } from '../support/sqlparse-server.js';

// 7 Dec 2026, 4284: 72 test_emr views kept the gap "The SQL parser was unavailable during profiling" although their
// lineage was collected by a later run, and the real cause was a parse that ran past the client's 15 s limit.
//   - A parse that times out says so in its gap.
//   - When a later run collects the view's lineage, the earlier gap is closed by that lineage, and kept (contract 6).
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`);
  const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString();
};
const app = new Pool({ connectionString: url('DATABASE_URL') }); const migrate = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
let silent: Server | undefined;
afterAll(async () => { silent?.closeAllConnections(); silent?.close(); await app.end(); await migrate.end(); delete process.env.SQLPARSE_TIMEOUT_MS; });

describe('contract 6 view lineage gaps', () => {
  it('c6_a_timed_out_view_parse_says_so_and_its_gap_is_closed_by_the_lineage_a_later_run_collects', async () => {
    const tenantId = `gap-${randomUUID()}`;
    const userId = await withTenant(migrate, tenantId, async (db) => { await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id", [tenantId, `${tenantId}@synthetic.example`])).rows[0]!.user_id; });
    const { connectionId } = await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' });
    const viewId = await withTenant(migrate, tenantId, async (db) => {
      const asset = async (type: string, name: string) => (await db.query<{ asset_id: string }>('INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,$3,$4,$5) RETURNING asset_id',
        [tenantId, connectionId, type, name, createHash('sha256').update(`${tenantId}:${name}`).digest()])).rows[0]!.asset_id;
      for (const [table, columns] of [['public.patients', ['patient_id', 'full_name']], ['semantic.patients', ['patient_id', 'full_name']]] as const) {
        const dataset = await asset('dataset', table);
        for (const column of columns) await db.query("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural','CONTAINS',$2,$3,'field')", [tenantId, dataset, await asset('field', `${table}.${column}`)]);
      }
      return (await db.query<{ asset_id: string }>("SELECT asset_id FROM graph.assets WHERE tenant_id=$1 AND qualified_name='semantic.patients'", [tenantId])).rows[0]!.asset_id;
    });
    const connector = { type: 'postgres', viewDefinitions: async () => [{ qualifiedName: 'semantic.patients', schema: 'semantic', definition: 'SELECT patient_id, full_name FROM public.patients' }] } as unknown as ReadOnlyConnector;
    const gaps = () => withTenant(migrate, tenantId, async (db) => (await db.query<{ reason: string; closed: boolean }>(
      'SELECT reason,closed_by_assertion_id IS NOT NULL AS closed FROM graph.gaps WHERE tenant_id=$1 AND between_asset_ids=ARRAY[$2]::uuid[] ORDER BY detected_at', [tenantId, viewId])).rows);

    // Run 1: the parser accepts the request and never answers; the client gives up at its limit.
    silent = createServer(() => undefined); await new Promise<void>((resolve) => silent!.listen(0, '127.0.0.1', resolve));
    process.env.SQLPARSE_URL = `http://127.0.0.1:${(silent.address() as { port: number }).port}`; process.env.SQLPARSE_TIMEOUT_MS = '300';
    expect(await collectViewLineage(app, { tenantId, connectionId, connector })).toMatchObject({ views: 0, gaps: 1 });
    expect(await gaps()).toEqual([{ reason: "The SQL parser timed out on this view's SQL (over 15 seconds), so its lineage was not collected this time", closed: false }]);

    // Run 2: the real parser answers; the lineage is written and the earlier gap is closed by it, not deleted.
    delete process.env.SQLPARSE_TIMEOUT_MS;
    const parser = await startSqlParser();
    try { expect(await collectViewLineage(app, { tenantId, connectionId, connector })).toMatchObject({ views: 1, tableEdges: 1, columnEdges: 2 }); }
    finally { parser.stop(); }
    expect(await gaps()).toEqual([{ reason: "The SQL parser timed out on this view's SQL (over 15 seconds), so its lineage was not collected this time", closed: true }]);
    const closer = await withTenant(migrate, tenantId, async (db) => (await db.query<{ evidence_method: string; to_name: string }>(
      `SELECT a.evidence_method,t.qualified_name AS to_name FROM graph.gaps g JOIN graph.assertions a ON a.tenant_id=g.tenant_id AND a.assertion_id=g.closed_by_assertion_id
       JOIN graph.relationships r ON r.tenant_id=a.tenant_id AND r.relationship_id=a.relationship_id JOIN graph.assets t ON t.tenant_id=r.tenant_id AND t.asset_id=r.to_asset_id
       WHERE g.tenant_id=$1 AND g.between_asset_ids=ARRAY[$2]::uuid[]`, [tenantId, viewId])).rows);
    expect(closer).toEqual([{ evidence_method: 'parsed', to_name: 'semantic.patients' }]);
  }, 120_000);
});

import { afterAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID, createHash } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';

// Decision 84 (2): the worker refreshes planner statistics through graph.analyze_graph_tables(), a SECURITY DEFINER
// function owned by the migration role. The worker role may execute it and nothing more: it owns nothing, cannot
// ANALYZE or alter any table itself, and still cannot bypass row-level security (contract 1). The app role cannot call it.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_WORKER' | 'DATABASE_URL_MIGRATE') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`); const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString(); };
const worker = new Pool({ connectionString: url('DATABASE_URL_WORKER') });
const app = new Pool({ connectionString: url('DATABASE_URL') });
const migrate = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
afterAll(async () => { await worker.end(); await app.end(); await migrate.end(); });
const TABLES = ['graph.assets', 'graph.relationships', 'graph.asset_versions', 'graph.assertions', 'graph.id_fields', 'graph.id_fingerprints', 'graph.evidence', 'profiler.field_profiles'];

/** The statement's warnings and its error code, if it failed. */
async function attempt(pool: Pool, sql: string): Promise<{ code: string | null; warnings: string[] }> {
  const client: PoolClient = await pool.connect(); const warnings: string[] = [];
  const listen = (notice: { severity?: string; message?: string }) => { if (notice.severity === 'WARNING') warnings.push(notice.message ?? ''); };
  client.on('notice', listen);
  try { await client.query(sql); return { code: null, warnings }; }
  catch (error) { return { code: (error as { code?: string }).code ?? 'unknown', warnings }; }
  finally { client.off('notice', listen); client.release(); }
}
const lastAnalyze = async (table: string) => { const [schema, name] = table.split('.');
  return (await migrate.query<{ at: Date | null }>('SELECT last_analyze AS at FROM pg_stat_all_tables WHERE schemaname=$1 AND relname=$2', [schema, name])).rows[0]?.at?.getTime() ?? 0; };

describe('contract 1 worker statistics refresh grants nothing else (decision 84)', () => {
  it('c1_statistics_function_is_a_fixed_security_definer_owned_by_the_migration_role', async () => {
    const fn = (await migrate.query<{ definer: boolean; owner: string; args: number; config: string[] | null; source: string }>(
      `SELECT p.prosecdef AS definer,pg_get_userbyid(p.proowner) AS owner,p.pronargs AS args,p.proconfig AS config,p.prosrc AS source
       FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='graph' AND p.proname='analyze_graph_tables'`)).rows;
    expect(fn).toHaveLength(1);
    expect(fn[0]).toMatchObject({ definer: true, owner: 'si_migrate', args: 0, config: ['search_path=pg_catalog, pg_temp'] });
    // A fixed statement: every table named in the source, and no dynamic SQL.
    expect(fn[0]!.source).not.toMatch(/\bEXECUTE\b|format\s*\(|quote_ident/i);
    for (const table of TABLES) expect(fn[0]!.source).toContain(table);
    const can = async (role: string) => (await migrate.query<{ ok: boolean }>("SELECT has_function_privilege($1,'graph.analyze_graph_tables()','EXECUTE') AS ok", [role])).rows[0]!.ok;
    expect(await can('si_worker')).toBe(true);
    expect(await can('si_app')).toBe(false);
    expect(await can('public')).toBe(false);
    expect((await attempt(app, 'SELECT graph.analyze_graph_tables()')).code).toBe('42501');
  });

  it('c1_worker_can_refresh_statistics_through_the_function', async () => {
    const before = await Promise.all(TABLES.map(lastAnalyze));
    const result = await attempt(worker, 'SELECT graph.analyze_graph_tables()');
    expect(result).toEqual({ code: null, warnings: [] });
    // Statistics are written as each table is analysed; the activity view can lag by a moment, so it is polled (5 s at most).
    await expect.poll(async () => (await Promise.all(TABLES.map(lastAnalyze))).every((at, index) => at > before[index]!), { timeout: 5_000 }).toBe(true);
  });

  it('c1_worker_still_owns_nothing_cannot_analyze_or_alter_tables_and_cannot_bypass_rls', async () => {
    const owned = (await worker.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM pg_class WHERE relowner=r.oid)+(SELECT count(*) FROM pg_proc WHERE proowner=r.oid)+(SELECT count(*) FROM pg_namespace WHERE nspowner=r.oid) AS n,
         r.rolbypassrls AS bypass,r.rolsuper AS super FROM pg_roles r WHERE r.rolname=current_user`)).rows[0] as unknown as { n: string; bypass: boolean; super: boolean };
    expect(Number(owned.n)).toBe(0); expect(owned.bypass).toBe(false); expect(owned.super).toBe(false);
    for (const table of TABLES) {
      // PostgreSQL 16 skips a table the role may not analyse with a warning, and records no analyse.
      const before = await lastAnalyze(table);
      const direct = await attempt(worker, `ANALYZE ${table}`);
      expect(direct.code, table).toBeNull();
      expect(direct.warnings.join(' '), table).toMatch(/permission denied|only table or database owner/i);
      expect(await lastAnalyze(table), table).toBe(before);
      expect((await attempt(worker, `ALTER TABLE ${table} SET (autovacuum_enabled = false)`)).code, table).toBe('42501');
    }
    // Row-level security still applies: a tenant's rows are invisible without that tenant set, and to another tenant.
    const tenant = `c1-analyze-${randomUUID()}`; const other = `c1-analyze-other-${randomUUID()}`;
    for (const id of [tenant, other]) await withTenant(migrate, id, (db) => db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [id]));
    const userId = await withTenant(migrate, tenant, async (db) => (await db.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id", [tenant, `${tenant}@synthetic.example`])).rows[0]!.user_id);
    const { connectionId } = await activateConnection(app, { tenantId: tenant, principalId: userId, connectorType: 'postgres' });
    await withTenant(migrate, tenant, (db) => db.query("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'dataset','c1.rls_probe',$3)", [tenant, connectionId, createHash('sha256').update(tenant).digest()]));
    await worker.query('SELECT graph.analyze_graph_tables()');
    const visible = async (as: string | null) => {
      const client = await worker.connect();
      try { await client.query('BEGIN'); if (as) await client.query("SELECT set_config('app.tenant_id',$1,true)", [as]);
        return Number((await client.query<{ n: string }>("SELECT count(*) AS n FROM graph.assets WHERE qualified_name='c1.rls_probe'")).rows[0]!.n); }
      finally { await client.query('ROLLBACK'); client.release(); }
    };
    expect(await visible(null)).toBe(0);
    expect(await visible(other)).toBe(0);
    expect(await visible(tenant)).toBe(1);
  });
});

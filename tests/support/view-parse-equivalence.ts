import type { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { parseStatementLineage, parseStatementLineageNamed, type LineageDialect } from '@scaleinsyght/graph';
import { connectorForConnection } from '@scaleinsyght/profiler';

/**
 * Parses each view of a connection twice, with every table's columns (as profiling did until 7 Dec 2026) and
 * with only the tables a schema-free first parse names, and reports any view whose lineage or parse error differs.
 * Reads graph assets, profiles and stored (scrubbed) definitions only. Used by the testbed contract and, read-only, to
 * check a real connection. View SQL comes from the source, as profiling reads it (stored definitions are scrubbed).
 */
export async function compareViewParses(pool: Pool, tenantId: string, sourceId: string, dialect: LineageDialect) {
  const connector = await connectorForConnection(pool, tenantId, sourceId);
  const { known } = await withTenant(pool, tenantId, async (db) => ({
    known: (await db.query<{ qualified_name: string; asset_type: string; data_type: string | null }>(`SELECT a.qualified_name,a.asset_type,p.data_type FROM graph.assets a
      LEFT JOIN LATERAL(SELECT data_type FROM profiler.field_profiles WHERE tenant_id=a.tenant_id AND asset_id=a.asset_id ORDER BY profile_version DESC LIMIT 1)p ON true
      WHERE a.tenant_id=$1 AND a.source_id=$2 AND a.active AND a.asset_type IN ('dataset','field')`, [tenantId, sourceId])).rows,
  }));
  const datasets = new Set(known.filter((row) => row.asset_type === 'dataset').map((row) => row.qualified_name));
  const tables: Record<string, Record<string, string>> = {};
  for (const row of known) {
    if (row.asset_type !== 'field') continue;
    const split = row.qualified_name.lastIndexOf('.'); const table = row.qualified_name.slice(0, split);
    if (datasets.has(table)) (tables[table] ??= {})[row.qualified_name.slice(split + 1)] = row.data_type ?? 'unknown';
  }
  const outcome = async (parse: () => Promise<unknown>) => { try { return JSON.stringify(await parse()); } catch (error) { return `error:${error instanceof Error ? error.message : 'unknown'}`; } };
  const outcomes: Array<{ view: string; full: string; named: string }> = [];
  const differing: string[] = []; let fullMs = 0; let namedMs = 0; let parsedViews = 0;
  // The views profiling parses: profiled ones with a readable definition (collectViewLineage).
  const views = (await connector.viewDefinitions?.() ?? []).filter((view) => datasets.has(view.qualifiedName) && view.definition);
  for (const view of views) {
    const input = { sql: view.definition!, dialect, tables, default_schema: view.schema };
    let at = performance.now(); const full = await outcome(() => parseStatementLineage(input)); fullMs += performance.now() - at;
    at = performance.now(); const named = await outcome(() => parseStatementLineageNamed(input)); namedMs += performance.now() - at;
    if (!full.startsWith('error:')) parsedViews++;
    if (full !== named) { differing.push(view.qualifiedName); outcomes.push({ view: view.qualifiedName, full: full.slice(0, 60), named: named.slice(0, 60) }); }
  }
  return { views: views.length, parsedViews, differing, outcomes, fullMs: Math.round(fullMs), namedMs: Math.round(namedMs) };
}

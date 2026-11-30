import { describe, expect, it } from 'vitest';
import { findingGroup, findingSources, findingText, type Finding } from '../../apps/web/src/findings.js';
import { columnsMatch, copyDifferences, copyDirection, copyExplanation, findProbableCopies, rowCountsAgree, typeFamily, type CopyTable } from '@scaleinsyght/profiler';

/** Decision 76: which tables are probable copies, within what tolerance, and in which direction. Pure, no database. */
let next = 0;
const table = (over: Partial<CopyTable> & Pick<CopyTable, 'sourceId' | 'connectorType' | 'qualifiedName'>): CopyTable => ({
  assetId: `asset-${next++}`, sourceName: over.sourceId, connectionCreated: 0, rowCount: 1000, rowCountEstimated: false, createdOrder: null,
  columns: [{ name: 'id', dataType: 'integer' }, { name: 'name', dataType: 'character varying' }, { name: 'created_at', dataType: 'timestamp with time zone' }], ...over,
});
const snowflakeColumns = [{ name: 'ID', dataType: 'NUMBER' }, { name: 'NAME', dataType: 'TEXT' }, { name: 'CREATED_AT', dataType: 'TIMESTAMP_TZ' }];

describe('probable copies (decision 76)', () => {
  it('probable_copy_types_compare_by_family', () => {
    for (const [a, b] of [['integer', 'NUMBER'], ['numeric(12,2)', 'NUMBER(38,0)'], ['character varying', 'TEXT'], ['uuid', 'VARCHAR'], ['USER-DEFINED', 'STRING'], ['timestamp without time zone', 'TIMESTAMP_NTZ'], ['boolean', 'BOOLEAN'], ['jsonb', 'VARIANT'], ['date', 'DATE']])
      expect(typeFamily(a), `${a} ~ ${b}`).toBe(typeFamily(b));
    for (const [a, b] of [['integer', 'TEXT'], ['date', 'TIMESTAMP_NTZ'], ['geometry', 'GEOGRAPHY']]) expect(typeFamily(a), `${a} !~ ${b}`).not.toBe(typeFamily(b));
  });

  it('probable_copy_row_counts_agree_within_tolerance', () => {
    const pg = (rowCount: number | null, rowCountEstimated = false) => table({ sourceId: 'pg', connectorType: 'postgres', qualifiedName: 'public.orders', rowCount, rowCountEstimated });
    expect(rowCountsAgree(pg(10_000), pg(10_050))).toBe(true); // 0.5%
    expect(rowCountsAgree(pg(10_000), pg(10_051))).toBe(false);
    expect(rowCountsAgree(pg(3), pg(4))).toBe(true); // at least one row
    expect(rowCountsAgree(pg(3), pg(5))).toBe(false);
    expect(rowCountsAgree(pg(10_000, true), pg(10_400))).toBe(true); // 5% when a count is a catalog estimate
    expect(rowCountsAgree(pg(10_000, true), pg(10_600))).toBe(false);
    expect(rowCountsAgree(pg(null), pg(0))).toBe(false); // an unknown count never matches
    expect(rowCountsAgree(pg(0), pg(0))).toBe(true);
  });

  it('probable_copy_needs_the_same_column_names_and_compatible_types', () => {
    const pg = table({ sourceId: 'pg', connectorType: 'postgres', qualifiedName: 'public.orders' });
    expect(columnsMatch(pg, table({ sourceId: 'sf', connectorType: 'snowflake', qualifiedName: 'RAW.ORDERS', columns: snowflakeColumns }))).toBe(true);
    expect(columnsMatch(pg, table({ sourceId: 'sf', connectorType: 'snowflake', qualifiedName: 'RAW.ORDERS', columns: [...snowflakeColumns, { name: '_LOADED_AT', dataType: 'TIMESTAMP_NTZ' }] }))).toBe(false);
    expect(columnsMatch(pg, table({ sourceId: 'sf', connectorType: 'snowflake', qualifiedName: 'RAW.ORDERS', columns: [{ name: 'ID', dataType: 'TEXT' }, ...snowflakeColumns.slice(1)] }))).toBe(false);
  });

  it('probable_copy_matches_names_ignoring_case_and_schema_and_resolves_ambiguity_by_schema', () => {
    const pg = table({ sourceId: 'pg', connectorType: 'postgres', qualifiedName: 'public.orders' });
    const sf = table({ sourceId: 'sf', connectorType: 'snowflake', qualifiedName: 'RAW.ORDERS', columns: snowflakeColumns });
    const other = table({ sourceId: 'pg', connectorType: 'postgres', qualifiedName: 'public.customers' });
    expect(findProbableCopies([pg, sf, other], 'pg')).toEqual([{ a: pg, b: sf }]);
    expect(findProbableCopies([pg, sf, other], 'sf')).toEqual([{ a: sf, b: pg }]);
    // Different row counts: no copy.
    expect(findProbableCopies([pg, { ...sf, rowCount: 2000 }], 'pg')).toEqual([]);
    // Two candidates in one source: the same-named schema wins; with none, nothing is recorded.
    const sfPublic = table({ sourceId: 'sf', connectorType: 'snowflake', qualifiedName: 'PUBLIC.ORDERS', columns: snowflakeColumns });
    expect(findProbableCopies([pg, sf, sfPublic], 'pg')).toEqual([{ a: pg, b: sfPublic }]);
    const sfStage = table({ sourceId: 'sf', connectorType: 'snowflake', qualifiedName: 'STAGE.ORDERS', columns: snowflakeColumns });
    expect(findProbableCopies([pg, sf, sfStage], 'pg')).toEqual([]);
    // Copies in two other sources: one link to each.
    const dbx = table({ sourceId: 'dbx', connectorType: 'databricks', qualifiedName: 'sales.orders', columns: snowflakeColumns.map((column) => ({ ...column, name: column.name.toLowerCase() })) });
    expect(findProbableCopies([pg, sf, dbx], 'pg').map(({ b }) => b.sourceId)).toEqual(['sf', 'dbx']);
  });

  it('probable_copy_direction_operational_to_warehouse_then_older_first_else_unknown', () => {
    const pg = table({ sourceId: 'pg', connectorType: 'postgres', qualifiedName: 'public.orders', connectionCreated: 5 });
    const sf = table({ sourceId: 'sf', connectorType: 'snowflake', qualifiedName: 'RAW.ORDERS', columns: snowflakeColumns, createdOrder: 100, connectionCreated: 1 });
    expect(copyDirection(sf, pg)).toMatchObject({ from: pg, to: sf, direction: 'operational_to_warehouse' });
    expect(copyDirection(pg, sf)).toMatchObject({ from: pg, to: sf, direction: 'operational_to_warehouse' });
    const dbx = table({ sourceId: 'dbx', connectorType: 'databricks', qualifiedName: 'sales.orders', createdOrder: 50, connectionCreated: 9 });
    expect(copyDirection(sf, dbx)).toMatchObject({ from: dbx, to: sf, direction: 'older_first' });
    // PostgreSQL records an object id, not a time: same kind with PostgreSQL is unknown (drawn from the older connection).
    const ss = table({ sourceId: 'ss', connectorType: 'sql_server', qualifiedName: 'dbo.orders', createdOrder: 10, connectionCreated: 7 });
    const pgWithOid = { ...pg, createdOrder: 20 };
    expect(copyDirection(ss, pgWithOid)).toMatchObject({ from: pgWithOid, to: ss, direction: 'unknown' });
    expect(copyDirection(sf, { ...dbx, createdOrder: null })).toMatchObject({ from: sf, direction: 'unknown' });
  });

  it('probable_copy_reads_plainly_in_the_approval_matrix_under_suggestions', () => {
    const finding = (direction: string): Finding => ({ findingId: 'f', connectionId: 'c', sourceName: 'Aurora Cloud', jobId: 'j', jobType: 'discovery', kind: 'probable_copy', subject: 'public.patients → RAW.PATIENTS',
      detail: { fromSource: 'Keystone', fromTable: 'public.patients', toSource: 'Aurora Cloud', toTable: 'RAW.PATIENTS', direction, columns: 12 }, foundAt: '2026-11-30T00:00:00Z', status: 'open', decidedAt: null });
    expect(findingText(finding('operational_to_warehouse'))).toBe('RAW.PATIENTS in Aurora Cloud looks like a copy of public.patients in Keystone (same name, 12 matching columns and row counts).');
    expect(findingText(finding('unknown'))).toMatch(/which is the source is unknown/);
    expect(findingSources(finding('operational_to_warehouse'))).toBe('Keystone · public.patients → Aurora Cloud · RAW.PATIENTS');
    expect(findingGroup('probable_copy')).toBe('Suggestions');
  });

  it('lists measured differences from both profiles and never compares a tagged column', () => {
    const measured = (entries: Record<string, Partial<{ tags: string[]; nullRate: number | null; distinctCount: number | null; exactDistinct: boolean; averageLength: number | null }>>) =>
      new Map(Object.entries(entries).map(([name, value]) => [name, { tags: [], nullRate: null, distinctCount: null, exactDistinct: true, averageLength: null, ...value }]));
    const from = measured({ id: { nullRate: 0, distinctCount: 500 }, phone: { tags: ['personal'] }, status: { nullRate: 0.142, distinctCount: 4, averageLength: 6.2 }, note: { nullRate: 0.1, distinctCount: 900, exactDistinct: false } });
    const to = measured({ id: { nullRate: 0, distinctCount: 500 }, phone: { tags: ['personal'] }, status: { nullRate: 0.111, distinctCount: 5, averageLength: 6.3 }, note: { nullRate: 0.102, distinctCount: 950, exactDistinct: false } });
    const compared = copyDifferences(['id', 'phone', 'status', 'note'], from, to);
    expect(compared).toEqual({ notCompared: ['phone'], differences: [
      { column: 'status', measure: 'null rate', from: '14.2%', to: '11.1%' },
      { column: 'status', measure: 'distinct values', from: '4', to: '5' },
    ] });
    expect(copyExplanation(4, { from: '500', to: '500', fromSource: 'Keystone', toSource: 'Lumen' }, compared, 'unknown')).toBe(
      'Probable copy (same data in both; direction unknown): same table name, the same 4 columns with compatible types, and row counts that agree (500 in Keystone, 500 in Lumen). These columns differ: status null rate 14.2% vs 11.1%; status distinct values 4 vs 5. Not compared (tagged sensitive, so no statistics are collected): phone.');
    expect(copyExplanation(2, { from: '12', to: '12', fromSource: 'A', toSource: 'B' }, { differences: [], notCompared: [] }, 'operational_to_warehouse')).toBe(
      'Probable copy: same table name, the same 2 columns with compatible types, and row counts that agree (12 in A, 12 in B). No measured difference in the columns both profiles measure.');
  });
});

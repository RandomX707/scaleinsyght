import { columnScope, objectScope } from './scope.js';
import type { AssetType, ConnectorScope } from './index.js';

/** Internal projection for an already authorized cross-source request. No SQL text is accepted from callers. */
export type JoinProjection = {
  table: string;
  keyColumn: string;
  groupColumn?: string;
  amountColumn?: string;
  minorUnitScale?: number;
  inputRows: number;
};

export type JoinGroup = { key: string | null; group: string | null; count: number; amountMinor: bigint };
export type JoinedProjectionRow = { join_key: string | null; dimension: string | null; n: string; amount: string; input_count: string };

export function compileJoinProjection(
  input: JoinProjection, relation: string, columns: ReadonlySet<string>, type: AssetType, scope: ConnectorScope | undefined,
  dialect: 'postgres' | 'sql_server',
): string {
  if (!Number.isSafeInteger(input.inputRows) || input.inputRows < 1 || input.inputRows > 1_250_000
    || !Number.isSafeInteger(input.minorUnitScale ?? 0) || (input.minorUnitScale ?? 0) < 0 || (input.minorUnitScale ?? 0) > 6) {
    throw new Error('cross_source_invalid_input');
  }
  if (objectScope(scope, input.table, type) !== 'profile') throw new Error('object_out_of_scope');
  for (const column of [input.keyColumn, input.groupColumn, input.amountColumn]) {
    if (column === undefined) continue;
    if (!columns.has(column)) throw new Error('column_not_found');
    const mode = columnScope(scope, input.table, column);
    if (mode === 'exclude' || (mode === 'mask' && column !== input.keyColumn)) throw new Error('object_out_of_scope');
  }
  // A key is permitted only as a dedicated join projection. A caller cannot also release it through a dimension.
  if (input.groupColumn === input.keyColumn || input.amountColumn === input.keyColumn) throw new Error('object_out_of_scope');
  const postgres = dialect === 'postgres';
  const quote = (name: string) => postgres ? `"${name.replaceAll('"','""')}"` : `[${name.replaceAll(']',']]')}]`;
  const text = postgres ? 'text' : 'nvarchar(max)';
  const dimension = input.groupColumn ? quote(input.groupColumn) : 'NULL';
  // Preserve the exact key bytes through source-side grouping, even under case-insensitive or
  // trailing-space-insensitive database collations.
  const binaryGrouping = (value: string) => postgres
    ? `CAST(${value} AS text) COLLATE "C"`
    : `CAST(CAST(${value} AS nvarchar(max)) AS varbinary(max))`;
  const factor = 10 ** (input.minorUnitScale ?? 0);
  const amount = input.amountColumn ? `CAST(${quote(input.amountColumn)} * ${factor} AS decimal(38,0))` : '0';
  const maximum = input.inputRows + 1;
  const top = postgres ? '' : `TOP (${maximum}) `;
  const limit = postgres ? ` LIMIT ${maximum}` : '';
  const count = postgres ? 'COUNT(*)' : 'COUNT_BIG(*)';
  return `WITH projected AS (
    SELECT ${top}${binaryGrouping(quote(input.keyColumn))} AS join_key, ${binaryGrouping(dimension)} AS dimension,
      ${amount} AS minor_amount FROM ${relation}${limit}
  ), grouped AS (
    SELECT join_key, dimension, ${count} AS n, COALESCE(SUM(minor_amount),0) AS amount FROM projected GROUP BY join_key,dimension
  )
  SELECT CAST(join_key AS ${text}) AS join_key, CAST(dimension AS ${text}) AS dimension, CAST(n AS ${text}) AS n, CAST(amount AS ${text}) AS amount,
    CAST(SUM(n) OVER () AS ${text}) AS input_count FROM grouped`;
}

export function projectionGroup(row: JoinedProjectionRow, limit: number): JoinGroup {
  if (BigInt(row.input_count) > BigInt(limit)) throw new Error('cross_source_input_limit');
  return { key: row.join_key, group: row.dimension, count: Number(row.n), amountMinor: BigInt(row.amount) };
}

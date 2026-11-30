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
  filters?: JoinFilter[];
};

export type JoinFilter = { column: string; operator: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'is_null' | 'is_not_null'; value?: string | number | boolean };
type Bind = string | number | boolean;
type Dialect = 'postgres' | 'sql_server' | 'snowflake' | 'databricks';

const operators = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' } as const;

function compileFilters(input: JoinProjection, columns: ReadonlySet<string>, scope: ConnectorScope | undefined, dialect: Dialect, quote: (name:string)=>string) {
  const binds: Bind[] = [];
  const predicates = (input.filters ?? []).map(({column, operator, value}) => {
    if (!columns.has(column) || column === input.keyColumn) throw new Error('cross_source_filter_unsupported');
    if (columnScope(scope,input.table,column)) throw new Error('object_out_of_scope');
    const name = quote(column);
    if ((operator === 'is_null' || operator === 'is_not_null') && value === undefined) {
      return name + (operator === 'is_null' ? ' IS NULL' : ' IS NOT NULL');
    }
    if (!Object.hasOwn(operators,operator) || (typeof value !== 'string' && typeof value !== 'boolean' &&
        !(typeof value === 'number' && Number.isFinite(value)))) throw new Error('cross_source_filter_unsupported');
    binds.push(value);
    const marker = dialect === 'postgres' ? '$' + binds.length : dialect === 'sql_server' ? '@join_p' + binds.length : '?';
    return name + ' ' + operators[operator as keyof typeof operators] + ' ' + marker;
  });
  return {where: predicates.length ? ' WHERE ' + predicates.join(' AND ') : '', binds};
}

export type JoinGroup = { key: string | null; group: string | null; count: number; amountMinor: bigint };
export type JoinedProjectionRow = { join_key: string | null; dimension: string | null; n: string; amount: string; input_count: string };

export function compileJoinProjection(
  input: JoinProjection, relation: string, columns: ReadonlySet<string>, type: AssetType, scope: ConnectorScope | undefined,
  dialect: Dialect,
): { sql:string; binds:Bind[] } {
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
  if (dialect === 'snowflake' || dialect === 'databricks') {
    const quote = (name: string) => dialect === 'snowflake' ? '"' + name.replaceAll('"','""') + '"' : '`' + name.replaceAll('`','``') + '`';
    const {where,binds}=compileFilters(input,columns,scope,dialect,quote);
    return {sql:warehouseProjection(input,relation,dialect,where),binds};
  }
  const postgres = dialect === 'postgres';
  const quote = (name: string) => postgres ? `"${name.replaceAll('"','""')}"` : `[${name.replaceAll(']',']]')}]`;
  const {where,binds}=compileFilters(input,columns,scope,dialect,quote);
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
  const sql = `WITH projected AS (
    SELECT ${top}${binaryGrouping(quote(input.keyColumn))} AS join_key, ${binaryGrouping(dimension)} AS dimension,
      ${amount} AS minor_amount FROM ${relation}${where}${limit}
  ), grouped AS (
    SELECT join_key, dimension, ${count} AS n, COALESCE(SUM(minor_amount),0) AS amount FROM projected GROUP BY join_key,dimension
  )
  SELECT CAST(join_key AS ${text}) AS join_key, CAST(dimension AS ${text}) AS dimension, CAST(n AS ${text}) AS n, CAST(amount AS ${text}) AS amount,
    CAST(SUM(n) OVER () AS ${text}) AS input_count FROM grouped`;
  return {sql,binds};
}

export function projectionGroup(row: JoinedProjectionRow, limit: number): JoinGroup {
  if (BigInt(row.input_count) > BigInt(limit)) throw new Error('cross_source_input_limit');
  return { key: row.join_key, group: row.dimension, count: Number(row.n), amountMinor: BigInt(row.amount) };
}

/**
 * Snowflake and Databricks (decision 73). Keys and dimensions are grouped on the hex of their UTF-8 bytes, so grouping is
 * byte-exact under any column collation, and decoded back to text by decodeHexProjection. The input count comes from a
 * cross join with the total rather than a window function, so INSYGHT's SQL guard can parse the statement in both
 * dialects (node-sql-parser 4.18 parses no window function in its Hive dialect). Identifiers come from the catalog.
 */
function warehouseProjection(input: JoinProjection, relation: string, dialect: 'snowflake' | 'databricks', where: string): string {
  const snowflake = dialect === 'snowflake';
  const quote = (name: string) => snowflake ? `"${name.replaceAll('"', '""')}"` : `\`${name.replaceAll('`', '``')}\``;
  const text = snowflake ? 'VARCHAR' : 'STRING';
  const hex = (value: string) => snowflake ? `HEX_ENCODE(CAST(${value} AS VARCHAR))` : `hex(CAST(${value} AS STRING))`;
  const dimension = input.groupColumn ? hex(quote(input.groupColumn)) : `CAST(NULL AS ${text})`;
  const factor = 10 ** (input.minorUnitScale ?? 0);
  const amount = input.amountColumn ? `CAST(${quote(input.amountColumn)} * ${factor} AS DECIMAL(38,0))` : 'CAST(0 AS DECIMAL(38,0))';
  const name = (alias: string) => quote(alias);
  return `WITH projected AS (SELECT ${hex(quote(input.keyColumn))} AS ${name('join_key')}, ${dimension} AS ${name('dimension')}, ${amount} AS ${name('minor_amount')} FROM ${relation}${where} LIMIT ${input.inputRows + 1}), `
    + `grouped AS (SELECT ${name('join_key')}, ${name('dimension')}, COUNT(*) AS ${name('n')}, COALESCE(SUM(${name('minor_amount')}), 0) AS ${name('amount')} FROM projected GROUP BY ${name('join_key')}, ${name('dimension')}), `
    + `total AS (SELECT SUM(${name('n')}) AS ${name('input_count')} FROM grouped) `
    + `SELECT CAST(g.${name('join_key')} AS ${text}) AS ${name('join_key')}, CAST(g.${name('dimension')} AS ${text}) AS ${name('dimension')}, CAST(g.${name('n')} AS ${text}) AS ${name('n')}, `
    + `CAST(g.${name('amount')} AS ${text}) AS ${name('amount')}, CAST(t.${name('input_count')} AS ${text}) AS ${name('input_count')} FROM grouped g CROSS JOIN total t`;
}

/** Turns a Snowflake or Databricks projection row (hex keys) back into the text keys every reader yields. */
export function decodeHexProjection(row: Record<string, unknown>): JoinedProjectionRow {
  const decode = (value: unknown) => {
    if (value === null || value === undefined) return null;
    const hex = String(value);
    if (!/^(?:[0-9A-Fa-f]{2})*$/.test(hex)) throw new Error('cross_source_invalid_input');
    return Buffer.from(hex, 'hex').toString('utf8');
  };
  return { join_key: decode(row.join_key), dimension: decode(row.dimension), n: String(row.n), amount: String(row.amount), input_count: String(row.input_count) };
}

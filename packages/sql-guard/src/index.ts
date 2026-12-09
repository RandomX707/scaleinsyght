/**
 * Provenance (CLAUDE.md non-negotiable 2, decision 13; decision 73)
 *   Source: RandomX707/INSYGHT backend/agents/sqlGuard.js, main at 56669ee. Copied 30 Nov 2026.
 *   Changes: TypeScript types and an ES module export only. Rules, messages and limits are unchanged. One adaptation,
 *   30 Nov 2026: the dialect map gains `databricks: 'Hive'`, the same entry INSYGHT added at main e9279e0 with its
 *   Databricks connector (before it, a Databricks statement fell through to the MySQL dialect).
 *   9 Dec 2026 (decision 91): the map gains `sqlserver` and `sql_server: 'TransactSQL'` for the SQL Server connector (before
 *   it, a T-SQL statement fell through to the MySQL dialect). Rules, messages and limits are still unchanged.
 *   10 Dec 2026 (decision 100, K45): the injection and multiple-statement scans read the text with quoted identifiers and
 *   string literals emptied (./quoted.ts), so a name such as "semi;colon" or "dash--dash" is not read as SQL. The parse
 *   still reads the original text. Where quoting is ambiguous (comments, backslashes, dollar quoting) the whole text is
 *   scanned as before.
 *   Its tests (backend/tests/agents/sqlGuard.test.js at 56669ee) are ported to tests/unit/sql-guard.test.ts.
 *
 * Decision-13 security and licence review (30 Nov 2026)
 *   - Licence: INSYGHT is first-party code of the same owner. The one dependency, node-sql-parser, is Apache-2.0; it is
 *     pinned to 4.18.0, the version INSYGHT locks, so the copied tests hold. Its one dependency, big-integer, is Unlicense.
 *   - What it does: parses one statement into an AST (no regex rewriting of the statement's meaning), allows SELECT only,
 *     refuses multiple statements, nested writes (writable CTEs), injection shapes and, for PostgreSQL, system catalogs
 *     and file or session functions; checks every referenced object against an explicit allowlist when one is given; and
 *     bounds the row count with LIMIT.
 *   - What it does not do: it holds no credentials, opens no connection and runs nothing. It is a check in front of a
 *     read-only login, never a replacement for one (non-negotiable 3).
 *   - Known limits, unchanged from the source: an unknown connection type parses as MySQL; the Hive dialect (Databricks)
 *     parses no window function, no TABLESAMPLE clause and no bind marker; the function allowlist applies to PostgreSQL only; for dialects other than governed PostgreSQL, LIMIT is appended
 *     as text. Callers that must not have their statement rewritten run their original text after a safe result
 *     (as INSYGHT's Snowflake connector does).
 *   - Used by: the Snowflake and Databricks connectors (decision 73), and the PostgreSQL, SQL Server and Excel connectors
 *     through packages/connectors/src/read-only-guard.ts (decision 91), which checks a parse-only copy and runs the original.
 *
 * SQL Guard — deterministic SQL safety layer.
 * Uses node-sql-parser for proper AST analysis (not regex).
 *
 * Rules:
 *  - Only SELECT statements allowed (no DDL/DML)
 *  - No multiple statements (no semicolons joining statements)
 *  - Only authorized tables may be queried
 *  - Auto-injects LIMIT 50 if no LIMIT present; caps at 5000 if LIMIT > 5000
 */

import sqlParser from 'node-sql-parser';
import { maskQuoted } from './quoted.js';
export { splitQuoted, maskQuoted, mapOutsideQuoted, parseableQuoted, parseableName, type Segment } from './quoted.js';

const { Parser } = sqlParser as unknown as { Parser: new () => SqlParser };

/** The parts of node-sql-parser's Parser this module uses. */
type SqlParser = {
  astify(sql: string, options: { database: string }): AstNode | AstNode[];
  sqlify(ast: AstNode, options: { database: string }): string;
};
/** node-sql-parser's AST, walked generically: every node is a plain object. */
type AstNode = { [key: string]: unknown };
type LimitValue = { type: string; value: number | string };
type LimitClause = { seperator: string; value: LimitValue[] };

export type GuardConnectionType = 'starrocks' | 'hive' | 'postgres' | 'postgresql' | 'snowflake' | 'databricks' | (string & {});
export type GuardOptions = {
  /** Refuse unless an object or schema allowlist is given and every referenced object is on it. */
  requireAllowlist?: boolean;
  /** Schema-level allowlist: schema.object is accepted for these schemas. */
  allowedSchemas?: string[];
  /** LIMIT added when the statement has none (default 50). */
  defaultLimit?: number;
  /** Highest LIMIT kept (default 5000). */
  maxLimit?: number;
};
export type GuardResult = { safe: true; sql: string } | { safe: false; sql: ''; error: string };

// Dialect mapping from connection type to node-sql-parser database option
const DIALECT_MAP: Record<string, string> = {
  starrocks: 'MySQL',
  hive: 'Hive',
  postgres: 'PostgresQL',
  postgresql: 'PostgresQL',
  snowflake: 'Snowflake',
  databricks: 'Hive',
  sqlserver: 'TransactSQL',
  sql_server: 'TransactSQL',
};

const BLOCKED_STATEMENT_TYPES = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'DROP', 'CREATE', 'ALTER', 'TRUNCATE',
  'REPLACE', 'MERGE', 'GRANT', 'REVOKE', 'CALL', 'EXEC', 'EXECUTE',
  'SET', 'USE', 'BEGIN', 'COMMIT', 'ROLLBACK',
  'COPY', 'PUT', 'GET', 'LIST', 'REMOVE', 'UNDROP',
]);

// Patterns that indicate SQL injection regardless of AST type
const INJECTION_PATTERNS = [
  /;\s*(insert|update|delete|drop|create|alter|truncate|merge)\b/i,
  /\binto\s+outfile\b/i,
  /\binto\s+dumpfile\b/i,
  /\bload\s+data\b/i,
  /--[^\n]*/,
];

const unsafe = (error: string): GuardResult => ({ safe: false, sql: '', error });

/**
 * Validate and sanitize a SQL string.
 *
 * @param sql - Raw SQL
 * @param allowedTables - Fully qualified table names the user may access, e.g. ['db.orders']
 * @param connType - Connection type ('starrocks' | 'hive' | 'postgres' | 'snowflake' | 'databricks')
 * options.allowedSchemas - optional schema-level allowlist (schema.object accepted for listed schemas)
 */
export function guardSql(sql: unknown, allowedTables: string[] = [], connType: GuardConnectionType = 'starrocks', options: GuardOptions = {}): GuardResult {
  if (!sql || typeof sql !== 'string') {
    return unsafe('No SQL provided.');
  }

  // Strip trailing semicolons before parsing (some LLMs add them)
  const clean = sql.trim().replace(/;+$/, '');

  // Decision 100: the scans read the SQL around quoted names and values; ; or -- inside quotes is text. The split is
  // conservative (comments, backslashes, dollar quoting or an open quote leave the whole text scanned, as before).
  const scanned = maskQuoted(clean, connType ?? '');

  // Reject injection patterns before AST parse
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(scanned)) {
      return unsafe('SQL injection pattern detected.');
    }
  }

  // Reject if there's still a semicolon (multiple statements)
  if (scanned.includes(';')) {
    return unsafe('Multiple SQL statements are not allowed.');
  }

  const database = DIALECT_MAP[connType?.toLowerCase()] || 'MySQL';
  const parser = new Parser();

  let ast: AstNode | AstNode[];
  try {
    ast = parser.astify(clean, { database });
  } catch (e) {
    return unsafe(`SQL parse error: ${(e as Error).message}`);
  }

  // Normalize: parser may return array for multi-statement
  const statements = Array.isArray(ast) ? ast : [ast];

  if (statements.length > 1) {
    return unsafe('Multiple SQL statements are not allowed.');
  }

  const stmt = statements[0];

  // Only SELECT allowed
  if (!stmt || String(stmt.type ?? '').toUpperCase() !== 'SELECT') {
    const type = String(stmt?.type ?? '').toUpperCase() || 'UNKNOWN';
    if (BLOCKED_STATEMENT_TYPES.has(type)) {
      return unsafe(`${type} statements are not permitted. Only SELECT is allowed.`);
    }
    return unsafe('Only SELECT statements are allowed.');
  }

  const isPostgres = ['postgres', 'postgresql'].includes(connType?.toLowerCase());
  if (isPostgres && (stmt.into as { position?: unknown } | undefined)?.position) {
    return unsafe('SELECT INTO is not permitted.');
  }
  if (isPostgres && (stmt.lock || stmt.for_update)) {
    return unsafe('Row-locking clauses are not permitted.');
  }

  if (hasNestedWrite(stmt)) {
    return unsafe('Writable CTEs and nested write operations are not permitted.');
  }

  if (isPostgres) {
    const blockedFunction = findBlockedFunction(stmt);
    if (blockedFunction) return unsafe(`Function "${blockedFunction}" is not permitted.`);
    if (options.requireAllowlist) {
      const unsupportedFunction = findUnsupportedFunction(stmt);
      if (unsupportedFunction) return unsafe(`Function "${unsupportedFunction}" is not approved for governed queries.`);
    }
  }

  // Table authorization check (when allowedTables and/or allowedSchemas are provided).
  // allowedSchemas grants schema-level access: any schema.object whose schema is listed
  // is permitted. Names must be exactly schema-qualified; bare or 3-part names never match.
  const allowedSchemaSet = new Set((options.allowedSchemas || []).map((schema) => String(schema).toLowerCase()));
  if (options.requireAllowlist && allowedTables.length === 0 && allowedSchemaSet.size === 0) {
    return unsafe('An explicit object allowlist is required.');
  }
  if (allowedTables.length > 0 || allowedSchemaSet.size > 0) {
    const allowedSet = new Set(allowedTables.map((t) => t.toLowerCase()));
    const referencedTables = extractTables(stmt);
    if (options.requireAllowlist && referencedTables.length === 0) {
      return unsafe('Governed queries must reference an approved object.');
    }
    for (const tbl of referencedTables) {
      if (isPostgres && /^(pg_catalog|information_schema)\./i.test(tbl)) {
        return unsafe(`System catalog "${tbl}" is not accessible.`);
      }
      const lowered = tbl.toLowerCase();
      if (allowedSet.has(lowered)) continue;
      const parts = lowered.split('.');
      if (parts.length === 2 && allowedSchemaSet.has(parts[0]!)) continue;
      return unsafe(`Table "${tbl}" is not accessible in the current connection context.`);
    }
  }

  const defaultLimit = options.defaultLimit || 50;
  const maxLimit = options.maxLimit || 5000;
  if (isPostgres && options.requireAllowlist) {
    const bounded = boundPostgresLimit(stmt, defaultLimit, maxLimit, parser, database);
    if ('error' in bounded) return unsafe(bounded.error);
    return { safe: true, sql: bounded.sql };
  }

  // Inject LIMIT 50 if absent; cap at 5000 if user exceeded it
  const withLimit = injectLimit(clean, stmt, defaultLimit, maxLimit, database, parser);

  return { safe: true, sql: withLimit };
}

function boundPostgresLimit(ast: AstNode, defaultRows: number, maxRows: number, parser: SqlParser, database: string): { sql: string } | { error: string } {
  const limit = ast.limit as LimitClause | undefined;
  if (!limit || !Array.isArray(limit.value) || limit.value.length === 0) {
    ast.limit = { seperator: '', value: [{ type: 'number', value: defaultRows }] };
    return { sql: parser.sqlify(ast, { database }) };
  }
  const values = Array.isArray(limit.value) ? limit.value : [];
  if (limit.seperator === 'offset' && values.length === 1) {
    const offset = Number(values[0]?.value);
    if (!Number.isInteger(offset) || offset < 0 || offset > maxRows) return { error: `OFFSET must be an integer between 0 and ${maxRows}.` };
    limit.value = [{ type: 'number', value: defaultRows }, values[0]!];
    return { sql: parser.sqlify(ast, { database }) };
  }
  const rowCount = Number(values[0]?.value);
  if (!Number.isInteger(rowCount) || rowCount < 0) return { error: 'LIMIT must be a non-negative integer.' };
  values[0]!.value = Math.min(rowCount, maxRows);
  if (limit.seperator === 'offset' && values.length > 1) {
    const offset = Number(values[1]?.value);
    if (!Number.isInteger(offset) || offset < 0 || offset > maxRows) return { error: `OFFSET must be an integer between 0 and ${maxRows}.` };
  }
  return { sql: parser.sqlify(ast, { database }) };
}

/** Extract all table references from a SELECT AST node */
export function extractTables(stmt: AstNode): string[] {
  const tables: string[] = [];
  const seen = new Set<string>();

  const cteNames = new Set(((stmt.with as AstNode[] | null | undefined) || [])
    .map((cte) => String((cte.name as { value?: unknown } | undefined)?.value || cte.name || '').toLowerCase()).filter(Boolean));

  function addTable(node: AstNode) {
    if (!node || typeof node !== 'object') return;
    // A 3-part name (db.schema.table) keeps its middle part in node.schema. Report all
    // parts so it can never be mistaken for a 2-part schema.table allowlist entry.
    const qualifier = [node.db, node.schema].filter((part): part is string => typeof part === 'string' && Boolean(part)).map((part) => `${part}.`).join('');
    const name = node.table || node.name;
    if (!name || (!qualifier && cteNames.has(String(name).toLowerCase()))) return;
    const full = `${qualifier}${String(name)}`.toLowerCase();
    if (!seen.has(full)) { seen.add(full); tables.push(`${qualifier}${String(name)}`); }
  }

  function visit(node: unknown, parentKey = '') {
    if (!node || typeof node !== 'object') return;
    const item = node as AstNode;
    if (item.type === 'table_ref' || (item.table && item.db) || (parentKey === 'from' && item.table)) addTable(item);
    for (const key of Object.keys(item)) {
      if (key === 'type') continue;
      const val = item[key];
      if (Array.isArray(val)) val.forEach((entry) => visit(entry, key));
      else if (val && typeof val === 'object') visit(val, key);
    }
  }
  visit(stmt);
  return tables;
}

function hasNestedWrite(stmt: AstNode): boolean {
  let found = false;
  function visit(node: unknown, root = false) {
    if (!node || typeof node !== 'object' || found) return;
    const item = node as AstNode;
    if (!root && item.type && BLOCKED_STATEMENT_TYPES.has(String(item.type).toUpperCase())) found = true;
    for (const value of Object.values(item)) {
      if (Array.isArray(value)) value.forEach((entry) => visit(entry));
      else if (value && typeof value === 'object') visit(value);
    }
  }
  visit(stmt, true);
  return found;
}

const BLOCKED_POSTGRES_FUNCTIONS = new Set([
  'pg_read_file', 'pg_read_binary_file', 'pg_ls_dir', 'pg_stat_file',
  'lo_import', 'lo_export', 'dblink', 'dblink_exec', 'query_to_xml',
  'pg_terminate_backend', 'pg_cancel_backend', 'set_config',
]);

function functionName(node: AstNode): string {
  const raw = typeof node.name === 'string' ? node.name : (node.name as { name?: Array<{ value?: unknown }> } | undefined)?.name?.[0]?.value;
  return String(raw || '').toLowerCase().split('.').pop() ?? '';
}

function findBlockedFunction(stmt: AstNode): string | null {
  let found: string | null = null;
  function visit(node: unknown) {
    if (!node || typeof node !== 'object' || found) return;
    const item = node as AstNode;
    if (item.type === 'function') {
      const name = functionName(item);
      if (BLOCKED_POSTGRES_FUNCTIONS.has(name)) found = name;
    }
    for (const value of Object.values(item)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  }
  visit(stmt);
  return found;
}

const ALLOWED_POSTGRES_FUNCTIONS = new Set([
  'count', 'sum', 'avg', 'min', 'max', 'round', 'coalesce', 'nullif',
  'date_trunc', 'extract', 'lower', 'upper', 'trim', 'length', 'abs',
  'ceil', 'ceiling', 'floor', 'greatest', 'least', 'stddev', 'stddev_pop',
  'stddev_samp', 'variance', 'var_pop', 'var_samp', 'json_agg', 'jsonb_agg',
  'array_agg',
]);

function findUnsupportedFunction(stmt: AstNode): string | null {
  let found: string | null = null;
  function visit(node: unknown) {
    if (!node || typeof node !== 'object' || found) return;
    const item = node as AstNode;
    if (item.type === 'function' || item.type === 'aggr_func') {
      const name = functionName(item);
      if (name && !ALLOWED_POSTGRES_FUNCTIONS.has(name)) found = name;
    }
    for (const value of Object.values(item)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  }
  visit(stmt);
  return found;
}

/** Inject default LIMIT when absent; cap at maxCap when user exceeds it */
function injectLimit(sql: string, ast: AstNode, defaultRows: number, maxCap: number, database: string, parser: SqlParser): string {
  try {
    // No LIMIT clause — inject default
    if (!ast.limit) {
      return `${sql} LIMIT ${defaultRows}`;
    }

    // LIMIT exists — only cap if it exceeds maxCap
    // node-sql-parser stores limit as { seperator: '', value: [{type, value}] }
    const limitVal = (ast.limit as LimitClause | undefined)?.value;
    if (Array.isArray(limitVal) && limitVal.length > 0) {
      const rowCount = Number(limitVal[0]?.value);
      if (!isNaN(rowCount) && rowCount > maxCap) {
        limitVal[0]!.value = maxCap;
        return parser.sqlify(ast, { database });
      }
    }

    return sql;
  } catch {
    // If any manipulation fails, append default as string fallback
    if (!/\bLIMIT\b/i.test(sql)) {
      return `${sql} LIMIT ${defaultRows}`;
    }
    return sql;
  }
}

/**
 * Decision 100: how many statements the pinned parser reads in `sql` for this connection type, or null when it cannot
 * parse it. Used by the contract tests to show the masked scans never see fewer statements than the parser does.
 */
export function parsedStatementCount(sql: string, connType: GuardConnectionType): number | null {
  const database = DIALECT_MAP[connType?.toLowerCase()] || 'MySQL';
  try { const ast = new Parser().astify(sql.trim().replace(/;+$/, ''), { database }); return Array.isArray(ast) ? ast.length : 1; }
  catch { return null; }
}

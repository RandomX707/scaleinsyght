// The SQL guard in front of the PostgreSQL, SQL Server and Excel connectors (decision 91, assumed 9 Dec 2026, pending
// Yashaswi). Every statement these connectors send is checked here before any source call; the original text runs
// unchanged, as the Snowflake connector does (decision 73). The read-only login stays the real boundary
// (non-negotiable 3); this check is in front of it, never a replacement for it.
//
// A statement is sent only if one of these holds:
//   1. INSYGHT's guard (guardSql) accepts it as one SELECT. The guard parses a copy in which bind markers become the
//      number 1 (valid wherever a bind can stand, LIMIT included), and two constructs the pinned parser (node-sql-parser 4.18.0) cannot read are mapped: T-SQL's COUNT_BIG(
//      becomes COUNT(, and PostgreSQL casts (::type) are dropped. Neither mapping can add or remove a write.
//   2. It is one of the session statements below, matched exactly (transaction control the connectors issue themselves).
//   3. Its shape is one of PINNED_SHAPES: catalog and profile reads the parser cannot read at all. A shape is the
//      statement with quoted identifiers, numbers and bind markers replaced by placeholders and spaces collapsed; every
//      keyword, function, operator and string literal is kept, so a statement that differs in anything but the names and
//      numbers it reads is refused.
// Anything else is refused with `<connector>_query_denied` and never sent.
import { guardSql, mapOutsideQuoted, parseableQuoted } from '@scaleinsyght/sql-guard';
import { PINNED_SHAPES } from './pinned-statements.js';

export type GuardedConnector = 'postgres' | 'sql_server' | 'excel';

/** Transaction control the connectors issue themselves, matched exactly. */
export const SESSION_STATEMENTS: Record<GuardedConnector, readonly string[]> = {
  postgres: ['BEGIN READ ONLY', 'COMMIT', "SET LOCAL search_path TO ''", 'FETCH FORWARD 1024 FROM join_input'],
  sql_server: [],
  excel: [],
};

/** PostgreSQL's join input is read through a cursor: the statement inside it is what is checked. */
const CURSOR_PREFIX = 'DECLARE join_input NO SCROLL CURSOR FOR ';

const DIALECT: Record<GuardedConnector, string> = { postgres: 'postgres', sql_server: 'sql_server', excel: 'postgres' };
const NO_LIMIT = { defaultLimit: Number.MAX_SAFE_INTEGER, maxLimit: Number.MAX_SAFE_INTEGER };

// Clauses the pinned parser cannot read, removed from the parse-only copy only in these exact, content-free forms: a row
// count, a sample percentage, a collation name, a type length or name, a plain column list. None can hold a statement,
// so removing one cannot hide a write; any other form stays in the copy, fails to parse and is refused.
const TSQL_TOP = /\bTOP \(\d{1,9}\)\s*/gi;
const TABLESAMPLE_PERCENT = /\s+TABLESAMPLE SYSTEM \(\d{1,3}(?:\.\d{1,6})? PERCENT\)/gi;
const MAX_LENGTH = /\b(n?varchar|varbinary)\(max\)/gi;
// The parser knows no varbinary type: in the copy it is read as nvarchar, a type name only.
const VARBINARY = /\bAS varbinary\((\d{1,4})\)/gi;
const WITHIN_GROUP_ORDER = /\s+WITHIN GROUP \(ORDER BY [A-Za-z_][A-Za-z0-9_.]*(?: (?:ASC|DESC))?(?:, ?[A-Za-z_][A-Za-z0-9_.]*(?: (?:ASC|DESC))?)*\)/gi;
const PG_COLLATE = /\s+COLLATE "[A-Za-z0-9_.-]{1,64}"/g;

/** The copy the guard parses; never sent. */
// Decision 100 (10 Dec 2026, K45): the mappings change only the SQL between quoted names and values, so a column named
// [at@x], "col $1" or "cast::int" keeps its name in the copy. Where quoting is ambiguous the whole text is mapped, as before.
export function parseCopy(sql: string, connector: GuardedConnector): string {
  if (connector === 'sql_server') return mapOutsideQuoted(sql, 'sql_server', (code) => code.replace(/@[A-Za-z_][A-Za-z0-9_]*/g, '1').replace(/\bCOUNT_BIG\s*\(/gi, 'COUNT(')
    .replace(TSQL_TOP, '').replace(TABLESAMPLE_PERCENT, '').replace(MAX_LENGTH, '$1(4000)').replace(VARBINARY, 'AS nvarchar($1)').replace(WITHIN_GROUP_ORDER, ''));
  return mapOutsideQuoted(sql, 'postgres', (code) => code.replace(/\$\d+/g, '1').replace(/::\s*[A-Za-z_][A-Za-z0-9_]*(\s*\[\])?/g, '')).replace(PG_COLLATE, '');
}

/** A statement's shape: quoted identifiers, numbers and bind markers become placeholders; nothing else changes. */
export function statementShape(sql: string): string {
  let out = ''; let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    if (char === "'") { // a string literal is kept verbatim
      let end = index + 1;
      for (;;) { if (end >= sql.length) return sql; if (sql[end] === "'") { if (sql[end + 1] === "'") { end += 2; continue; } break; } end += 1; }
      out += sql.slice(index, end + 1); index = end + 1; continue;
    }
    if (char === '"' || char === '[') { // a quoted identifier
      const close = char === '"' ? '"' : ']'; let end = index + 1;
      for (;;) { if (end >= sql.length) return sql; if (sql[end] === close) { if (sql[end + 1] === close) { end += 2; continue; } break; } end += 1; }
      out += '<name>'; index = end + 1; continue;
    }
    if (/[0-9]/.test(char) && !/[A-Za-z0-9_$]/.test(sql[index - 1] ?? '')) { let end = index; while (/[0-9]/.test(sql[end] ?? '')) end += 1; out += '<n>'; index = end; continue; }
    if ((char === '$' && /[0-9]/.test(sql[index + 1] ?? '')) || (char === '@' && /[A-Za-z_]/.test(sql[index + 1] ?? ''))) {
      let end = index + 1; while (/[A-Za-z0-9_]/.test(sql[end] ?? '')) end += 1; out += '<bind>'; index = end; continue;
    }
    out += char; index += 1;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** Throws `<connector>_query_denied` unless the statement may be sent (see the header). */
export function assertReadOnlyStatement(sql: string, connector: GuardedConnector): void {
  const text = sql.trim();
  if (SESSION_STATEMENTS[connector].includes(text)) return;
  const statement = connector === 'postgres' && text.startsWith(CURSOR_PREFIX) ? text.slice(CURSOR_PREFIX.length) : text;
  const checked = guardSql(parseableQuoted(parseCopy(statement, connector), DIALECT[connector]), [], DIALECT[connector], NO_LIMIT);
  if (checked.safe) return;
  if (PINNED_SHAPES[connector].includes(statementShape(statement))) return;
  const error = new Error(`${connector === 'sql_server' ? 'sqlserver' : connector}_query_denied`);
  (error as Error & { reason?: string }).reason = checked.error;
  throw error;
}

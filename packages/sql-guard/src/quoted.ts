/**
 * Decision 100 (10 Dec 2026, K45): where a statement's quoted identifiers and string literals are, so the checks that
 * look for bind markers, comments and statement separators read only the SQL around them. Inside quotes, ?, $1, @x, ::,
 * --, /* and ; are characters of a name or a value, never SQL: a Snowflake column named "intraop?" was counted as a bind
 * marker and refused.
 *
 * Conservative by construction: the split is returned only when the text is unambiguous for every dialect we send to.
 * It is null (callers then check the whole text, exactly as before) when the text has
 *   - a comment outside quotes (a quote character inside a comment would be read differently by the source),
 *   - a backslash inside quotes (some dialects escape with it, others do not),
 *   - a $ outside quotes other than a $n bind marker (dollar quoting: $$, $tag$),
 *   - an unterminated quote, or
 *   - a dialect without its own quote table (QUOTES).
 * Adversarial cases: tests/contracts/c7_quote_masking_never_hides_a_statement_or_a_write.test.ts.
 * A doubled closing character stays inside the quoted token ("a""b", 'it''s', [a]]b], `a``b`), as every dialect reads it.
 */
export type Segment = { quoted: boolean; text: string };

/**
 * Quote characters per dialect, exactly as each source reads them; never a union. ' and " quote in all four (in
 * Databricks " is a string, elsewhere an identifier); backticks quote only in Databricks (Spark SQL), brackets only in SQL
 * Server. A dialect not listed here is never split: its text is checked strictly, as before decision 100.
 */
const QUOTES: Record<string, ReadonlyMap<string, string>> = (() => {
  const base: Array<[string, string]> = [["'", "'"], ['"', '"']];
  const ansi = new Map(base); const spark = new Map([...base, ['`', '`']]); const tsql = new Map([...base, ['[', ']']]);
  return { postgres: ansi, postgresql: ansi, snowflake: ansi, databricks: spark, hive: spark, sql_server: tsql, sqlserver: tsql, transactsql: tsql };
})();
const BACKTICK_DIALECTS = new Set(['databricks', 'hive']);
const BRACKET_DIALECTS = new Set(['sql_server', 'sqlserver', 'transactsql']);

/** The statement as code and quoted tokens, in order; null when it is not unambiguous (see above). */
export function splitQuoted(sql: string, dialect: string): Segment[] | null {
  const close = QUOTES[dialect.toLowerCase()];
  if (!close) return null;
  const segments: Segment[] = [];
  let code = ''; let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    if ((char === '-' && sql[index + 1] === '-') || (char === '/' && sql[index + 1] === '*')) return null;
    // Outside quotes a $ is allowed only as a $n bind marker: $$, $tag$ (PostgreSQL, Snowflake) and anything else
    // with a $ are not modelled, so the text is checked strictly.
    if (char === '$' && !/[0-9]/.test(sql[index + 1] ?? '')) return null;
    const closing = close.get(char);
    if (!closing) { code += char; index += 1; continue; }
    let end = index + 1;
    for (;;) {
      if (end >= sql.length) return null;
      const inside = sql[end]!;
      if (inside === '\\') return null;
      if (inside === closing) { if (sql[end + 1] === closing) { end += 2; continue; } break; }
      end += 1;
    }
    if (code) { segments.push({ quoted: false, text: code }); code = ''; }
    segments.push({ quoted: true, text: sql.slice(index, end + 1) });
    index = end + 1;
  }
  if (code) segments.push({ quoted: false, text: code });
  return segments;
}

/** The text with every quoted token emptied ("", '', [], ``), for scans; the whole text when the split is null. */
export function maskQuoted(sql: string, dialect: string): string {
  const segments = splitQuoted(sql, dialect);
  if (!segments) return sql;
  return segments.map((segment) => (segment.quoted ? `${segment.text[0]}${segment.text.at(-1)}` : segment.text)).join('');
}

/** Applies `change` to the code between quoted tokens only; to the whole text when the split is null. */
export function mapOutsideQuoted(sql: string, dialect: string, change: (code: string) => string): string {
  const segments = splitQuoted(sql, dialect);
  if (!segments) return change(sql);
  return segments.map((segment) => (segment.quoted ? segment.text : change(segment.text))).join('');
}

/**
 * For a parse-only copy: the pinned parser (node-sql-parser 4.18.0) cannot read a doubled closing character inside a
 * quoted identifier ("say ""hi""", [a]]b], `a``b`), so in the copy each pair becomes _. The change is inside a closed
 * identifier and cannot alter the statement's structure; string literals are left alone. Allow-list names go through
 * parseableName so they still match. The text sent to the source is never this copy.
 */
export function parseableQuoted(sql: string, dialect: string): string {
  const segments = splitQuoted(sql, dialect);
  if (!segments) return sql;
  return segments.map((segment) => {
    if (!segment.quoted || segment.text[0] === "'") return segment.text;
    const closer = segment.text.at(-1)!;
    return `${segment.text[0]}${segment.text.slice(1, -1).replaceAll(closer + closer, '_')}${closer}`;
  }).join('');
}

/** An allow-list name as parseableQuoted leaves it in the copy: each identifier closing character becomes _. */
export function parseableName(name: string, dialect: string): string {
  const d = dialect.toLowerCase();
  const closer = BACKTICK_DIALECTS.has(d) ? '`' : BRACKET_DIALECTS.has(d) ? ']' : '"';
  return name.replaceAll(closer, '_');
}

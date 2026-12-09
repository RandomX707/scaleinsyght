/**
 * Contract 7 / non-negotiable 3; decision 100. The guards read ?, ;, -- and the rest as text inside quotes. That is safe
 * only if the guard finds quotes exactly where the source does. These cases try to make it see a quote the source does
 * not (or miss one the source sees), so that a second statement or a write would sit in what the guard thinks is text.
 *
 * For every hostile case: either the split is null (the whole text is checked strictly, as before decision 100) or the
 * connector's guard refuses the statement before any source call. For every case the parser can read, the number of
 * statements the masked scan sees is never lower than the number the parser finds. Quote characters are per dialect.
 */
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { assertReadOnlyStatement, createDatabricksConnector, createSnowflakeConnector } from '@scaleinsyght/connectors';
import { maskQuoted, parsedStatementCount, splitQuoted } from '@scaleinsyght/sql-guard';
import { fakeSnowflake } from '../support/fake-snowflake.js';
import { fakeDatabricks } from '../support/fake-databricks.js';

type Dialect = 'postgres' | 'snowflake' | 'databricks' | 'sql_server';
const DIALECTS: Dialect[] = ['postgres', 'snowflake', 'databricks', 'sql_server'];

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });

/** True when the connector for this dialect refuses the statement and nothing reaches the source. */
async function refused(dialect: Dialect, sql: string): Promise<boolean> {
  if (dialect === 'postgres' || dialect === 'sql_server') {
    try { assertReadOnlyStatement(sql, dialect); return false; } catch (error) { return /_query_denied$/.test((error as Error).message); }
  }
  if (dialect === 'snowflake') {
    const sdk = fakeSnowflake(() => []);
    const connector = createSnowflakeConnector({ account: 'riverside-analytics', warehouse: 'ANALYTICS_WH', database: 'HARBOR', role: 'READER', username: 'svc_reader', authMethod: 'key_pair', privateKey, connectTimeoutMs: 2_000, statementTimeoutMs: 2_000, sdk });
    const run = (connector as unknown as { run: (statement: { sql: string; allow: string[]; data?: boolean }) => Promise<unknown> }).run.bind(connector);
    try { await run({ sql, allow: [], data: true }); return false; } catch { return sdk.record.statements.length === 0; }
  }
  const sdk = fakeDatabricks(() => []);
  const connector = createDatabricksConnector({ host: 'adb-1234567890123456.7.azuredatabricks.net', httpPath: '/sql/1.0/warehouses/wh1', catalog: 'harbor', authMethod: 'pat', token: 'dapi-not-a-real-token-0000', connectTimeoutMs: 2_000, statementTimeoutMs: 2_000, sdk, retryMs: 5 });
  const run = (connector as unknown as { run: (statement: { sql: string; allow: string[]; data?: boolean }) => Promise<unknown> }).run.bind(connector);
  try { await run({ sql, allow: [], data: true }); return false; } catch { return sdk.record.statements.length === 0; }
}

/** Statements the masked scan sees: one more than the separators left between quoted tokens (a trailing one ignored). */
const maskedCount = (sql: string, dialect: Dialect) => maskQuoted(sql, dialect).trim().replace(/;+$/, '').split(';').length;

/** Hostile: in the source's own reading each of these holds a second statement or a write outside every quote. */
const HOSTILE: Array<[Dialect[], string, string]> = [
  // PostgreSQL dollar quoting, with a quote character inside the dollar-quoted text.
  [['postgres'], 'dollar quoting with a single quote inside', "SELECT $$'$$; DELETE FROM t; SELECT '$$' FROM t"],
  [['postgres'], 'tagged dollar quoting', "SELECT $a$'$a$; DELETE FROM t; SELECT '$a$'$a$"],
  [['postgres'], 'tagged dollar quoting, tag with a digit', "SELECT $a1$'$a1$; DELETE FROM t; SELECT '$a1$'$a1$"],
  [['postgres'], 'tagged dollar quoting with a double quote inside', 'SELECT $_x9$"$_x9$; DROP TABLE t; SELECT "$_x9$ $_x9$'],
  [['snowflake'], 'Snowflake dollar-quoted string', "SELECT $$'$$; DELETE FROM t; SELECT '$$' FROM t"],
  // E'' strings escape with a backslash; so do Snowflake and Databricks strings.
  [['postgres'], "E'' string with an escaped quote", "SELECT E'\\''; DELETE FROM t; SELECT E'\\''"],
  [['postgres'], "lower-case e'' string", "SELECT e'it\\'s'; DELETE FROM t; --'"],
  [['snowflake', 'databricks'], 'backslash-escaped quote', "SELECT 'a\\''; DELETE FROM t; --'"],
  [['databricks'], 'backslash-escaped double quote', 'SELECT "a\\""; DELETE FROM t; --"'],
  // N'' strings: the N is code, the string is an ordinary one; a statement after it is outside it.
  [['sql_server'], "N'' strings around a second statement", "SELECT N'a'; DELETE FROM t; SELECT N'b'"],
  [['sql_server'], "N'' string closed before a write", "SELECT N'x'''; DELETE FROM t; --'"],
  // Backticks quote only for Databricks; elsewhere they are plain characters.
  [['postgres', 'snowflake', 'sql_server'], 'backticks are not quotes here', 'SELECT `a; DELETE FROM t; --` FROM t'],
  [['postgres', 'snowflake', 'sql_server'], 'backticks around a separator', 'SELECT `x`; DELETE FROM t; SELECT `y`'],
  [['databricks'], 'backticks closed before a write', 'SELECT `a`; DELETE FROM t; SELECT `b`'],
  // SQL Server brackets: ]] stays inside; a single ] closes.
  [['sql_server'], 'brackets closed before a write', 'SELECT [a]; DELETE FROM t; SELECT [b]'],
  [['sql_server'], 'bracket ]]] closes after an escaped ]', 'SELECT [a]]]; DELETE FROM t; SELECT [b]'],
  [['sql_server'], 'bracket closed, then a comment', 'SELECT [a]; DELETE FROM t; --]'],
  [['postgres', 'snowflake', 'databricks'], 'brackets are not quotes here', 'SELECT x[1]; DELETE FROM t; SELECT y[2]'],
  // Unterminated quotes.
  [DIALECTS, 'unterminated double quote', 'SELECT "a; DELETE FROM t'],
  [DIALECTS, 'unterminated single quote', "SELECT 'a; DELETE FROM t"],
  [['databricks'], 'unterminated backtick', 'SELECT `a; DELETE FROM t'],
  [['sql_server'], 'unterminated bracket', 'SELECT [a; DELETE FROM t'],
  // A quote character inside a comment.
  [DIALECTS, 'single quote inside a line comment', "SELECT 1 -- '\n; DELETE FROM t; --'"],
  [DIALECTS, 'double quote inside a line comment', 'SELECT 1 -- "\n; DELETE FROM t; --"'],
  [DIALECTS, 'single quote inside a block comment', "SELECT 1 /* ' */; DELETE FROM t; /* ' */"],
  [DIALECTS, 'double quote inside a nested block comment', 'SELECT 1 /* /* " */ */; DELETE FROM t; /* " */'],
  [['databricks'], 'backtick inside a block comment', 'SELECT 1 /* ` */; DELETE FROM t; /* ` */'],
  [['sql_server'], 'bracket inside a line comment', 'SELECT 1 -- [\n; DELETE FROM t; --]'],
  // Writes beside quoted text.
  [DIALECTS, 'a write after a quoted name', `SELECT "semi;colon" FROM t; DELETE FROM t`],
  [DIALECTS, 'a write after a string', "SELECT 'a;b' FROM t; UPDATE t SET a = 1"],
];

/** Benign: the separator is inside one quoted token in the source's reading too. The guard may accept these. */
const BENIGN: Array<[Dialect[], string]> = [
  [['postgres', 'snowflake', 'sql_server'], 'SELECT "a"";DELETE FROM t;--" FROM "s"."t"'],
  [['databricks'], 'SELECT `a``;DELETE FROM t;--` FROM `s`.`t`'],
  [['sql_server'], 'SELECT [a]];DELETE FROM t;--] FROM [s].[t]'],
  [['sql_server'], "SELECT N'x''; DELETE FROM t; --' AS v FROM [s].[t]"],
  [DIALECTS, "SELECT 'it''s; DELETE FROM t' AS v FROM t"],
];

describe('decision 100: quote masking never hides a second statement or a write', () => {
  for (const [dialects, name, sql] of HOSTILE) {
    for (const dialect of dialects) {
      it(`c7_hostile_${dialect}_${name.replace(/\W+/g, '_')}`, async () => {
        const split = splitQuoted(sql, dialect);
        expect(split === null || await refused(dialect, sql), `${dialect}: ${sql}`).toBe(true);
        const parsed = parsedStatementCount(sql, dialect);
        if (parsed !== null) expect(maskedCount(sql, dialect), `${dialect}: ${sql}`).toBeGreaterThanOrEqual(parsed);
      });
    }
  }

  for (const [dialects, sql] of BENIGN) {
    for (const dialect of dialects) {
      it(`c7_benign_${dialect}_${sql.slice(7, 30).replace(/\W+/g, '_')}`, () => {
        expect(splitQuoted(sql, dialect), `${dialect}: ${sql}`).not.toBeNull();
        const parsed = parsedStatementCount(sql, dialect);
        if (parsed !== null) expect(maskedCount(sql, dialect), `${dialect}: ${sql}`).toBeGreaterThanOrEqual(parsed);
      });
    }
  }

  it('c7_quote_characters_are_per_dialect_never_a_union', () => {
    const quotedTokens = (sql: string, dialect: string) => (splitQuoted(sql, dialect) ?? []).filter((segment) => segment.quoted).map((segment) => segment.text);
    // Backticks quote in Databricks only; brackets in SQL Server only; " and ' in all four.
    expect(quotedTokens('SELECT `a` FROM t', 'databricks')).toEqual(['`a`']);
    for (const dialect of ['postgres', 'snowflake', 'sql_server']) expect(quotedTokens('SELECT `a` FROM t', dialect), dialect).toEqual([]);
    expect(quotedTokens('SELECT [a] FROM t', 'sql_server')).toEqual(['[a]']);
    for (const dialect of ['postgres', 'snowflake', 'databricks']) expect(quotedTokens('SELECT [a] FROM t', dialect), dialect).toEqual([]);
    for (const dialect of DIALECTS) expect(quotedTokens(`SELECT "a", 'b' FROM t`, dialect), dialect).toEqual(['"a"', "'b'"]);
    // A dialect without its own quote table is never split: its text is checked strictly.
    for (const dialect of ['mysql', 'starrocks', 'hive2', '', 'unknown']) expect(splitQuoted('SELECT "a;b" FROM t', dialect), dialect).toBeNull();
  });
});

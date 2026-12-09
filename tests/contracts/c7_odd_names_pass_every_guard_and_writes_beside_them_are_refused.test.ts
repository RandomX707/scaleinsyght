/**
 * Contract 7 / non-negotiable 3; decision 100 (10 Dec 2026, K45). A table or column may be named with characters that mean
 * something to SQL outside quotes: ?, $1, @x, ::, --, /*, ;, quote characters, spaces, non-Latin letters. Inside a quoted
 * identifier or a string literal they are only text, so every connector's guard must let a profile of such objects
 * through, while a write written beside them is still refused before any source call.
 *
 * Found on 10 Dec 2026: a Snowflake column named "intraop?" made the guard count a bind marker that was not there
 * ("Bind markers and values do not match"), and the refusal stopped the whole profile at that table.
 *
 * PostgreSQL and Excel profile real objects (PostgreSQL 16 and DuckDB). Snowflake and Databricks run the connectors' own
 * profile code over their fake SDKs (no account, no credits). No SQL Server is available locally or in CI, so its guard
 * is checked on statements in the exact form its connector builds (bracket quoting, @ binds, COUNT_BIG, TOP).
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import { config } from 'dotenv';
import pg from 'pg';
import mssql from 'mssql';
import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertReadOnlyStatement, createDatabricksConnector, createExcelConnector, createPostgresConnector, createSnowflakeConnector, createSqlServerConnector } from '@scaleinsyght/connectors';
import { guardSql } from '@scaleinsyght/sql-guard';
import { fakeSnowflake } from '../support/fake-snowflake.js';
import { fakeDatabricks } from '../support/fake-databricks.js';

/** Names that mean something to SQL outside quotes. Each connector adds its own quote character (doubled when quoted). */
const ODD = ['intraop?', 'col $1', 'at@x', 'cast::int', 'dash--dash', 'slash/*star', 'semi;colon', "it's", 'two words', 'größe_名前', 'all?$1@x::--/*;'];
const ODD_TABLE = 'odd ? $1 @x :: -- /* ; table';

config({ path: '.env' });
const url = (key: 'DATABASE_URL_MIGRATE') => {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`);
  const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString();
};

describe('decision 100: odd names pass every guard; writes beside them are refused', () => {
  describe('PostgreSQL (real tables)', () => {
    const schema = `odd_${randomUUID().slice(0, 8)}`;
    const names = [...ODD, 'say "hi"'];
    const q = (name: string) => `"${name.replaceAll('"', '""')}"`;
    const migrate = new pg.Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
    beforeAll(async () => {
      await migrate.query(`CREATE SCHEMA ${q(schema)}`);
      await migrate.query(`CREATE TABLE ${q(schema)}.${q(ODD_TABLE)} (${names.map((name, index) => `${q(name)} ${index % 2 ? 'integer' : 'text'}`).join(', ')})`);
      await migrate.query(`INSERT INTO ${q(schema)}.${q(ODD_TABLE)} VALUES (${names.map((_, index) => (index % 2 ? '1' : "'a'")).join(', ')}), (${names.map((_, index) => (index % 2 ? '2' : "'b'")).join(', ')})`);
    }, 60_000);
    afterAll(async () => { await migrate.query(`DROP SCHEMA ${q(schema)} CASCADE`); await migrate.end(); });

    it('c7_postgres_profiles_a_table_whose_name_and_columns_hold_sql_characters', async () => {
      const connector = createPostgresConnector({ connectionString: url('DATABASE_URL_MIGRATE'), statementTimeoutMs: 10_000 });
      try {
        const discovery = await connector.discover({ mode: 'profile' });
        const mine = discovery.objects.filter((object) => object.qualifiedName.startsWith(`${schema}.`));
        expect(mine.map((object) => object.qualifiedName)).toEqual([`${schema}.${ODD_TABLE}`]);
        const profile = await connector.profile(mine[0]!.assetKey);
        expect(profile.columns.map((column) => column.name).sort()).toEqual([...names].sort());
        expect(profile.rowCount).toBe(2);
      } finally { await connector.close?.(); }
    }, 120_000);

    it('c7_postgres_a_write_beside_odd_names_is_refused_with_zero_source_calls', async () => {
      const calls = [vi.spyOn(pg.Pool.prototype, 'query'), vi.spyOn(pg.Pool.prototype, 'connect'), vi.spyOn(pg.Client.prototype, 'query'), vi.spyOn(pg.Client.prototype, 'connect')];
      const connector = createPostgresConnector({ connectionString: 'postgres://reader:unused@127.0.0.1:1/si_test' });
      const query = (connector as unknown as { query: (text: string) => Promise<unknown> }).query.bind(connector);
      try {
        for (const statement of writesBeside('"public"."semi;colon"', '"intraop?"', '"dash--dash"')) await expect(query(statement), statement).rejects.toThrow('postgres_query_denied');
        for (const spy of calls) expect(spy).not.toHaveBeenCalled();
      } finally { for (const spy of calls) spy.mockRestore(); await connector.close?.(); }
    });
  });

  describe('Excel (real workbook in DuckDB)', () => {
    it('c7_excel_profiles_a_sheet_whose_name_and_headers_hold_sql_characters', async () => {
      const headers = [...ODD, 'say "hi"'];
      const book = new ExcelJS.Workbook(); const sheet = book.addWorksheet('odd $1 @x ; -- "q" é sheet');
      sheet.addRow(headers); sheet.addRow(headers.map((_, index) => (index % 2 ? index : `v${index}`))); sheet.addRow(headers.map((_, index) => (index % 2 ? index + 1 : `w${index}`)));
      const connector = createExcelConnector({ id: 'odd-workbook', name: 'Odd workbook', workbook: Buffer.from(await book.xlsx.writeBuffer()) });
      try {
        const discovery = await connector.discover({ mode: 'profile' });
        expect(discovery.objects).toHaveLength(1);
        const profile = await connector.profile(discovery.objects[0]!.assetKey);
        // The Excel connector gives headers safe column names by design (its header rule); every header is profiled.
        expect(profile.columns).toHaveLength(headers.length);
        expect(profile.rowCount).toBe(2);
      } finally { await connector.close?.(); }
    }, 60_000);

    it('c7_excel_a_write_beside_odd_names_is_refused_with_zero_source_calls', async () => {
      const book = new ExcelJS.Workbook(); book.addWorksheet('Sheet1').addRow(['a']);
      const connector = createExcelConnector({ id: 'workbook', name: 'Workbook', workbook: Buffer.from(await book.xlsx.writeBuffer()) });
      const calls = [vi.spyOn(DuckDBInstance, 'create'), vi.spyOn(DuckDBConnection.prototype, 'runAndReadAll'), vi.spyOn(DuckDBConnection.prototype, 'run')];
      const readQuery = (connector as unknown as { readQuery: (text: string) => Promise<unknown> }).readQuery.bind(connector);
      try {
        for (const statement of writesBeside('"semi;colon"', '"intraop?"', '"dash--dash"')) await expect(readQuery(statement), statement).rejects.toThrow('excel_query_denied');
        for (const spy of calls) expect(spy).not.toHaveBeenCalled();
      } finally { for (const spy of calls) spy.mockRestore(); }
    });
  });

  describe('Snowflake (its own profile code over the fake SDK)', () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const names = [...ODD, 'say "hi"'];
    const handler = (sql: string) => {
      if (/^SHOW WAREHOUSES/.test(sql)) return [{ name: 'ANALYTICS_WH', state: 'STARTED' }];
      if (/FROM INFORMATION_SCHEMA\.TABLES/.test(sql)) return [{ TABLE_SCHEMA: 'SILVER', TABLE_NAME: ODD_TABLE, TABLE_TYPE: 'BASE TABLE', ROW_COUNT: 2, TABLE_OWNER: 'LOADER', CREATED: new Date('2026-12-04T00:00:00Z') }];
      if (/FROM INFORMATION_SCHEMA\.COLUMNS/.test(sql)) return names.map((name, index) => ({ TABLE_SCHEMA: 'SILVER', TABLE_NAME: ODD_TABLE, COLUMN_NAME: name, DATA_TYPE: index % 2 ? 'NUMBER' : 'TEXT', IS_NULLABLE: 'YES', COMMENT: null }));
      if (/^SELECT COUNT\(\*\) AS ROW_COUNT/.test(sql)) return [{ ROW_COUNT: 2 }];
      if (/AS "t0"/.test(sql)) return [Object.fromEntries(names.map((_, index) => [`t${index}`, 'a'])), Object.fromEntries(names.map((_, index) => [`t${index}`, 'b']))];
      if (/^SELECT COUNT\(\*\) AS "total"/.test(sql)) return [{ total: 2, ...Object.fromEntries(names.flatMap((_, index) => [[`n${index}`, 2], [`d${index}`, 2]])) }];
      return [];
    };
    const connectorWith = (sdk: ReturnType<typeof fakeSnowflake>) => createSnowflakeConnector({ account: 'riverside-analytics', warehouse: 'ANALYTICS_WH', database: 'HARBOR', role: 'READER', username: 'svc_reader', authMethod: 'key_pair', privateKey, connectTimeoutMs: 2_000, statementTimeoutMs: 2_000, sdk });

    it('c7_snowflake_profiles_a_table_whose_name_and_columns_hold_sql_characters', async () => {
      const sdk = fakeSnowflake(handler); const connector = connectorWith(sdk);
      try {
        const discovery = await connector.discover({ mode: 'profile' });
        expect(discovery.objects.map((object) => object.qualifiedName)).toEqual([`SILVER.${ODD_TABLE}`]);
        const profile = await connector.profile(discovery.objects[0]!.assetKey);
        expect(profile.columns.map((column) => column.name).sort()).toEqual([...names].sort());
        // The statements that reached the source name the odd columns, quoted.
        expect(sdk.record.statements.some(({ sqlText }) => sqlText.includes('"intraop?"') && sqlText.includes('"say ""hi"""'))).toBe(true);
      } finally { await connector.close?.(); }
    });

    it('c7_snowflake_a_write_beside_odd_names_is_refused_with_zero_source_calls', async () => {
      const sdk = fakeSnowflake(handler); const connector = connectorWith(sdk);
      const run = (connector as unknown as { run: (statement: { sql: string; allow: string[]; binds?: unknown[]; data?: boolean }) => Promise<unknown> }).run.bind(connector);
      for (const sql of [...writesBeside('"SILVER"."semi;colon"', '"intraop?"', '"dash--dash"'), 'SELECT "intraop?" FROM "SILVER"."T" WHERE "a" = ?']) {
        await expect(run({ sql, allow: [], data: true }), sql).rejects.toThrow(/Bind markers|not permitted|not approved|injection|Multiple|not allowed|parse|Only SELECT|blocked|denied/i);
      }
      expect(sdk.record.statements).toEqual([]);
    });
  });

  describe('Databricks (its own profile code over the fake SDK)', () => {
    const names = [...ODD, 'back`tick', 'say "hi"'];
    const handler = (sql: string) => {
      if (/current_user\(\) AS user_name/.test(sql)) return [{ user_name: 'svc-reader@example.org', catalog_name: 'harbor' }];
      if (/^SELECT COUNT\(\*\) AS n FROM information_schema\./.test(sql)) return [{ n: 0 }];
      if (/FROM information_schema\.tables/.test(sql)) return [{ table_schema: 'silver', table_name: ODD_TABLE, table_type: 'MANAGED', table_owner: 'loader', created: new Date('2026-12-04T00:00:00Z'), last_altered: new Date('2026-12-04T00:00:00Z') }];
      if (/FROM information_schema\.columns/.test(sql)) return names.map((name, index) => ({ table_schema: 'silver', table_name: ODD_TABLE, column_name: name, data_type: index % 2 ? 'BIGINT' : 'STRING', is_nullable: 'YES', comment: null }));
      if (/^DESCRIBE TABLE EXTENDED/.test(sql)) return [];
      if (/^SELECT COUNT\(\*\) AS row_count/.test(sql)) return [{ row_count: 2 }];
      if (/AS `t0`/.test(sql)) return [Object.fromEntries(names.map((_, index) => [`t${index}`, 'a'])), Object.fromEntries(names.map((_, index) => [`t${index}`, 'b']))];
      if (/^SELECT COUNT\(\*\) AS `total`/.test(sql)) return [{ total: 2, ...Object.fromEntries(names.flatMap((_, index) => [[`n${index}`, 2], [`d${index}`, 2]])) }];
      return [];
    };
    const connectorWith = (sdk: ReturnType<typeof fakeDatabricks>) => createDatabricksConnector({ host: 'adb-1234567890123456.7.azuredatabricks.net', httpPath: '/sql/1.0/warehouses/wh1', catalog: 'harbor', authMethod: 'pat', token: 'dapi-not-a-real-token-0000', connectTimeoutMs: 2_000, statementTimeoutMs: 2_000, sdk, retryMs: 5 });

    it('c7_databricks_profiles_a_table_whose_name_and_columns_hold_sql_characters', async () => {
      const sdk = fakeDatabricks(handler); const connector = connectorWith(sdk);
      try {
        const discovery = await connector.discover({ mode: 'profile' });
        expect(discovery.objects.map((object) => object.qualifiedName)).toEqual([`silver.${ODD_TABLE}`]);
        const profile = await connector.profile(discovery.objects[0]!.assetKey);
        expect(profile.columns.map((column) => column.name).sort()).toEqual([...names].sort());
        expect(sdk.record.statements.some(({ sql }) => sql.includes('`intraop?`') && sql.includes('`back``tick`'))).toBe(true);
      } finally { await connector.close?.(); }
    });

    it('c7_databricks_a_write_beside_odd_names_is_refused_with_zero_source_calls', async () => {
      const sdk = fakeDatabricks(handler); const connector = connectorWith(sdk);
      const run = (connector as unknown as { run: (statement: { sql: string; allow: string[]; binds?: unknown[]; data?: boolean }) => Promise<unknown> }).run.bind(connector);
      for (const sql of [...writesBeside('`silver`.`semi;colon`', '`intraop?`', '`dash--dash`'), 'SELECT `intraop?` FROM `silver`.`t` WHERE `a` = ?']) {
        await expect(run({ sql, allow: [], data: true }), sql).rejects.toThrow(/Bind markers|not permitted|not approved|injection|Multiple|not allowed|parse|Only SELECT|blocked|denied/i);
      }
      expect(sdk.record.statements).toEqual([]);
    });
  });

  describe('SQL Server (statements in the form its connector builds)', () => {
    const names = [...ODD, 'close]bracket', 'say "hi"'];
    const b = (name: string) => `[${name.replaceAll(']', ']]')}]`;
    const table = `${b('dbo')}.${b(ODD_TABLE)}`;

    it('c7_sqlserver_profile_reads_of_odd_names_pass_the_guard', () => {
      const statements = [
        `SELECT COUNT_BIG(*) AS row_count FROM ${table}`,
        `SELECT TOP (200) ${names.map((name, index) => `CAST(${b(name)} AS nvarchar(400)) AS t${index}`).join(',')} FROM ${table}`,
        `SELECT COUNT_BIG(*) AS total,${names.map((name, index) => `COUNT_BIG(${b(name)}) AS n${index},COUNT_BIG(DISTINCT ${b(name)}) AS d${index}`).join(',')} FROM ${table}`,
        `SELECT TOP (1) COUNT_BIG(*) AS value FROM ${table} WHERE ${b('at@x')} >= @p1`,
      ];
      for (const sql of statements) expect(() => assertReadOnlyStatement(sql, 'sql_server'), sql).not.toThrow();
    });

    it('c7_sqlserver_a_write_beside_odd_names_is_refused_with_zero_source_calls', async () => {
      const calls = [vi.spyOn(mssql.ConnectionPool.prototype, 'connect'), vi.spyOn(mssql.Request.prototype, 'query'), vi.spyOn(mssql.Request.prototype, 'batch')];
      const connector = createSqlServerConnector({ server: '127.0.0.1', port: 1, database: 'si_test', username: 'reader', password: 'unused', encrypt: true });
      const request = () => (connector as unknown as { request: () => Promise<{ query: (text: string) => Promise<unknown> }> }).request();
      try {
        for (const statement of writesBeside(`${b('dbo')}.${b('semi;colon')}`, b('intraop?'), b('dash--dash'))) await expect((await request()).query(statement), statement).rejects.toThrow('sqlserver_query_denied');
        for (const spy of calls) expect(spy).not.toHaveBeenCalled();
      } finally { for (const spy of calls) spy.mockRestore(); }
    });
  });

  it('c7_the_shared_guard_reads_odd_names_as_names_and_quotes_that_could_hide_a_write_as_text', () => {
    for (const dialect of ['postgres', 'snowflake'] as const) {
      expect(guardSql('SELECT "semi;colon", "dash--dash", "slash/*star" FROM "s"."t"', [], dialect).safe, dialect).toBe(true);
      // A doubled quote stays inside the name: this is one identifier, not a way out of it.
      expect(guardSql('SELECT "a"";DELETE FROM t;--" FROM "s"."t"', [], dialect).safe, dialect).toBe(true);
      // Backslashes, comments and dollar quoting are not modelled: such text is checked as before, without unmasking.
      for (const sql of ["SELECT 'x\\'; DELETE FROM t; --' FROM t", 'SELECT 1 -- "\n; DELETE FROM t; --"', 'SELECT 1 /* \' */ ; DELETE FROM t; /* \' */', 'SELECT $$;$$ FROM t; DELETE FROM t']) {
        expect(guardSql(sql, [], dialect).safe, `${dialect}: ${sql}`).toBe(false);
      }
    }
  });
});

/** Writes that name odd tables and columns: each must still be refused. */
function writesBeside(table: string, column: string, other: string): string[] {
  return [
    `DELETE FROM ${table} WHERE ${column} = 1`,
    `UPDATE ${table} SET ${column} = 1`,
    `INSERT INTO ${table} (${column}) VALUES (1)`,
    `DROP TABLE ${table}`,
    `SELECT ${column} FROM ${table}; DROP TABLE ${table}`,
    `SELECT ${column}, ${other} FROM ${table}; DELETE FROM ${table}`,
    `SELECT ${column} FROM ${table} -- ${other}`,
    `SELECT ${column} FROM ${table} /* ; */ ; DELETE FROM ${table}`,
  ];
}

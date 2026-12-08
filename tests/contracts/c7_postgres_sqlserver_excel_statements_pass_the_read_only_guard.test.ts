/**
 * Contract 7 / non-negotiable 3; decision 91 (assumed 9 Dec 2026, pending Yashaswi). Every statement the PostgreSQL,
 * SQL Server and Excel connectors send passes the read-only guard first: INSYGHT's guardSql on a parse-only copy, the
 * connectors' own transaction control matched exactly, or a pinned shape of a catalog read the parser cannot read. A write
 * is refused before any source call: no query, and for SQL Server and Excel not even a connection or an in-memory copy.
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import mssql from 'mssql';
import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertReadOnlyStatement, createExcelConnector, createPostgresConnector, createSqlServerConnector, PINNED_SHAPES, SESSION_STATEMENTS, statementShape } from '@scaleinsyght/connectors';

const WRITES = (table: string) => [
  `DELETE FROM ${table}`,
  `UPDATE ${table} SET a = 1`,
  `INSERT INTO ${table} (a) VALUES (1)`,
  `DROP TABLE ${table}`,
  `TRUNCATE TABLE ${table}`,
  `CREATE TABLE copy_of AS SELECT * FROM ${table}`,
  `SELECT * FROM ${table}; DROP TABLE ${table}`,
  `SELECT * INTO stolen FROM ${table}`,
  `WITH gone AS (DELETE FROM ${table} RETURNING *) SELECT * FROM gone`,
  `GRANT SELECT ON ${table} TO PUBLIC`,
];

afterEach(() => { vi.restoreAllMocks(); });

describe('decision 91: the read-only guard in front of PostgreSQL, SQL Server and Excel', () => {
  it('c7_postgres_a_write_statement_is_refused_with_zero_source_calls', async () => {
    const calls = [vi.spyOn(pg.Pool.prototype, 'query'), vi.spyOn(pg.Pool.prototype, 'connect'), vi.spyOn(pg.Client.prototype, 'query'), vi.spyOn(pg.Client.prototype, 'connect')];
    // Port 1 is never listened on: a call that got through would fail differently, and the spies would count it.
    const connector = createPostgresConnector({ connectionString: 'postgres://reader:unused@127.0.0.1:1/si_test' });
    const query = (connector as unknown as { query: (text: string) => Promise<unknown> }).query.bind(connector);
    for (const statement of [...WRITES('public.encounters'), 'COMMIT; DROP TABLE public.encounters', "SET search_path TO 'evil'"]) {
      await expect(query(statement), statement).rejects.toThrow('postgres_query_denied');
    }
    for (const spy of calls) expect(spy).not.toHaveBeenCalled();
    await connector.close?.();
  });

  it('c7_sqlserver_a_write_statement_is_refused_with_zero_source_calls', async () => {
    const calls = [vi.spyOn(mssql.ConnectionPool.prototype, 'connect'), vi.spyOn(mssql.Request.prototype, 'query'), vi.spyOn(mssql.Request.prototype, 'batch')];
    const connector = createSqlServerConnector({ server: '127.0.0.1', port: 1, database: 'si_test', username: 'reader', password: 'unused', encrypt: true });
    const request = () => (connector as unknown as { request: () => Promise<{ query: (text: string) => Promise<unknown> }> }).request();
    for (const statement of [...WRITES('[dbo].[encounters]'), 'EXEC sp_configure', 'SELECT COUNT_BIG(*) FROM [dbo].[encounters]; DELETE FROM [dbo].[encounters]',
      'MERGE [dbo].[a] USING [dbo].[b] ON 1=1 WHEN MATCHED THEN DELETE;']) {
      await expect((await request()).query(statement), statement).rejects.toThrow('sqlserver_query_denied');
    }
    for (const spy of calls) expect(spy).not.toHaveBeenCalled();
  });

  it('c7_excel_a_write_statement_is_refused_with_zero_source_calls', async () => {
    const calls = [vi.spyOn(DuckDBInstance, 'create'), vi.spyOn(DuckDBConnection.prototype, 'runAndReadAll'), vi.spyOn(DuckDBConnection.prototype, 'run')];
    const connector = createExcelConnector({ id: 'workbook', name: 'Workbook', workbook: readFileSync('testbed/excel/hospital-operations.xlsx') });
    const readQuery = (connector as unknown as { readQuery: (text: string) => Promise<unknown> }).readQuery.bind(connector);
    for (const statement of [...WRITES('"Patients"'), "COPY \"Patients\" TO '/tmp/out.csv'", "ATTACH '/tmp/other.db'", "INSTALL httpfs"]) {
      await expect(readQuery(statement), statement).rejects.toThrow('excel_query_denied');
    }
    for (const spy of calls) expect(spy).not.toHaveBeenCalled();
  });

  it('c7_pinned_shapes_are_single_selects_and_a_pinned_read_with_anything_added_is_refused', () => {
    for (const [connector, shapes] of Object.entries(PINNED_SHAPES)) {
      for (const shape of shapes) {
        const withoutLiterals = shape.replace(/'(?:[^']|'')*'/g, "''");
        expect(shape, `${connector}: ${shape.slice(0, 80)}`).toMatch(/^SELECT\b/);
        expect(withoutLiterals).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|DROP|CREATE|ALTER|GRANT|REVOKE|COPY|CALL|EXEC|EXECUTE|INTO)\b/i);
        expect(withoutLiterals).not.toMatch(/;|--|\/\*/);
      }
    }
    // The pinned list is reviewed: it changes only with a reviewed change to this count.
    expect(Object.fromEntries(Object.entries(PINNED_SHAPES).map(([connector, shapes]) => [connector, shapes.length]))).toEqual({ postgres: 7, sql_server: 1, excel: 0 });
    expect(SESSION_STATEMENTS).toEqual({ postgres: ['BEGIN READ ONLY', 'COMMIT', "SET LOCAL search_path TO ''", 'FETCH FORWARD 1024 FROM join_input'], sql_server: [], excel: [] });
    // A pinned read with a statement added, a comment, or a changed keyword no longer has a pinned shape.
    const roleCheck = "SELECT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication) AS elevated";
    const pinned = PINNED_SHAPES.postgres.find((shape) => shape.startsWith(roleCheck))!;
    expect(pinned).toBeDefined();
    for (const changed of [`${pinned}; DROP TABLE x`, `${pinned} -- note`, pinned.replace('SELECT', 'SELECT pg_terminate_backend(1),')]) {
      expect(() => assertReadOnlyStatement(changed, 'postgres')).toThrow('postgres_query_denied');
    }
    // Identifiers are placeholders only while quoted: a quote that is not closed is never treated as one.
    expect(statementShape('SELECT "a"."b" FROM "s"."t" WHERE x = $1 LIMIT 10')).toBe('SELECT <name>.<name> FROM <name>.<name> WHERE x = <bind> LIMIT <n>');
    expect(statementShape('SELECT "a FROM t')).toBe('SELECT "a FROM t');
  });

  it('c7_reads_the_connectors_send_today_still_pass_unchanged', () => {
    // The guard checks; it never rewrites. These are statements the connectors already send.
    for (const [sql, connector] of [
      ["SELECT count(*)::text AS value FROM \"public\".\"encounters\" WHERE \"department_id\" >= $1", 'postgres'],
      ['SELECT TOP (1) COUNT_BIG(*) AS value,COUNT_BIG(*) AS cell_size FROM [dbo].[encounters] WHERE [department_id] >= @p1', 'sql_server'],
      ['BEGIN READ ONLY', 'postgres'],
      ['SELECT count(*) AS value FROM "Patients" LIMIT 1', 'excel'],
    ] as const) expect(() => assertReadOnlyStatement(sql, connector), sql).not.toThrow();
  });
});

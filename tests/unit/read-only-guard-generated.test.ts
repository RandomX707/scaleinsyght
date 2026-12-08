import { describe, expect, it } from 'vitest';
import { assertReadOnlyStatement, type GuardedConnector } from '@scaleinsyght/connectors';

// Decision 91: statements the connectors generate per table (column statistics, samples, distinct values, index lists,
// cross-source join input) passed the contract suite but not the testbed, because the pinned parser cannot read TOP (n),
// TABLESAMPLE SYSTEM (n PERCENT), (max) lengths, varbinary, WITHIN GROUP (ORDER BY ...) or COLLATE "C". One recorded
// statement of each generator, from the testbed run of 9 Dec 2026 (synthetic testbed names only).
const GENERATED: Array<[GuardedConnector, string]> = [
  ["postgres", "WITH projected AS ( SELECT CAST(\"encounter_id\" AS text) COLLATE \"C\" AS join_key, CAST(NULL AS text) COLLATE \"C\" AS dimension, 0 AS minor_amount FROM \"public\".\"encounters\" LIMIT 300001 ), grouped AS ( SELECT join_key, dimension, COUNT(*) AS n, COALESCE(SUM(minor_amount),0) AS amount FROM projected GROUP BY join_key,dimension ) SELECT CAST(join_key AS text) AS join_key, CAST(dimension AS text) AS dimension, CAST(n AS text) AS n, CAST(amount AS text) AS amount, CAST(SUM(n) OVER () AS text) AS input_count FROM grouped"],
  ["sql_server", "WITH projected AS ( SELECT TOP (300001) CAST(CAST([encounter_id] AS nvarchar(max)) AS varbinary(max)) AS join_key, CAST(CAST(NULL AS nvarchar(max)) AS varbinary(max)) AS dimension, 0 AS minor_amount FROM [dbo].[orders] ), grouped AS ( SELECT join_key, dimension, COUNT_BIG(*) AS n, COALESCE(SUM(minor_amount),0) AS amount FROM projected GROUP BY join_key,dimension ) SELECT CAST(join_key AS nvarchar(max)) AS join_key, CAST(dimension AS nvarchar(max)) AS dimension, CAST(n AS nvarchar(max)) AS n, CAST(amount AS nvarchar(max)) AS amount, CAST(SUM(n) OVER () AS nvarchar(max)) AS input_count FROM grouped"],
  ["postgres", "WITH projected AS ( SELECT CAST(\"encounter_id\" AS text) COLLATE \"C\" AS join_key, CAST(\"department_id\" AS text) COLLATE \"C\" AS dimension, 0 AS minor_amount FROM \"public\".\"encounters\" LIMIT 300001 ), grouped AS ( SELECT join_key, dimension, COUNT(*) AS n, COALESCE(SUM(minor_amount),0) AS amount FROM projected GROUP BY join_key,dimension ) SELECT CAST(join_key AS text) AS join_key, CAST(dimension AS text) AS dimension, CAST(n AS text) AS n, CAST(amount AS text) AS amount, CAST(SUM(n) OVER () AS text) AS input_count FROM grouped"],
  ["sql_server", "SELECT TOP (200001) s.name+'.'+t.name AS table_name,i.name AS index_name,i.is_primary_key,i.is_unique, STRING_AGG(c.name, NCHAR(31)) WITHIN GROUP (ORDER BY ic.key_ordinal) AS columns FROM sys.indexes i JOIN sys.tables t ON t.object_id=i.object_id JOIN sys.schemas s ON s.schema_id=t.schema_id JOIN sys.index_columns ic ON ic.object_id=i.object_id AND ic.index_id=i.index_id AND ic.is_included_column=0 JOIN sys.columns c ON c.object_id=ic.object_id AND c.column_id=ic.column_id WHERE i.type>0 AND i.is_hypothetical=0 AND t.is_ms_shipped=0 GROUP BY s.name,t.name,i.name,i.is_primary_key,i.is_unique ORDER BY 1,2"],
  ["sql_server", "SELECT DISTINCT TOP (1000001) CAST([department_id] AS nvarchar(400)) AS v FROM [dbo].[departments] WHERE [department_id] IS NOT NULL"],
  ["sql_server", "SELECT COUNT_BIG(*) AS total,COUNT_BIG([department_id]) AS n0,CAST(NULL AS float) AS l0,COUNT_BIG([provider_id]) AS n1,CAST(NULL AS float) AS l1,COUNT_BIG([admitted_at]) AS n2,CAST(NULL AS float) AS l2,COUNT_BIG([discharged_at]) AS n3,CAST(NULL AS float) AS l3 FROM (SELECT TOP (20) [department_id],[provider_id],[admitted_at],[discharged_at] FROM [dbo].[encounters] TABLESAMPLE SYSTEM (3.1 PERCENT)) AS sampled"],
  ["sql_server", "SELECT TOP (20) CAST([order_type] AS nvarchar(400)) AS t0,CAST([order_status] AS nvarchar(400)) AS t1 FROM [dbo].[orders] TABLESAMPLE SYSTEM (2.67 PERCENT)"],
  ["sql_server", "SELECT TOP (20) CAST([name] AS nvarchar(400)) AS s0,CAST([mrn] AS nvarchar(400)) AS s1,CAST([phone] AS nvarchar(400)) AS s2 FROM [dbo].[patients] TABLESAMPLE SYSTEM (8 PERCENT) WHERE [name] IS NOT NULL OR [mrn] IS NOT NULL OR [phone] IS NOT NULL"],
  ["sql_server", "SELECT DISTINCT TOP (101) [department_name] AS value FROM [dbo].[departments] WHERE [department_name] IS NOT NULL ORDER BY value"],
];

describe('decision 91 generated statements', () => {
  it.each(GENERATED)('read_only_guard_passes_a_generated_%s_statement: %s', (connector, sql) => {
    expect(() => assertReadOnlyStatement(sql, connector)).not.toThrow();
  });

  // Each clause is removed from the parse-only copy only in its exact, content-free form, so a write beside it is still read.
  it.each([
    ['sql_server', 'SELECT TOP (10) [a] FROM [dbo].[t]; DELETE FROM [dbo].[t]'],
    ['sql_server', 'SELECT [a] FROM [dbo].[t] TABLESAMPLE SYSTEM (5 PERCENT); DROP TABLE [dbo].[t]'],
    ['sql_server', 'SELECT STRING_AGG([a], \',\') WITHIN GROUP (ORDER BY [a]) FROM [dbo].[t]; UPDATE [dbo].[t] SET [a]=1'],
    ['sql_server', 'SELECT STRING_AGG(a, \',\') WITHIN GROUP (ORDER BY (SELECT 1)) FROM t; DELETE FROM t'],
    ['sql_server', 'SELECT CAST(a AS varbinary(max)) FROM t; INSERT INTO t VALUES (1)'],
    ['postgres', 'SELECT CAST("a" AS text) COLLATE "C" FROM "public"."t"; DELETE FROM "public"."t"'],
  ] as Array<[GuardedConnector, string]>)('read_only_guard_still_refuses_a_write_beside_a_removed_clause_%s: %s', (connector, sql) => {
    expect(() => assertReadOnlyStatement(sql, connector)).toThrow(/_query_denied$/);
  });
});

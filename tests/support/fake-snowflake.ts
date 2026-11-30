import type { SnowflakeSdk } from '@scaleinsyght/connectors';

/**
 * A fake snowflake-sdk (decision 73), after INSYGHT's fakeSdk in backend/tests/snowflakeConnector.test.js (56669ee):
 * records the connection options and every statement, answers from `handler`, and can fail to connect or hang.
 * No network, no account, no credits.
 */
export type Recorded = { options: Record<string, unknown> | null; statements: Array<{ sqlText: string; binds?: unknown[] }>; destroyed: number; cancelled: number; connections: number };
export type Answer = Array<Record<string, unknown>> | { error: unknown } | 'hang';

export function fakeSnowflake(handler: (sql: string, binds?: unknown[]) => Answer, behavior: { connectError?: unknown; connectHang?: boolean } = {}): SnowflakeSdk & { record: Recorded } {
  const record: Recorded = { options: null, statements: [], destroyed: 0, cancelled: 0, connections: 0 };
  return {
    record,
    createConnection(options) {
      record.options = options; record.connections += 1;
      return {
        connect(callback) { if (behavior.connectHang) return; setImmediate(() => (behavior.connectError ? callback(behavior.connectError) : callback(null, this))); },
        destroy(callback) { record.destroyed += 1; callback(); },
        execute({ sqlText, binds, complete }) {
          record.statements.push({ sqlText, ...(binds ? { binds } : {}) });
          const statement = { cancel(callback?: (error?: unknown) => void) { record.cancelled += 1; callback?.(); } };
          const answer = /^ALTER SESSION/.test(sqlText) ? [] : handler(sqlText, binds);
          if (answer === 'hang') return statement;
          setImmediate(() => (Array.isArray(answer) ? complete(null, statement, answer) : complete(answer.error, statement)));
          return statement;
        },
      };
    },
  };
}

/** A small Snowflake catalog: a table of orders, a customer table with personal data, a view and two routines. */
export const CATALOG = {
  tables: [
    { TABLE_SCHEMA: 'SALES', TABLE_NAME: 'CUSTOMERS', TABLE_TYPE: 'BASE TABLE', ROW_COUNT: 3, TABLE_OWNER: 'LOADER', CREATED: new Date('2026-01-01T00:00:00Z') },
    { TABLE_SCHEMA: 'SALES', TABLE_NAME: 'ORDERS', TABLE_TYPE: 'BASE TABLE', ROW_COUNT: 4, TABLE_OWNER: 'LOADER', CREATED: new Date('2026-01-02T00:00:00Z') },
    { TABLE_SCHEMA: 'SALES', TABLE_NAME: 'ORDERS_BY_REGION', TABLE_TYPE: 'VIEW', ROW_COUNT: null, TABLE_OWNER: 'ANALYST', CREATED: new Date('2026-01-03T00:00:00Z') },
  ],
  columns: [
    { TABLE_SCHEMA: 'SALES', TABLE_NAME: 'CUSTOMERS', COLUMN_NAME: 'CUSTOMER_ID', DATA_TYPE: 'NUMBER', IS_NULLABLE: 'NO', COMMENT: null },
    { TABLE_SCHEMA: 'SALES', TABLE_NAME: 'CUSTOMERS', COLUMN_NAME: 'EMAIL', DATA_TYPE: 'TEXT', IS_NULLABLE: 'YES', COMMENT: null },
    { TABLE_SCHEMA: 'SALES', TABLE_NAME: 'CUSTOMERS', COLUMN_NAME: 'REGION', DATA_TYPE: 'TEXT', IS_NULLABLE: 'YES', COMMENT: 'Sales region' },
    { TABLE_SCHEMA: 'SALES', TABLE_NAME: 'ORDERS', COLUMN_NAME: 'ORDER_ID', DATA_TYPE: 'NUMBER', IS_NULLABLE: 'NO', COMMENT: null },
    { TABLE_SCHEMA: 'SALES', TABLE_NAME: 'ORDERS', COLUMN_NAME: 'CUSTOMER_ID', DATA_TYPE: 'NUMBER', IS_NULLABLE: 'NO', COMMENT: null },
    { TABLE_SCHEMA: 'SALES', TABLE_NAME: 'ORDERS', COLUMN_NAME: 'AMOUNT', DATA_TYPE: 'NUMBER', IS_NULLABLE: 'YES', COMMENT: null },
    { TABLE_SCHEMA: 'SALES', TABLE_NAME: 'ORDERS_BY_REGION', COLUMN_NAME: 'REGION', DATA_TYPE: 'TEXT', IS_NULLABLE: 'YES', COMMENT: null },
    { TABLE_SCHEMA: 'SALES', TABLE_NAME: 'ORDERS_BY_REGION', COLUMN_NAME: 'ORDERS', DATA_TYPE: 'NUMBER', IS_NULLABLE: 'YES', COMMENT: null },
  ],
};
export const EMAILS = ['ana@example.org', 'ben@example.org', 'cy@example.org'];

/** Answers the connector's statements over CATALOG; `overrides` replaces the answer for statements matching a pattern. */
export function catalogHandler(overrides: Array<[RegExp, Answer]> = []) {
  return (sql: string): Answer => {
    for (const [pattern, answer] of overrides) if (pattern.test(sql)) return answer;
    if (/^SHOW WAREHOUSES/.test(sql)) return [{ name: 'ANALYTICS_WH', state: 'STARTED' }];
    if (/^SHOW IMPORTED KEYS/.test(sql)) return [{ fk_schema_name: 'SALES', fk_table_name: 'ORDERS', fk_column_name: 'CUSTOMER_ID', pk_schema_name: 'SALES', pk_table_name: 'CUSTOMERS', pk_column_name: 'CUSTOMER_ID' }];
    if (/FROM INFORMATION_SCHEMA\.ENABLED_ROLES$/.test(sql)) return [{ ROLE_NAME: 'READER' }, { ROLE_NAME: 'PUBLIC' }];
    if (/CURRENT_WAREHOUSE\(\)/.test(sql)) return [{ WAREHOUSE_NAME: 'ANALYTICS_WH', DATABASE_NAME: 'HARBOR' }];
    if (/CURRENT_ROLE\(\)/.test(sql)) return [{ ROLE_NAME: 'READER' }];
    if (/INFORMATION_SCHEMA\.(OBJECT|TABLE)_PRIVILEGES/.test(sql)) return [{ N: 0 }];
    if (/FROM INFORMATION_SCHEMA\.TABLES LIMIT 1$/.test(sql)) return [{ TABLE_NAME: 'ORDERS' }];
    if (/FROM INFORMATION_SCHEMA\.TABLES/.test(sql)) return CATALOG.tables;
    if (/FROM INFORMATION_SCHEMA\.COLUMNS/.test(sql)) return CATALOG.columns;
    if (/FROM INFORMATION_SCHEMA\.VIEWS/.test(sql)) return [{ TABLE_SCHEMA: 'SALES', TABLE_NAME: 'ORDERS_BY_REGION', VIEW_DEFINITION: "CREATE VIEW SALES.ORDERS_BY_REGION AS SELECT c.REGION, COUNT(*) AS ORDERS FROM SALES.ORDERS o JOIN SALES.CUSTOMERS c ON c.CUSTOMER_ID = o.CUSTOMER_ID GROUP BY c.REGION" }];
    if (/FROM INFORMATION_SCHEMA\.PROCEDURES/.test(sql)) return [{ ROUTINE_SCHEMA: 'SALES', ROUTINE_NAME: 'LOAD_ORDERS', ARGUMENT_SIGNATURE: '(SINCE DATE, LIMIT_ROWS NUMBER)', DATA_TYPE: 'VARCHAR', ROUTINE_DEFINITION: 'BEGIN INSERT INTO SALES.ORDERS SELECT 1; END', ROUTINE_OWNER: 'LOADER', CREATED: new Date('2026-01-04T00:00:00Z') }];
    if (/FROM INFORMATION_SCHEMA\.FUNCTIONS/.test(sql)) return [{ ROUTINE_SCHEMA: 'SALES', ROUTINE_NAME: 'TOP_CUSTOMERS', ARGUMENT_SIGNATURE: '(N NUMBER)', DATA_TYPE: 'TABLE (CUSTOMER_ID NUMBER, TOTAL NUMBER(38,2))', ROUTINE_DEFINITION: 'SELECT 1', IS_SECURE: 'YES', ROUTINE_OWNER: 'ANALYST', CREATED: new Date('2026-01-05T00:00:00Z') }];
    if (/^SELECT COUNT\(\*\) AS ROW_COUNT FROM "SALES"\."CUSTOMERS"/.test(sql)) return [{ ROW_COUNT: 3 }];
    if (/^SELECT COUNT\(\*\) AS ROW_COUNT FROM "SALES"\."ORDERS"$/.test(sql)) return [{ ROW_COUNT: 4 }];
    if (/^SELECT COUNT\(\*\) AS ROW_COUNT FROM "SALES"\."ORDERS_BY_REGION"/.test(sql)) return [{ ROW_COUNT: 2 }];
    if (/AS "t0".*FROM "SALES"\."CUSTOMERS"/.test(sql)) return EMAILS.map((email, index) => ({ t0: email, t1: ['North', 'South', 'North'][index] }));
    if (/AS "t0".*FROM "SALES"\."ORDERS_BY_REGION"/.test(sql)) return [{ t0: 'North' }, { t0: 'South' }];
    if (/AS "s0"/.test(sql)) return [];
    if (/^SELECT COUNT\(\*\) AS "total"/.test(sql)) return [{ total: 4, n0: 4, d0: 4, l0: null, n1: 4, d1: 3, l1: null, n2: 3, d2: 3, l2: null }];
    if (/^SELECT DISTINCT CAST/.test(sql)) return [{ v: '16' }, { v: '32' }];
    if (/^WITH projected AS/.test(sql)) return [{ join_key: Buffer.from('C-1').toString('hex').toUpperCase(), dimension: Buffer.from('Nord').toString('hex').toUpperCase(), n: '2', amount: '0', input_count: '2' }];
    return [];
  };
}

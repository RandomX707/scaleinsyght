import type { DatabricksFetch, DatabricksSdk } from '@scaleinsyght/connectors';

/**
 * A fake @databricks/sql (decision 73), after INSYGHT's fakeSdk in backend/tests/databricksConnector.test.js (e9279e0):
 * records the client options, the connect options, every statement with its options, and closes and cancels; answers
 * from `handler`; can fail to connect, report a warehouse that is starting, or hang. No network, no workspace, no compute.
 */
export type Recorded = {
  clientOptions: Array<Record<string, unknown>>; connectOptions: Array<Record<string, unknown>>; sessionOptions: Array<Record<string, unknown> | undefined>;
  statements: Array<{ sql: string; options: Record<string, unknown> }>; clients: number; closedClients: number; closedSessions: number; cancelled: number;
};
export type Answer = Array<Record<string, unknown>> | { error: unknown } | 'hang';

export function fakeDatabricks(handler: (sql: string, options: Record<string, unknown>) => Answer, behavior: { connectError?: unknown; connectHang?: boolean; sessionError?: unknown } = {}): DatabricksSdk & { record: Recorded } {
  const record: Recorded = { clientOptions: [], connectOptions: [], sessionOptions: [], statements: [], clients: 0, closedClients: 0, closedSessions: 0, cancelled: 0 };
  class DBSQLClient {
    constructor(options?: Record<string, unknown>) { record.clients += 1; record.clientOptions.push(options ?? {}); }
    async connect(options: Record<string, unknown>) { record.connectOptions.push(options); if (behavior.connectHang) await new Promise(() => undefined); if (behavior.connectError) throw behavior.connectError; return this; }
    async openSession(options?: Record<string, unknown>) {
      record.sessionOptions.push(options);
      if (behavior.sessionError) throw behavior.sessionError;
      return {
        async executeStatement(sql: string, options: Record<string, unknown> = {}) {
          record.statements.push({ sql, options });
          const answer = handler(sql, options);
          return {
            async fetchAll() {
              if (answer === 'hang') return new Promise<Array<Record<string, unknown>>>(() => undefined);
              if (!Array.isArray(answer)) throw answer.error;
              return answer;
            },
            async cancel() { record.cancelled += 1; },
            async close() {},
          };
        },
        async close() { record.closedSessions += 1; },
      };
    }
    async close() { record.closedClients += 1; }
  }
  return { record, DBSQLClient } as unknown as DatabricksSdk & { record: Recorded };
}

/** The read-only REST API for the warehouse state; records every request. */
export function fakeWarehouseApi(state: string) {
  const requests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
  const fetch: DatabricksFetch = async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers });
    if (url.endsWith('/oidc/v1/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'oauth-access' }) };
    return { ok: true, status: 200, json: async () => ({ id: 'wh1', state }) };
  };
  return { fetch, requests };
}

/** A small Unity Catalog: orders, customers with personal data, and a view. Names in lower case, as Unity Catalog keeps them. */
export const CATALOG = {
  tables: [
    { table_schema: 'sales', table_name: 'customers', table_type: 'MANAGED', table_owner: 'loader', created: new Date('2026-01-01T00:00:00Z'), last_altered: new Date('2026-02-01T00:00:00Z') },
    { table_schema: 'sales', table_name: 'orders', table_type: 'MANAGED', table_owner: 'loader', created: new Date('2026-01-02T00:00:00Z'), last_altered: new Date('2026-02-02T00:00:00Z') },
    { table_schema: 'sales', table_name: 'orders_by_region', table_type: 'VIEW', table_owner: 'analyst', created: new Date('2026-01-03T00:00:00Z'), last_altered: null },
  ],
  columns: [
    { table_schema: 'sales', table_name: 'customers', column_name: 'customer_id', data_type: 'BIGINT', is_nullable: 'NO', comment: null },
    { table_schema: 'sales', table_name: 'customers', column_name: 'email', data_type: 'STRING', is_nullable: 'YES', comment: null },
    { table_schema: 'sales', table_name: 'customers', column_name: 'region', data_type: 'STRING', is_nullable: 'YES', comment: 'Sales region' },
    { table_schema: 'sales', table_name: 'orders', column_name: 'order_id', data_type: 'BIGINT', is_nullable: 'NO', comment: null },
    { table_schema: 'sales', table_name: 'orders', column_name: 'customer_id', data_type: 'BIGINT', is_nullable: 'NO', comment: null },
    { table_schema: 'sales', table_name: 'orders', column_name: 'amount', data_type: 'DECIMAL', is_nullable: 'YES', comment: null },
    { table_schema: 'sales', table_name: 'orders_by_region', column_name: 'region', data_type: 'STRING', is_nullable: 'YES', comment: null },
    { table_schema: 'sales', table_name: 'orders_by_region', column_name: 'orders', data_type: 'BIGINT', is_nullable: 'YES', comment: null },
  ],
};
export const EMAILS = ['ana@example.org', 'ben@example.org', 'cy@example.org'];
const hex = (value: string) => Buffer.from(value, 'utf8').toString('hex').toUpperCase();

/** Answers the connector's statements over CATALOG; `overrides` replaces the answer for statements matching a pattern. */
export function catalogHandler(overrides: Array<[RegExp, Answer]> = []) {
  return (sql: string): Answer => {
    for (const [pattern, answer] of overrides) if (pattern.test(sql)) return answer;
    if (/current_user\(\) AS user_name/.test(sql)) return [{ user_name: 'svc-reader@example.org', catalog_name: 'harbor' }];
    if (/^SELECT COUNT\(\*\) AS n FROM information_schema\./.test(sql)) return [{ n: 0 }];
    if (/^DESCRIBE TABLE EXTENDED `sales`\.`customers`$/.test(sql)) return [{ col_name: 'customer_id', data_type: 'bigint' }, { col_name: '', data_type: '' }, { col_name: '# Detailed Table Information', data_type: '' }, { col_name: 'Statistics', data_type: '2048 bytes, 3 rows' }];
    if (/^DESCRIBE TABLE EXTENDED/.test(sql)) return [{ col_name: 'order_id', data_type: 'bigint' }, { col_name: '# Detailed Table Information', data_type: '' }, { col_name: 'Statistics', data_type: '4096 bytes' }];
    if (/FROM information_schema\.tables/.test(sql)) return CATALOG.tables;
    if (/FROM information_schema\.columns/.test(sql)) return CATALOG.columns;
    if (/FROM information_schema\.views/.test(sql)) return [{ table_schema: 'sales', table_name: 'orders_by_region', view_definition: 'SELECT c.region, COUNT(*) AS orders FROM sales.orders o JOIN sales.customers c ON c.customer_id = o.customer_id GROUP BY c.region' }];
    if (/FROM information_schema\.referential_constraints/.test(sql)) return [{ from_schema: 'sales', from_table: 'orders', from_column: 'customer_id', to_schema: 'sales', to_table: 'customers', to_column: 'customer_id' }];
    if (/FROM information_schema\.routines/.test(sql)) return [{ specific_schema: 'sales', specific_name: 'top_customers', routine_schema: 'sales', routine_name: 'top_customers', routine_type: 'FUNCTION', routine_definition: 'SELECT customer_id, SUM(amount) AS total FROM sales.orders GROUP BY customer_id', routine_owner: 'analyst', created: new Date('2026-01-05T00:00:00Z') }];
    if (/FROM information_schema\.parameters/.test(sql)) return [{ specific_schema: 'sales', specific_name: 'top_customers', parameter_name: 'n', full_data_type: 'INT', parameter_mode: 'IN', ordinal_position: 1 }];
    if (/FROM information_schema\.routine_columns/.test(sql)) return [{ specific_schema: 'sales', specific_name: 'top_customers', column_name: 'customer_id', full_data_type: 'BIGINT', ordinal_position: 1 }, { specific_schema: 'sales', specific_name: 'top_customers', column_name: 'total', full_data_type: 'DECIMAL(38,2)', ordinal_position: 2 }];
    if (/^SELECT COUNT\(\*\) AS row_count FROM `sales`\.`customers`/.test(sql)) return [{ row_count: 3 }];
    if (/^SELECT COUNT\(\*\) AS row_count FROM `sales`\.`orders`$/.test(sql)) return [{ row_count: 4 }];
    if (/^SELECT COUNT\(\*\) AS row_count FROM `sales`\.`orders_by_region`/.test(sql)) return [{ row_count: 2 }];
    if (/AS `t0`.*FROM `sales`\.`customers`/.test(sql)) return EMAILS.map((email, index) => ({ t0: email, t1: ['North', 'South', 'North'][index] }));
    if (/AS `t0`.*FROM `sales`\.`orders_by_region`/.test(sql)) return [{ t0: 'North' }, { t0: 'South' }];
    if (/AS `s0`/.test(sql)) return [];
    if (/^SELECT COUNT\(\*\) AS `total`/.test(sql)) return [{ total: 4, n0: 4, d0: 4, l0: null, n1: 4, d1: 3, l1: null, n2: 3, d2: 3, l2: null }];
    if (/^SELECT DISTINCT CAST/.test(sql)) return [{ v: '16' }, { v: '32' }];
    if (/^WITH projected AS/.test(sql)) return [{ join_key: hex('1'), dimension: hex('North'), n: '2', amount: '1500', input_count: '3' }, { join_key: hex('2'), dimension: null, n: '1', amount: '250', input_count: '3' }];
    return [];
  };
}

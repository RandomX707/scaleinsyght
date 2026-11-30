import { describe, expect, it } from 'vitest';
import { guardSql } from '@scaleinsyght/sql-guard';
import { createDatabricksConnector, DATABRICKS_UNGUARDED_STATEMENTS, type DatabricksConnectorInput } from '@scaleinsyght/connectors';
import { CATALOG, EMAILS, catalogHandler, fakeDatabricks, fakeWarehouseApi, type Answer } from '../support/fake-databricks.js';

/**
 * Decision 73 and non-negotiable 3, contracts 6 and 7, for the Databricks connector against a faked driver: every
 * statement it sends either passes INSYGHT's SQL guard or is one of the pinned metadata commands; it has no write path; a
 * principal that can write, create or own is reported as a warning to accept (decision 75); tagged columns get no statistics and samples never leave the
 * connector; K11 skips unchanged tables; a stopped warehouse is never started by a nightly run unless Controls allows it;
 * a starting warehouse is waited for; a timeout cancels the operation and marks the object.
 */
type Sdk = ReturnType<typeof fakeDatabricks>;
const base = (sdk: Sdk, extra: Partial<DatabricksConnectorInput> = {}) => createDatabricksConnector({
  host: 'adb-1234567890123456.7.azuredatabricks.net', httpPath: '/sql/1.0/warehouses/wh1', catalog: 'harbor', authMethod: 'pat', token: 'dapi-not-a-real-token-0000',
  connectTimeoutMs: 2_000, statementTimeoutMs: 2_000, sdk, retryMs: 5, ...extra,
});
const policy = { groups: {}, nameRules: [], columnRules: [], newObjects: 'approve' as const, leavingScope: 'keep' as const, approval: true };

/** Every statement is a pinned constant, or a single SELECT that INSYGHT's guard accepts (binds as literals, the
 *  connector's own sample clause removed, exactly as the connector checks it). */
function assertGuarded(statements: Array<{ sql: string; options: Record<string, unknown> }>) {
  for (const { sql, options } of statements) {
    if (DATABRICKS_UNGUARDED_STATEMENTS.some((pattern) => pattern.test(sql))) continue;
    expect((sql.match(/\?/g) ?? []).length, sql).toBe((options.ordinalParameters as unknown[] | undefined)?.length ?? 0);
    const parsed = sql.replace(/ TABLESAMPLE \(\d{1,3}(?:\.\d{1,6})? PERCENT\)/g, '').replace(/\?/g, "'bind'");
    const checked = guardSql(parsed, [], 'databricks', { defaultLimit: 200_001, maxLimit: 200_001 });
    expect(checked.safe ? 'safe' : checked.error, sql).toBe('safe');
    expect(sql, 'no write keyword').not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|DROP|CREATE|GRANT|COPY|OPTIMIZE|VACUUM|ALTER|SET)\b/i);
    expect(options.queryTimeout, 'the server-side timeout is set on every statement').toBe(2);
  }
}

describe('Databricks connector (decision 73)', () => {
  it('c7_databricks_every_statement_is_guarded_or_a_pinned_constant', async () => {
    const sdk = fakeDatabricks(catalogHandler());
    const connector = base(sdk);
    await connector.test();
    const discovery = await connector.discover({ mode: 'profile' });
    for (const object of discovery.objects) await connector.profile(object.assetKey);
    await connector.structuralReferences();
    await connector.viewDefinitions();
    await connector.routines();
    await connector.objectOrigins();
    await connector.distinctValues('sales.orders', 'order_id', 100, { sample: true });
    await connector.categoryValues('sales.customers', 'region');
    await connector.queryAggregate(discovery.objects[0]!.assetKey, 'count');
    for (const intent of [
      { kind: 'count', table: 'sales.orders' },
      { kind: 'filtered_count', table: 'sales.orders', column: 'amount', operator: 'gte', value: 10, filters: [{ column: 'customer_id', operator: 'eq', value: 1 }] },
      { kind: 'group_by', table: 'sales.customers', groupBy: 'region', aggregate: { operation: 'count' }, filters: [{ column: 'region', operator: 'neq', value: 'East' }] },
      { kind: 'join_aggregate', leftTable: 'sales.orders', rightTable: 'sales.customers', leftColumn: 'customer_id', rightColumn: 'customer_id', aggregate: { operation: 'sum', column: 'amount' }, filters: [] },
      { kind: 'grouped_join', leftTable: 'sales.orders', rightTable: 'sales.customers', leftColumn: 'customer_id', rightColumn: 'customer_id', aggregate: { operation: 'count' }, groupByTable: 'right', groupBy: 'region', emptyGroups: 'zero', filters: [{ table: 'left', column: 'amount', operator: 'gt', value: 0 }, { table: 'right', column: 'region', operator: 'neq', value: 'East' }] },
      { kind: 'average_count_by', table: 'sales.orders', entityColumn: 'customer_id', groupBy: 'amount' },
    ]) await connector.executeQueryIntent(intent, true);
    for await (const group of connector.readJoinInput({ table: 'sales.orders', keyColumn: 'customer_id', amountColumn: 'amount', minorUnitScale: 2, inputRows: 100 }, new AbortController().signal)) expect(group).toBeTruthy();
    await connector.close();
    expect(sdk.record.statements.length).toBeGreaterThan(20);
    assertGuarded(sdk.record.statements);
    // Values in a typed intent are bound, never written into the SQL.
    const grouped = sdk.record.statements.find((item) => /LEFT JOIN/.test(item.sql))!;
    expect(grouped.options.ordinalParameters).toEqual([0, 'East']);
    expect(grouped.sql).not.toMatch(/East/);
    // The session opens on the configured catalog, with telemetry off and a silent logger.
    expect(sdk.record.sessionOptions[0]).toEqual({ initialCatalog: 'harbor' });
    expect(sdk.record.connectOptions[0]).toMatchObject({ host: 'adb-1234567890123456.7.azuredatabricks.net', path: '/sql/1.0/warehouses/wh1', telemetryEnabled: false });
    expect(sdk.record.clientOptions[0]).toHaveProperty('logger');
    expect(DATABRICKS_UNGUARDED_STATEMENTS.map(String)).toEqual([
      String(/^SHOW SCHEMAS$/),
      String(/^SHOW TABLES IN `[A-Za-z_][A-Za-z0-9_$-]{0,254}`$/),
      String(/^SHOW VIEWS IN `[A-Za-z_][A-Za-z0-9_$-]{0,254}`$/),
      String(/^DESCRIBE TABLE EXTENDED `[A-Za-z_][A-Za-z0-9_$-]{0,254}`\.`[A-Za-z_][A-Za-z0-9_$-]{0,254}`$/),
      String(/^SHOW GRANTS ON SCHEMA `[A-Za-z_][A-Za-z0-9_$-]{0,254}`$/),
    ]);
  });

  it('c7_databricks_has_no_write_path_and_refuses_unknown_objects', async () => {
    const sdk = fakeDatabricks(catalogHandler());
    const connector = base(sdk);
    await connector.discover({ mode: 'profile' });
    await expect(connector.executeQueryIntent({ kind: 'count', table: 'sales.secret' })).rejects.toThrow('analytic_query_asset_not_found');
    await expect(connector.executeQueryIntent({ kind: 'count', table: 'sales.orders; DROP TABLE sales.orders' })).rejects.toThrow('analytic_query_asset_not_found');
    await expect(connector.executeQueryIntent({ kind: 'filtered_count', table: 'sales.orders', column: 'amount', operator: 'eq', value: { nested: true } })).rejects.toThrow('analytic_query_intent_invalid');
    // The cross-source reader takes only a typed projection: a key cannot be released as a dimension, nor an unknown column read.
    const signal = new AbortController().signal;
    await expect(connector.readJoinInput({ table: 'sales.orders', keyColumn: 'customer_id', groupColumn: 'customer_id', inputRows: 10 }, signal).next()).rejects.toThrow('object_out_of_scope');
    await expect(connector.readJoinInput({ table: 'sales.orders', keyColumn: 'secret', inputRows: 10 }, signal).next()).rejects.toThrow('column_not_found');
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(connector));
    expect(methods.filter((name) => /write|insert|update|delete|execute(?!QueryIntent)|action/i.test(name))).toEqual([]);
    expect(sdk.record.statements.map((item) => item.sql).join('\n')).not.toMatch(/secret|DROP/);
  });

  it('c7_databricks_test_warns_about_principals_that_can_write_create_or_own', async () => {
    // Decision 75: a warning the person accepts ("Connect anyway"), never a refusal; the guard applies either way.
    for (const [view, reason] of [['catalog_privileges', 'write_privileges'], ['schema_privileges', 'write_privileges'], ['table_privileges', 'write_privileges'], ['catalogs', 'owns_objects'], ['schemata', 'owns_objects'], ['tables', 'owns_objects']]) {
      const sdk = fakeDatabricks(catalogHandler([[new RegExp(`^SELECT COUNT\\(\\*\\) AS n FROM information_schema\\.${view} `), [{ n: 1 }]]]));
      await expect(base(sdk).test(), view).resolves.toEqual({ ok: true, capabilities: ['discover', 'profile'], readOnly: false, writeAccess: { reason } });
      assertGuarded(sdk.record.statements);
    }
    const sdk = fakeDatabricks(catalogHandler());
    await expect(base(sdk).test()).resolves.toEqual({ ok: true, capabilities: ['discover', 'profile'], readOnly: true });
    const privileges = sdk.record.statements.find((item) => /information_schema\.schema_privileges/.test(item.sql))!;
    expect(privileges.options.ordinalParameters).toEqual(expect.arrayContaining(['ALL PRIVILEGES', 'MODIFY', 'CREATE TABLE', 'MANAGE']));
    expect(privileges.sql).toMatch(/grantee = current_user\(\) OR is_account_group_member\(grantee\)/);
    // A catalog the session did not land on is refused before anything else is read.
    await expect(base(fakeDatabricks(catalogHandler([[/current_user\(\) AS user_name/, [{ user_name: 'svc', catalog_name: 'hive_metastore' }]]]))).test()).rejects.toThrow('databricks_catalog_not_found');
  });

  it('c7_databricks_hive_metastore_reads_grants_and_fails_closed_when_it_cannot', async () => {
    const hive = (overrides: Array<[RegExp, Answer]> = []) => fakeDatabricks(catalogHandler([
      ...overrides,
      [/current_user\(\) AS user_name/, [{ user_name: 'svc-reader@example.org', catalog_name: 'hive_metastore' }]],
      [/^SHOW SCHEMAS$/, [{ databaseName: 'sales' }, { databaseName: 'information_schema' }]],
      [/^SHOW GRANTS ON SCHEMA `sales`$/, [{ Principal: 'analysts', ActionType: 'SELECT', ObjectType: 'DATABASE', ObjectKey: 'sales' }, { Principal: 'loaders', ActionType: 'MODIFY', ObjectType: 'DATABASE', ObjectKey: 'sales' }]],
      [/^SELECT is_member\(\?\) AS member$/, [{ member: false }]],
      [/^SHOW VIEWS IN `sales`$/, [{ namespace: 'sales', viewName: 'orders_by_region' }]],
      [/^SHOW TABLES IN `sales`$/, [{ database: 'sales', tableName: 'orders', isTemporary: false }, { database: 'sales', tableName: 'orders_by_region', isTemporary: false }]],
    ]));
    const reader = hive();
    const connector = base(reader, { catalog: 'hive_metastore' });
    await expect(connector.test()).resolves.toMatchObject({ readOnly: true });
    expect(reader.record.statements.find((item) => /is_member/.test(item.sql))!.options.ordinalParameters).toEqual(['loaders']);
    const discovery = await connector.discover({ mode: 'profile' });
    expect(discovery.objects.map((item) => [item.qualifiedName, item.type])).toEqual([['sales.orders', 'table'], ['sales.orders_by_region', 'view']]);
    expect(await connector.structuralReferences()).toEqual([]);
    expect(reader.record.statements.some((item) => /information_schema/i.test(item.sql))).toBe(false);
    // The principal belongs to a group that may modify: a warning (decision 75). Grants that cannot be read: fail closed.
    await expect(base(hive([[/^SELECT is_member\(\?\) AS member$/, [{ member: true }]]]), { catalog: 'hive_metastore' }).test()).resolves.toMatchObject({ readOnly: false, writeAccess: { reason: 'write_privileges' } });
    await expect(base(hive([[/^SHOW GRANTS ON SCHEMA/, { error: Object.assign(new Error('Table access control is not enabled'), { sqlState: '0A000' }) }]]), { catalog: 'hive_metastore' }).test()).rejects.toThrow('databricks_read_only_unverifiable');
  });

  it('c7_databricks_tagged_columns_get_no_statistics_and_samples_stay_in_the_connector', async () => {
    const sdk = fakeDatabricks(catalogHandler());
    const connector = base(sdk);
    const discovery = await connector.discover({ mode: 'profile' });
    const customers = await connector.profile(discovery.objects.find((item) => item.qualifiedName === 'sales.customers')!.assetKey);
    const email = customers.columns.find((column) => column.name === 'email')!;
    expect(email.sensitivityTags.length).toBeGreaterThan(0);
    expect(email.statistics).toEqual({ nullRate: null, distinctCount: null, averageLength: null });
    const statistics = sdk.record.statements.find((item) => /^SELECT COUNT\(\*\) AS `total`/.test(item.sql) && /customers/.test(item.sql))!;
    expect(statistics.sql).not.toMatch(/`email`/);
    for (const value of EMAILS) expect(JSON.stringify(customers)).not.toContain(value);
    expect(customers.rowCount).toBe(3);
  });

  it('c6_databricks_large_tables_use_the_table_statistics_and_samples', async () => {
    const sdk = fakeDatabricks(catalogHandler([
      [/^DESCRIBE TABLE EXTENDED `sales`\.`orders`$/, [{ col_name: 'order_id', data_type: 'bigint' }, { col_name: '# Detailed Table Information', data_type: '' }, { col_name: 'Statistics', data_type: '9000000000 bytes, 50000000 rows' }]],
      [/^SELECT COUNT\(\*\) AS `total`/, [{ total: 100_000, n0: 100_000, l0: null, n1: 100_000, l1: null, n2: 99_000, l2: null }]],
    ]));
    const connector = base(sdk);
    const discovery = await connector.discover({ mode: 'profile' });
    const orders = await connector.profile(discovery.objects.find((item) => item.qualifiedName === 'sales.orders')!.assetKey);
    expect(orders).toMatchObject({ rowCount: 50_000_000, rowCountEstimated: true });
    const sent = sdk.record.statements.map((item) => item.sql).filter((sql) => /`sales`\.`orders`/.test(sql) && !/^DESCRIBE/.test(sql));
    expect(sent.some((sql) => /^SELECT COUNT\(\*\) AS row_count/.test(sql))).toBe(false);
    expect(sent.every((sql) => / TABLESAMPLE \([0-9.]+ PERCENT\)/.test(sql) && / LIMIT \d+/.test(sql))).toBe(true);
    expect(orders.columns.every((column) => column.statistics.distinctCount === null)).toBe(true);
    expect(orders.columns.find((column) => column.name === 'amount')!.statistics).toMatchObject({ estimated: true });
  });

  it('c6_databricks_nightly_skips_unchanged_tables_with_stored_signatures', async () => {
    const api = fakeWarehouseApi('RUNNING');
    const first = await base(fakeDatabricks(catalogHandler())).discover({ mode: 'profile' });
    expect(Object.keys(first.signatures!).sort()).toEqual(['sales.customers', 'sales.orders', 'sales.orders_by_region']);
    // A new connector (another worker) with the stored signatures skips both unchanged tables; the view is always profiled.
    const known = new Map(Object.entries(first.signatures!));
    const nightly = await base(fakeDatabricks(catalogHandler()), { fetch: api.fetch }).discover({ mode: 'nightly', known, scope: { policy } });
    expect(nightly.unchangedObjects.map((item) => item.qualifiedName).sort()).toEqual(['sales.customers', 'sales.orders']);
    expect(nightly.objects.map((item) => item.qualifiedName)).toEqual(['sales.orders_by_region']);
    // A table the catalog says changed since is profiled again.
    const altered = CATALOG.tables.map((table) => (table.table_name === 'orders' ? { ...table, last_altered: new Date('2026-03-01T00:00:00Z') } : table));
    const changed = await base(fakeDatabricks(catalogHandler([[/FROM information_schema\.tables/, altered]])), { fetch: api.fetch }).discover({ mode: 'nightly', known, scope: { policy } });
    expect(changed.objects.map((item) => item.qualifiedName).sort()).toEqual(['sales.orders', 'sales.orders_by_region']);
  });

  it('c6_databricks_nightly_never_starts_a_stopped_warehouse_unless_controls_allow', async () => {
    const stopped = fakeWarehouseApi('STOPPED');
    const sdk = fakeDatabricks(catalogHandler());
    await expect(base(sdk, { fetch: stopped.fetch }).discover({ mode: 'nightly', scope: { policy } })).rejects.toThrow('source_warehouse_suspended');
    // Nothing reached the warehouse: the state came from the read-only REST API, with the same token, as a GET.
    expect(sdk.record.clients).toBe(0);
    expect(stopped.requests).toEqual([{ url: 'https://adb-1234567890123456.7.azuredatabricks.net/api/2.0/sql/warehouses/wh1', method: 'GET', headers: { authorization: 'Bearer dapi-not-a-real-token-0000' } }]);
    // OAuth: a client-credentials token first, then the same GET.
    const oauth = fakeWarehouseApi('STOPPED');
    await expect(base(fakeDatabricks(catalogHandler()), { authMethod: 'oauth_m2m', clientId: 'svc-client', clientSecret: 'not-a-real-secret', fetch: oauth.fetch }).discover({ mode: 'nightly', scope: { policy } })).rejects.toThrow('source_warehouse_suspended');
    expect(oauth.requests.map((item) => [item.method, item.url.replace(/^https:\/\/[^/]+/, '')])).toEqual([['POST', '/oidc/v1/token'], ['GET', '/api/2.0/sql/warehouses/wh1']]);
    expect(oauth.requests[1]!.headers.authorization).toBe('Bearer oauth-access');
    // Allowed in Controls, or a profile someone starts: the warehouse is used as usual.
    const allowed = fakeWarehouseApi('STOPPED');
    await expect(base(fakeDatabricks(catalogHandler()), { fetch: allowed.fetch }).discover({ mode: 'nightly', scope: { policy: { ...policy, resumeWarehouseForNightly: true } } })).resolves.toMatchObject({ coverage: { listed: 3 } });
    expect(allowed.requests).toEqual([]);
    await expect(base(fakeDatabricks(catalogHandler()), { fetch: stopped.fetch }).discover({ mode: 'profile' })).resolves.toMatchObject({ coverage: { listed: 3 } });
  });

  it('c6_databricks_waits_for_a_starting_warehouse_then_reports_it_as_such', async () => {
    let calls = 0;
    const starting = { error: Object.assign(new Error('Warehouse is starting'), { code: 'WAREHOUSE_STARTING' }) };
    const sdk = fakeDatabricks(catalogHandler([[/FROM information_schema\.tables/, starting]]));
    const warming = fakeDatabricks((sql) => { if (/FROM information_schema\.tables/.test(sql) && calls++ === 0) return starting; return catalogHandler()(sql); });
    const connector = base(warming);
    await expect(connector.discover({ mode: 'profile' })).resolves.toMatchObject({ coverage: { listed: 3 } });
    expect(connector.warehouseRetries).toBe(1);
    // Still starting at the connect deadline: its own code, never a login failure.
    await expect(base(sdk, { connectTimeoutMs: 50 }).discover({ mode: 'profile' })).rejects.toThrow('source_warehouse_starting');
  });

  it('c6_databricks_timeout_cancels_the_operation_and_marks_the_object_limited', async () => {
    const sdk = fakeDatabricks(catalogHandler([[/AS `t0`.*FROM `sales`\.`customers`/, 'hang']]));
    const connector = base(sdk, { statementTimeoutMs: 50 });
    const discovery = await connector.discover({ mode: 'profile' });
    const customers = await connector.profile(discovery.objects.find((item) => item.qualifiedName === 'sales.customers')!.assetKey);
    expect(customers.limited).toBe('timeout');
    expect(customers.columns.every((column) => column.statistics.nullRate === null)).toBe(true);
    expect(sdk.record.cancelled).toBe(1);
    // The session was discarded after the timeout, and the next statement opens a fresh one.
    await connector.queryAggregate(discovery.objects[0]!.assetKey, 'count');
    expect(sdk.record.clients).toBe(2);
  });

  it('c6_databricks_catalog_objects_routines_declared_keys_and_join_input', async () => {
    const connector = base(fakeDatabricks(catalogHandler()));
    const discovery = await connector.discover({ mode: 'profile', scope: { listOnly: ['sales.orders_by_region'] } });
    expect(discovery.objects.map((item) => [item.qualifiedName, item.type])).toEqual([['sales.customers', 'table'], ['sales.orders', 'table']]);
    expect(discovery.listOnlyObjects).toEqual([{ qualifiedName: 'sales.orders_by_region', type: 'view' }]);
    expect(await connector.structuralReferences()).toEqual([{ from: 'sales.orders', to: 'sales.customers', fromColumn: 'customer_id', toColumn: 'customer_id', evidenceMethod: 'declared' }]);
    expect(await connector.routines()).toEqual([{ qualifiedName: 'sales.top_customers', kind: 'function', definition: 'SELECT customer_id, SUM(amount) AS total FROM sales.orders GROUP BY customer_id', encrypted: false,
      parameters: [{ name: 'n', dataType: 'INT', mode: 'in' }], returns: [{ name: 'customer_id', dataType: 'BIGINT' }, { name: 'total', dataType: 'DECIMAL(38,2)' }] }]);
    const origins = await connector.objectOrigins();
    expect(origins.find((item) => item.qualifiedName === 'sales.orders')).toEqual({ qualifiedName: 'sales.orders', owner: 'loader', createdOrder: Date.parse('2026-01-02T00:00:00Z') / 1000 });
    expect((await connector.viewDefinitions())[0]).toMatchObject({ qualifiedName: 'sales.orders_by_region', schema: 'sales' });
    // Decision 61: the consistent ID sample is selected in SQL and checked again in code.
    expect(await connector.distinctValues('sales.orders', 'order_id', 100, { sample: true })).toEqual(['16', '32']);
    // #92: keys arrive as text, decoded from the hex the source grouped on.
    const groups = [];
    for await (const group of connector.readJoinInput({ table: 'sales.orders', keyColumn: 'customer_id', amountColumn: 'amount', minorUnitScale: 2, inputRows: 100 }, new AbortController().signal)) groups.push(group);
    expect(groups).toEqual([{ key: '1', group: 'North', count: 2, amountMinor: 1500n }, { key: '2', group: null, count: 1, amountMinor: 250n }]);
    const over = connector.readJoinInput({ table: 'sales.orders', keyColumn: 'customer_id', inputRows: 2 }, new AbortController().signal);
    await expect(over.next()).rejects.toThrow('cross_source_input_limit');
  });
});

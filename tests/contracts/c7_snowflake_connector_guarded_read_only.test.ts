import { describe, expect, it } from 'vitest';
import { guardSql } from '@scaleinsyght/sql-guard';
import { createSnowflakeConnector, SNOWFLAKE_UNGUARDED_STATEMENTS, type SnowflakeConnectorInput } from '@scaleinsyght/connectors';
import { generateKeyPairSync } from 'node:crypto';
import { CATALOG, EMAILS, catalogHandler, fakeSnowflake, type Answer } from '../support/fake-snowflake.js';

/**
 * Decision 73 and non-negotiable 3, contracts 6 and 7, for the Snowflake connector against a faked driver: every
 * statement it sends either passes INSYGHT's SQL guard or is one of the pinned constants; it has no write path; a role
 * that can write is reported as a warning to accept (decision 75); tagged columns get no statistics and samples never leave the connector; K11 skips unchanged
 * tables; a suspended warehouse is never resumed by a nightly run unless Controls allows it; a timeout marks the object.
 */
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const base = (sdk: ReturnType<typeof fakeSnowflake>, extra: Partial<SnowflakeConnectorInput> = {}) => createSnowflakeConnector({
  account: 'riverside-analytics', warehouse: 'ANALYTICS_WH', database: 'HARBOR', role: 'READER', username: 'svc_reader', authMethod: 'key_pair', privateKey,
  connectTimeoutMs: 2_000, statementTimeoutMs: 2_000, sdk, ...extra,
});
const policy = { groups: {}, nameRules: [], columnRules: [], newObjects: 'approve' as const, leavingScope: 'keep' as const, approval: true };

/** Every statement is a pinned constant, or a single SELECT that INSYGHT's guard accepts with its binds as literals. */
function assertGuarded(statements: Array<{ sqlText: string; binds?: unknown[] }>) {
  for (const { sqlText, binds } of statements) {
    if (SNOWFLAKE_UNGUARDED_STATEMENTS.some((pattern) => pattern.test(sqlText))) continue;
    expect((sqlText.match(/\?/g) ?? []).length, sqlText).toBe(binds?.length ?? 0);
    const checked = guardSql(sqlText.replace(/\?/g, "'bind'"), [], 'snowflake', { defaultLimit: 200_001, maxLimit: 200_001 });
    expect(checked.safe ? 'safe' : checked.error, sqlText).toBe('safe');
    expect(sqlText, 'no write keyword').not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|DROP|CREATE|GRANT|COPY|PUT|CALL)\b/i);
  }
}

describe('Snowflake connector (decision 73)', () => {
  it('c7_snowflake_every_statement_is_guarded_or_a_pinned_constant', async () => {
    const sdk = fakeSnowflake(catalogHandler());
    const connector = base(sdk);
    await connector.test();
    const discovery = await connector.discover({ mode: 'profile' });
    for (const object of discovery.objects) await connector.profile(object.assetKey);
    await connector.structuralReferences();
    await connector.viewDefinitions();
    await connector.routines();
    await connector.objectOrigins();
    await connector.distinctValues('SALES.ORDERS', 'ORDER_ID', 100, { sample: true });
    await connector.categoryValues('SALES.CUSTOMERS', 'REGION');
    await connector.queryAggregate(discovery.objects[0]!.assetKey, 'count');
    for (const intent of [
      { kind: 'count', table: 'SALES.ORDERS' },
      { kind: 'filtered_count', table: 'SALES.ORDERS', column: 'AMOUNT', operator: 'gte', value: 10, filters: [{ column: 'CUSTOMER_ID', operator: 'eq', value: 1 }] },
      { kind: 'group_by', table: 'SALES.CUSTOMERS', groupBy: 'REGION', aggregate: { operation: 'count' }, filters: [{ column: 'REGION', operator: 'neq', value: 'East' }] },
      { kind: 'join_aggregate', leftTable: 'SALES.ORDERS', rightTable: 'SALES.CUSTOMERS', leftColumn: 'CUSTOMER_ID', rightColumn: 'CUSTOMER_ID', aggregate: { operation: 'sum', column: 'AMOUNT' }, filters: [] },
      { kind: 'grouped_join', leftTable: 'SALES.ORDERS', rightTable: 'SALES.CUSTOMERS', leftColumn: 'CUSTOMER_ID', rightColumn: 'CUSTOMER_ID', aggregate: { operation: 'count' }, groupByTable: 'right', groupBy: 'REGION', emptyGroups: 'zero', filters: [{ table: 'left', column: 'AMOUNT', operator: 'gt', value: 0 }, { table: 'right', column: 'REGION', operator: 'neq', value: 'East' }] },
      { kind: 'average_count_by', table: 'SALES.ORDERS', entityColumn: 'CUSTOMER_ID', groupBy: 'AMOUNT' },
    ]) await connector.executeQueryIntent(intent, true);
    for await (const group of connector.readJoinInput({ table: 'SALES.ORDERS', keyColumn: 'CUSTOMER_ID', groupColumn: 'AMOUNT', amountColumn: 'AMOUNT', minorUnitScale: 2, inputRows: 100 }, new AbortController().signal)) expect(group).toBeTruthy();
    await connector.close();
    expect(sdk.record.statements.length).toBeGreaterThan(20);
    assertGuarded(sdk.record.statements);
    // Values in a typed intent are bound, never written into the SQL.
    const grouped = sdk.record.statements.find((item) => /LEFT JOIN/.test(item.sqlText))!;
    expect(grouped.binds).toEqual([0, 'East']);
    expect(grouped.sqlText).not.toMatch(/East/);
    // The pinned constant list is exactly these four shapes.
    expect(SNOWFLAKE_UNGUARDED_STATEMENTS.map(String)).toEqual([
      String(/^ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = \d{1,6}$/), String(/^ALTER SESSION SET QUERY_TAG = 'scaleinsyght'$/),
      String(/^SHOW WAREHOUSES LIKE '[A-Za-z_][A-Za-z0-9_$]{0,254}'$/), String(/^SHOW IMPORTED KEYS IN DATABASE$/),
    ]);
  });

  it('c7_snowflake_has_no_write_path_and_refuses_unknown_objects', async () => {
    const sdk = fakeSnowflake(catalogHandler());
    const connector = base(sdk);
    await connector.discover({ mode: 'profile' });
    await expect(connector.executeQueryIntent({ kind: 'count', table: 'SALES.SECRET' })).rejects.toThrow('analytic_query_asset_not_found');
    await expect(connector.executeQueryIntent({ kind: 'count', table: 'SALES.ORDERS; DROP TABLE SALES.ORDERS' })).rejects.toThrow('analytic_query_asset_not_found');
    await expect(connector.executeQueryIntent({ kind: 'filtered_count', table: 'SALES.ORDERS', column: 'AMOUNT', operator: 'eq', value: { nested: true } })).rejects.toThrow('analytic_query_intent_invalid');
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(connector));
    expect(methods.filter((name) => /write|insert|update|delete|execute(?!QueryIntent)|action/i.test(name))).toEqual([]);
    expect(sdk.record.statements.map((item) => item.sqlText).join('\n')).not.toMatch(/SECRET|DROP/);
  });

  it('c7_snowflake_test_warns_about_administrative_or_writing_roles', async () => {
    // Decision 75: a warning the person accepts ("Connect anyway"), never a refusal; the guard applies either way.
    const warned = (reason: string) => ({ ok: true, capabilities: ['discover', 'profile'], readOnly: false, writeAccess: { reason } });
    await expect(base(fakeSnowflake(catalogHandler([[/FROM INFORMATION_SCHEMA\.ENABLED_ROLES$/, [{ ROLE_NAME: 'SYSADMIN' }]]]))).test()).resolves.toEqual(warned('administrative_role'));
    await expect(base(fakeSnowflake(catalogHandler([[/CURRENT_ROLE\(\)/, [{ ROLE_NAME: 'ACCOUNTADMIN' }]]]))).test()).resolves.toEqual(warned('administrative_role'));
    await expect(base(fakeSnowflake(catalogHandler([[/INFORMATION_SCHEMA\.OBJECT_PRIVILEGES/, [{ N: 1 }]]]))).test()).resolves.toEqual(warned('write_privileges'));
    const writer = fakeSnowflake(catalogHandler([[/INFORMATION_SCHEMA\.TABLE_PRIVILEGES/, [{ N: 2 }]]]));
    await expect(base(writer).test()).resolves.toEqual(warned('write_privileges'));
    assertGuarded(writer.record.statements);
    const sdk = fakeSnowflake(catalogHandler());
    await expect(base(sdk).test()).resolves.toEqual({ ok: true, capabilities: ['discover', 'profile'], readOnly: true });
    const privileges = sdk.record.statements.find((item) => /OBJECT_PRIVILEGES/.test(item.sqlText))!;
    expect(privileges.binds).toEqual(expect.arrayContaining(['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'OWNERSHIP']));
    expect(sdk.record.options).toMatchObject({ authenticator: 'SNOWFLAKE_JWT', warehouse: 'ANALYTICS_WH', role: 'READER' });
    expect(sdk.record.options).not.toHaveProperty('password');
  });

  it('c7_snowflake_tagged_columns_get_no_statistics_and_samples_stay_in_the_connector', async () => {
    const sdk = fakeSnowflake(catalogHandler());
    const connector = base(sdk);
    const discovery = await connector.discover({ mode: 'profile' });
    const customers = await connector.profile(discovery.objects.find((item) => item.qualifiedName === 'SALES.CUSTOMERS')!.assetKey);
    const email = customers.columns.find((column) => column.name === 'EMAIL')!;
    expect(email.sensitivityTags.length).toBeGreaterThan(0);
    expect(email.statistics).toEqual({ nullRate: null, distinctCount: null, averageLength: null });
    const statistics = sdk.record.statements.find((item) => /^SELECT COUNT\(\*\) AS "total"/.test(item.sqlText) && /CUSTOMERS/.test(item.sqlText))!;
    expect(statistics.sqlText).not.toMatch(/"EMAIL"/);
    for (const value of EMAILS) expect(JSON.stringify(customers)).not.toContain(value);
    expect(customers.rowCount).toBe(3);
  });

  it('c6_snowflake_large_tables_use_the_catalog_count_and_block_samples', async () => {
    const big = CATALOG.tables.map((table) => (table.TABLE_NAME === 'ORDERS' ? { ...table, ROW_COUNT: 50_000_000 } : table));
    const sdk = fakeSnowflake(catalogHandler([[/FROM INFORMATION_SCHEMA\.TABLES/, big], [/^SELECT COUNT\(\*\) AS "total"/, [{ total: 100_000, n0: 100_000, d0: 100_000, l0: null, n1: 100_000, d1: 41_250, l1: null, n2: 99_000, d2: 8_120, l2: null }]]]));
    const connector = base(sdk);
    const discovery = await connector.discover({ mode: 'profile' });
    const orders = await connector.profile(discovery.objects.find((item) => item.qualifiedName === 'SALES.ORDERS')!.assetKey);
    expect(orders).toMatchObject({ rowCount: 50_000_000, rowCountEstimated: true });
    const sent = sdk.record.statements.map((item) => item.sqlText).filter((sql) => /"SALES"\."ORDERS"/.test(sql));
    expect(sent.some((sql) => /^SELECT COUNT\(\*\) AS ROW_COUNT/.test(sql))).toBe(false);
    expect(sent.every((sql) => / TABLESAMPLE SYSTEM \([0-9.]+\)/.test(sql) && / LIMIT \d+/.test(sql))).toBe(true);
    // Decision 77: the distinct count is APPROX_COUNT_DISTINCT over the same capped sample (no extra scan), marked as a
    // sample's count; COUNT(DISTINCT) never runs on a large table.
    const statistics = sent.find((sql) => /^SELECT COUNT\(\*\) AS "total"/.test(sql))!;
    expect(statistics).toMatch(/APPROX_COUNT_DISTINCT\("CUSTOMER_ID"\) AS "d1"/);
    expect(statistics).not.toMatch(/COUNT\(DISTINCT/);
    expect(statistics).toMatch(/FROM \(SELECT .* TABLESAMPLE SYSTEM \([0-9.]+\) LIMIT 100000\) AS SAMPLED$/);
    expect(orders.columns.map((column) => [column.name, column.statistics.distinctCount, column.statistics.distinctFromSample])).toEqual([['ORDER_ID', 100_000, true], ['CUSTOMER_ID', 41_250, true], ['AMOUNT', 8_120, true]]);
    assertGuarded(sdk.record.statements);
    const amount = orders.columns.find((column) => column.name === 'AMOUNT')!.statistics;
    expect(amount.estimated).toBe(true);
    expect(amount.nullRate).toBeCloseTo(0.01);
  });

  it('c6_snowflake_nightly_skips_unchanged_tables_with_stored_signatures', async () => {
    const first = await base(fakeSnowflake(catalogHandler())).discover({ mode: 'profile' });
    expect(Object.keys(first.signatures!).sort()).toEqual(['SALES.CUSTOMERS', 'SALES.ORDERS', 'SALES.ORDERS_BY_REGION']);
    // A new connector (another worker) with the stored signatures skips both unchanged base tables; the view is always profiled.
    const known = new Map(Object.entries(first.signatures!));
    const nightly = await base(fakeSnowflake(catalogHandler())).discover({ mode: 'nightly', known });
    expect(nightly.unchangedObjects.map((item) => item.qualifiedName).sort()).toEqual(['SALES.CUSTOMERS', 'SALES.ORDERS']);
    expect(nightly.objects.map((item) => item.qualifiedName)).toEqual(['SALES.ORDERS_BY_REGION']);
    // A table that gained rows is profiled again.
    const grown = CATALOG.tables.map((table) => (table.TABLE_NAME === 'ORDERS' ? { ...table, ROW_COUNT: 5 } : table));
    const changed = await base(fakeSnowflake(catalogHandler([[/FROM INFORMATION_SCHEMA\.TABLES/, grown]]))).discover({ mode: 'nightly', known });
    expect(changed.objects.map((item) => item.qualifiedName).sort()).toEqual(['SALES.ORDERS', 'SALES.ORDERS_BY_REGION']);
  });

  it('c6_snowflake_nightly_never_resumes_a_suspended_warehouse_unless_controls_allow', async () => {
    const suspended = (): Array<[RegExp, Answer]> => [[/^SHOW WAREHOUSES/, [{ name: 'ANALYTICS_WH', state: 'SUSPENDED' }]]];
    const sdk = fakeSnowflake(catalogHandler(suspended()));
    await expect(base(sdk).discover({ mode: 'nightly', scope: { policy } })).rejects.toThrow('source_warehouse_suspended');
    // Only session settings and the metadata check ran: nothing that needs the warehouse.
    expect(sdk.record.statements.map((item) => item.sqlText)).toEqual(['ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = 2', "ALTER SESSION SET QUERY_TAG = 'scaleinsyght'", "SHOW WAREHOUSES LIKE 'ANALYTICS_WH'"]);
    const allowed = fakeSnowflake(catalogHandler(suspended()));
    await expect(base(allowed).discover({ mode: 'nightly', scope: { policy: { ...policy, resumeWarehouseForNightly: true } } })).resolves.toMatchObject({ coverage: { listed: 3 } });
    expect(allowed.record.statements.some((item) => /^SHOW WAREHOUSES/.test(item.sqlText))).toBe(false);
    // A profile someone starts is never blocked; Snowflake resumes the warehouse as usual.
    const manual = fakeSnowflake(catalogHandler(suspended()));
    await expect(base(manual).discover({ mode: 'profile' })).resolves.toMatchObject({ coverage: { listed: 3 } });
  });

  it('c6_snowflake_timeout_cancels_the_statement_and_marks_the_object_limited', async () => {
    const sdk = fakeSnowflake(catalogHandler([[/AS "t0".*FROM "SALES"\."CUSTOMERS"/, 'hang']]));
    const connector = base(sdk, { statementTimeoutMs: 50 });
    const discovery = await connector.discover({ mode: 'profile' });
    const customers = await connector.profile(discovery.objects.find((item) => item.qualifiedName === 'SALES.CUSTOMERS')!.assetKey);
    expect(customers.limited).toBe('timeout');
    expect(customers.columns.every((column) => column.statistics.nullRate === null)).toBe(true);
    expect(sdk.record.cancelled).toBe(1);
    // The session was discarded after the timeout, and the next statement opens a fresh one.
    await connector.queryAggregate(discovery.objects[0]!.assetKey, 'count');
    expect(sdk.record.connections).toBe(2);
    expect(sdk.record.statements.filter((item) => /STATEMENT_TIMEOUT_IN_SECONDS = 1$/.test(item.sqlText))).toHaveLength(2);
  });

  it('c6_snowflake_catalog_objects_routines_and_declared_keys', async () => {
    const connector = base(fakeSnowflake(catalogHandler()));
    const discovery = await connector.discover({ mode: 'profile', scope: { listOnly: ['SALES.ORDERS_BY_REGION'] } });
    expect(discovery.objects.map((item) => [item.qualifiedName, item.type])).toEqual([['SALES.CUSTOMERS', 'table'], ['SALES.ORDERS', 'table']]);
    expect(discovery.listOnlyObjects).toEqual([{ qualifiedName: 'SALES.ORDERS_BY_REGION', type: 'view' }]);
    expect(await connector.structuralReferences()).toEqual([{ from: 'SALES.ORDERS', to: 'SALES.CUSTOMERS', fromColumn: 'CUSTOMER_ID', toColumn: 'CUSTOMER_ID', evidenceMethod: 'declared' }]);
    const routines = await connector.routines();
    expect(routines).toEqual([
      { qualifiedName: 'SALES.LOAD_ORDERS(SINCE DATE, LIMIT_ROWS NUMBER)', kind: 'procedure', definition: 'BEGIN INSERT INTO SALES.ORDERS SELECT 1; END', encrypted: false, parameters: [{ name: 'SINCE', dataType: 'DATE', mode: 'in' }, { name: 'LIMIT_ROWS', dataType: 'NUMBER', mode: 'in' }] },
      { qualifiedName: 'SALES.TOP_CUSTOMERS(N NUMBER)', kind: 'function', definition: null, encrypted: true, parameters: [{ name: 'N', dataType: 'NUMBER', mode: 'in' }], returns: [{ name: 'CUSTOMER_ID', dataType: 'NUMBER' }, { name: 'TOTAL', dataType: 'NUMBER(38,2)' }] },
    ]);
    const origins = await connector.objectOrigins();
    expect(origins.find((item) => item.qualifiedName === 'SALES.ORDERS')).toEqual({ qualifiedName: 'SALES.ORDERS', owner: 'LOADER', createdOrder: Date.parse('2026-01-02T00:00:00Z') / 1000 });
    expect((await connector.viewDefinitions())[0]).toMatchObject({ qualifiedName: 'SALES.ORDERS_BY_REGION', schema: 'SALES' });
    // Decision 61: the consistent ID sample is selected in SQL and checked again in code.
    expect(await connector.distinctValues('SALES.ORDERS', 'ORDER_ID', 100, { sample: true })).toEqual(['16', '32']);
 
    // #92: the cross-source reader groups at the source on the hex of each key's bytes and yields text keys.
    const groups = [];
    for await (const group of connector.readJoinInput({ table: 'SALES.ORDERS', keyColumn: 'CUSTOMER_ID', groupColumn: 'AMOUNT', inputRows: 100 }, new AbortController().signal)) groups.push(group);
    expect(groups).toEqual([{ key: 'C-1', group: 'Nord', count: 2, amountMinor: 0n }]);
    await expect(connector.readJoinInput({ table: 'SALES.ORDERS', keyColumn: 'CUSTOMER_ID', inputRows: 1 }, new AbortController().signal).next()).rejects.toThrow('cross_source_input_limit');
  });
});

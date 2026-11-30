/**
 * Provenance (decision 73): the authentication options (OAuth machine-to-machine and personal access token), catalog
 * INFORMATION_SCHEMA discovery with the schema scope bound as parameters, the hive_metastore SHOW TABLES and DESCRIBE
 * fallback, the statement-error classification (sqlState and response.sqlState), the generic connection failure and
 * the warehouse cold-start retry are ported here; its refusals of writes and multiple statements are in
 * tests/unit/sql-guard.test.ts (databricks dialect) and of unknown objects in the contract test. Ported from RandomX707/INSYGHT backend/tests/databricksConnector.test.js, main at e9279e0, on 30 Nov 2026. Not ported,
 * because Scale Insyght has no such feature: INSYGHT's allowed_schemas / allowed_objects governance and model-written
 * executeReadOnly with its three-part-name rewrite (replaced by an optional schema scope, Controls and typed intents on
 * two-part names, covered in tests/contracts/c7_databricks_connector_guarded_read_only.test.ts), its per-connection
 * session pool and poolStats (one session per connector here), the stored-row decryption (prepareConnection; secrets
 * here are sealed by encryptConnectionSecret), and backend/tests/databricksFailClosed.test.js, which checks that
 * INSYGHT's legacy StarRocks routes and cron reject Databricks (Scale Insyght has no such fallback path).
 */
import { describe, expect, it } from 'vitest';
import { buildDatabricksConnectionOptions, classifyDatabricksQueryError, createDatabricksConnector, databricksCredentialProblem, databricksIdSampleCondition, inIdSample, isDatabricksWarehouseStarting, sanitizeDatabricksReason } from '@scaleinsyght/connectors';
import { catalogHandler, fakeDatabricks } from '../support/fake-databricks.js';

const credential = { host: 'adb.example.net', httpPath: '/sql/1.0/warehouses/wh1', catalog: 'main', authMethod: 'oauth_m2m' as const, clientId: 'client-id', clientSecret: 'oauth-secret' };
const sdkError = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), extra);

describe('Databricks credentials and sessions (ported)', () => {
  it('databricks_oauth_and_token_connect_with_the_sources_options_and_telemetry_off', async () => {
    expect(buildDatabricksConnectionOptions(credential)).toEqual({ host: 'adb.example.net', path: '/sql/1.0/warehouses/wh1', authType: 'databricks-oauth', oauthClientId: 'client-id', oauthClientSecret: 'oauth-secret', telemetryEnabled: false, userAgentEntry: 'ScaleInsyght' });
    const sdk = fakeDatabricks(catalogHandler([[/current_user\(\) AS user_name/, [{ user_name: 'svc', catalog_name: 'main' }]]]));
    await createDatabricksConnector({ host: 'adb.example.net', httpPath: '/sql/1.0/warehouses/wh1', catalog: 'main', authMethod: 'pat', token: 'personal-token', sdk }).test();
    expect(sdk.record.connectOptions[0]).toEqual({ host: 'adb.example.net', path: '/sql/1.0/warehouses/wh1', token: 'personal-token', telemetryEnabled: false, userAgentEntry: 'ScaleInsyght' });
    expect(sdk.record.statements[0]!.sql).toMatch(/current_user\(\) AS user_name, current_catalog\(\) AS catalog_name/);
  });

  it('databricks_credentials_are_checked_before_they_are_stored', () => {
    expect(databricksCredentialProblem(credential)).toBeNull();
    expect(databricksCredentialProblem({ ...credential, authMethod: 'pat', token: 'dapi-fake-token-000000', schemas: ['sales', 'finance'] })).toBeNull();
    for (const broken of [{ host: 'https://adb.example.net' }, { host: 'adb example' }, { httpPath: '/sql/protocolv1/o/1/0101' }, { httpPath: '/sql/1.0/warehouses/wh1;drop' }, { catalog: 'main`; DROP' }, { catalog: 'system' },
      { schemas: ['information_schema'] }, { schemas: ['ok', 'bad name'] }, { authMethod: 'u2m' }, { clientSecret: '' }, { clientId: 'a b' }])
      expect(databricksCredentialProblem({ ...credential, ...broken } as never), JSON.stringify(broken)).toBe('databricks_credentials_invalid');
    expect(() => createDatabricksConnector({ ...credential, catalog: 'bad name' })).toThrow('databricks_credentials_invalid');
  });

  it('databricks_discovery_reads_the_catalogs_information_schema_with_the_scope_bound', async () => {
    const sdk = fakeDatabricks(catalogHandler());
    const connector = createDatabricksConnector({ ...credential, schemas: ['Sales'], sdk });
    const found = await connector.discover({ mode: 'profile' });
    expect(found.objects.map((item) => item.qualifiedName)).toEqual(['sales.customers', 'sales.orders', 'sales.orders_by_region']);
    const tables = sdk.record.statements.find((item) => /FROM information_schema\.tables/.test(item.sql))!;
    expect(tables.sql).toMatch(/AND lower\(table_schema\) IN \(\?\)/);
    expect(tables.options.ordinalParameters).toEqual(['sales']);
    expect(sdk.record.sessionOptions[0]).toEqual({ initialCatalog: 'main' });
  });

  it('databricks_hive_metastore_uses_show_tables_and_describe', async () => {
    const sdk = fakeDatabricks(catalogHandler([
      [/^SHOW SCHEMAS$/, [{ databaseName: 'analytics' }]],
      [/^SHOW VIEWS IN `analytics`$/, []],
      [/^SHOW TABLES IN `analytics`$/, [{ database: 'analytics', tableName: 'orders', isTemporary: false }, { database: '', tableName: 'scratch', isTemporary: true }]],
      [/^DESCRIBE TABLE EXTENDED `analytics`\.`orders`$/, [{ col_name: 'order_id', data_type: 'bigint', comment: null }, { col_name: '# Partition Information', data_type: '' }, { col_name: 'Owner', data_type: 'loader' }]],
    ]));
    const legacy = await createDatabricksConnector({ ...credential, catalog: 'hive_metastore', sdk }).discover({ mode: 'profile' });
    expect(legacy.objects.map((item) => item.qualifiedName)).toEqual(['analytics.orders']);
    expect(sdk.record.statements.map((item) => item.sql)).toEqual(['SHOW SCHEMAS', 'SHOW VIEWS IN `analytics`', 'SHOW TABLES IN `analytics`', 'DESCRIBE TABLE EXTENDED `analytics`.`orders`']);
  });

  it('databricks_a_failed_connection_is_reduced_to_a_code_without_host_path_or_token', async () => {
    const sdk = fakeDatabricks(catalogHandler(), { connectError: sdkError('Unauthorized: invalid access token dapi000000000000000000000000 for https://adb.example.net/sql/1.0/warehouses/wh1', { statusCode: 401 }) });
    // Decision 75: the specific reason, and a log cause without the host, the HTTP path or the token.
    await expect(createDatabricksConnector({ ...credential, sdk }).test()).rejects.toSatisfy((error: Error & { logReason?: string }) => error.message === 'databricks_client_refused' && !/oauth-secret|dapi0|adb\.example|warehouses\/wh1/.test(`${error.message} ${error.logReason}`));
    expect(sdk.record.closedClients).toBe(1);
    const unreachable = fakeDatabricks(catalogHandler(), { connectError: Object.assign(new Error('getaddrinfo ENOTFOUND adb.example.net'), { code: 'ENOTFOUND' }) });
    await expect(createDatabricksConnector({ ...credential, sdk: unreachable }).test()).rejects.toThrow('databricks_host_not_found');
  });
});

describe('Databricks query errors (ported)', () => {
  it('databricks_syntax_and_unresolved_columns_are_compile_errors_with_sanitized_reasons', () => {
    expect(classifyDatabricksQueryError(sdkError('Syntax error near FROM', { sqlState: '42000' }), 30_000)).toMatchObject({ code: 'databricks_query_failed', kind: 'compile', retryable: true });
    const unresolved = classifyDatabricksQueryError(sdkError('unresolved column decision_status', { errorCode: 'ERROR', response: { sqlState: '42703', operationState: 'ERROR', displayMessage: 'unresolved column decision_status' } }), 30_000) as Error & { kind: string; reason: string };
    expect(unresolved).toMatchObject({ code: 'databricks_query_failed', kind: 'compile' });
    expect(unresolved.reason).toBe('unresolved column decision_status');
    expect(classifyDatabricksQueryError(sdkError('Division by zero', { sqlState: '22012' }), 30_000)).toMatchObject({ kind: 'runtime' });
    const leaky = classifyDatabricksQueryError(sdkError('TABLE_OR_VIEW_NOT_FOUND at https://adb.example.net/sql/1.0/warehouses/wh1 token dapi000000000000000000000000 query 01b2c3d4-0000-1111-2222-333344445555', { sqlState: '42P01' }), 30_000) as Error & { reason: string };
    expect(`${leaky.message} ${leaky.reason}`).not.toMatch(/adb\.example|warehouses\/wh1|dapi0|01b2c3d4/);
    expect(sanitizeDatabricksReason('failed on adb.example.net at /sql/1.0/warehouses/wh1', credential)).toBe('failed on [host] at [path]');
  });

  it('databricks_connection_failures_timeouts_and_starting_warehouses_are_their_own_classes', () => {
    expect(classifyDatabricksQueryError(new Error('invalid credentials'), 30_000)).toMatchObject({ code: 'databricks_connection_failed', message: expect.stringMatching(/Verify the workspace hostname, HTTP path, authentication, and warehouse permissions/) });
    expect(classifyDatabricksQueryError(new Error('statement timeout'), 45_000)).toMatchObject({ code: 'databricks_query_timeout', retryable: false, message: expect.stringMatching(/45-second limit/) });
    expect(classifyDatabricksQueryError(sdkError('Warehouse is starting', { code: 'WAREHOUSE_STARTING' }), 30_000)).toMatchObject({ code: 'databricks_warehouse_starting', kind: 'warehouse_starting' });
    for (const message of ['Warehouse is starting', 'The compute is starting up', 'Service temporarily unavailable', 'WAREHOUSE_NOT_RUNNING']) expect(isDatabricksWarehouseStarting(new Error(message)), message).toBe(true);
    expect(isDatabricksWarehouseStarting(new Error('invalid credentials'))).toBe(false);
  });

  it('databricks_a_starting_warehouse_is_waited_for_then_used', async () => {
    let calls = 0;
    const sdk = fakeDatabricks((sql) => (calls++ === 0 ? { error: sdkError('Warehouse is starting', { code: 'WAREHOUSE_STARTING' }) } : catalogHandler([[/current_user\(\) AS user_name/, [{ user_name: 'svc', catalog_name: 'main' }]]])(sql)));
    const connector = createDatabricksConnector({ ...credential, sdk, retryMs: 5 });
    await expect(connector.test()).resolves.toMatchObject({ readOnly: true });
    expect(connector.warehouseRetries).toBe(1);
  });
});

describe('Databricks ID sample (decision 61)', () => {
  it('databricks_id_sample_condition_states_the_same_rule_as_the_code', () => {
    expect(databricksIdSampleCondition('v')).toBe("(CASE WHEN v = '0' THEN TRUE WHEN v RLIKE '^[1-9][0-9]{0,17}$' THEN CAST(v AS DECIMAL(38,0)) % 16 = 0 ELSE substr(md5(v), 1, 1) = '0' END)");
    expect(['0', '16', '32'].every(inIdSample)).toBe(true);
    expect(inIdSample('17')).toBe(false);
  });
});

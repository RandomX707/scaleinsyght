import { describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { createDatabricksConnector, createSnowflakeConnector, isConnectionTestFailure, type DatabricksConnectorInput, type ReadOnlyConnector, type SnowflakeConnectorInput } from '@scaleinsyght/connectors';
import { errorCopy } from '../../apps/web/src/error-copy.js';
import { catalogHandler as snowflakeCatalog, fakeSnowflake, type Answer as SnowflakeAnswer } from '../support/fake-snowflake.js';
import { catalogHandler as databricksCatalog, fakeDatabricks, type Answer as DatabricksAnswer } from '../support/fake-databricks.js';

/**
 * Decision 75 (bug: "Something went wrong" on a Snowflake test with ACCOUNTADMIN and a password). Every expected failure
 * of a Snowflake or Databricks connection test has its own code and its own plain message; anything unexpected names
 * the step that failed; the cause kept for the server log never holds the account, host, path, user name or token.
 * Each case drives the connector through a faked driver (no network, no account, no model).
 */
const ACCOUNT = 'riverside-analytics'; const USER = 'svc_reader';
const HOST = 'adb-1234567890123456.7.azuredatabricks.net'; const PATH = '/sql/1.0/warehouses/wh1'; const TOKEN = 'dapi-not-a-real-token-0000';
const GENERIC = errorCopy('an_unknown_code');
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });

const snowflake = (behavior: { connectError?: unknown; connectHang?: boolean } = {}, overrides: Array<[RegExp, SnowflakeAnswer]> = [], extra: Partial<SnowflakeConnectorInput> = {}) =>
  createSnowflakeConnector({ account: ACCOUNT, warehouse: 'ANALYTICS_WH', database: 'HARBOR', role: 'READER', username: USER, authMethod: 'password', password: 'not-a-real-password',
    connectTimeoutMs: 100, statementTimeoutMs: 2_000, sdk: fakeSnowflake(snowflakeCatalog(overrides), behavior), ...extra });
const databricks = (behavior: { connectError?: unknown; connectHang?: boolean; sessionError?: unknown } = {}, overrides: Array<[RegExp, DatabricksAnswer]> = [], extra: Partial<DatabricksConnectorInput> = {}) =>
  createDatabricksConnector({ host: HOST, httpPath: PATH, catalog: 'harbor', authMethod: 'pat', token: TOKEN,
    connectTimeoutMs: 100, statementTimeoutMs: 2_000, retryMs: 5, sdk: fakeDatabricks(databricksCatalog(overrides), behavior), ...extra });
const driverError = (message: string, fields: Record<string, unknown> = {}) => Object.assign(new Error(message), fields);

/** The test fails with `code` at `step`, its message is specific and plain, and its log cause carries no identifier. */
async function expectFailure(connector: ReadOnlyConnector, code: string, step: string) {
  const failure = await connector.test().then(() => null, (error: unknown) => error);
  expect(isConnectionTestFailure(failure), String(failure)).toBe(true);
  if (!isConnectionTestFailure(failure)) return;
  expect({ code: failure.message, step: failure.step }).toEqual({ code, step });
  const copy = errorCopy(code);
  expect(copy, code).not.toBe(GENERIC);
  expect(copy, code).not.toMatch(/\b[a-z0-9]+_[a-z0-9_]+\b/); // no raw code shown to people
  for (const secret of [ACCOUNT, USER, HOST, PATH, TOKEN, 'not-a-real-password']) expect(failure.logReason.toLowerCase(), code).not.toContain(secret.toLowerCase());
}

describe('Snowflake connection test failures (decision 75)', () => {
  it('password_sign_in_refused_names_key_pair', async () => {
    await expectFailure(snowflake({ connectError: driverError('Incorrect username or password was specified.', { code: '390100' }) }), 'snowflake_password_sign_in_refused', 'connecting');
    await expectFailure(snowflake({ connectError: driverError('Authentication attempt rejected by the current authentication policy: password is not allowed.', { code: '390197' }) }), 'snowflake_password_sign_in_refused', 'connecting');
    expect(errorCopy('snowflake_password_sign_in_refused')).toMatch(/key pair/);
  });
  it('mfa_required', async () => {
    await expectFailure(snowflake({ connectError: driverError('Multi-factor authentication is required for this account.', { code: '394508' }) }), 'snowflake_mfa_required', 'connecting');
  });
  it('key_pair_refused', async () => {
    await expectFailure(snowflake({ connectError: driverError('JWT token is invalid.', { code: '390144' }) }, [], { authMethod: 'key_pair', privateKey, password: undefined }), 'snowflake_key_pair_refused', 'connecting');
  });
  it('wrong_account_identifier', async () => {
    await expectFailure(snowflake({ connectError: driverError('Request to Snowflake failed.', { code: 401002, response: { statusCode: 403 } }) }), 'snowflake_account_not_found', 'connecting');
    await expectFailure(snowflake({ connectError: driverError(`getaddrinfo ENOTFOUND ${ACCOUNT}.snowflakecomputing.com`, { code: 401001, cause: { code: 'ENOTFOUND' } }) }), 'snowflake_account_not_found', 'connecting');
  });
  it('network_policy_and_role_not_granted', async () => {
    await expectFailure(snowflake({ connectError: driverError('Incoming request with IP/Token 203.0.113.9 is not allowed to access Snowflake.', { code: '390422' }) }), 'snowflake_network_policy_refused', 'connecting');
    await expectFailure(snowflake({ connectError: driverError(`Role 'READER' specified in the connect string is not granted to this user.`, { code: '390189' }) }), 'snowflake_role_not_granted', 'connecting');
  });
  it('warehouse_missing_or_not_allowed', async () => {
    await expectFailure(snowflake({}, [[/CURRENT_WAREHOUSE\(\)/, [{ WAREHOUSE_NAME: null, DATABASE_NAME: 'HARBOR' }]]]), 'snowflake_warehouse_unavailable', 'connecting');
    await expectFailure(snowflake({}, [[/ENABLED_ROLES$/, { error: driverError('No active warehouse selected in the current session.', { code: '000606', sqlState: '57P03' }) }]]), 'snowflake_warehouse_unavailable', 'checking_role');
  });
  it('database_not_visible_to_the_role', async () => {
    await expectFailure(snowflake({}, [[/CURRENT_WAREHOUSE\(\)/, [{ WAREHOUSE_NAME: 'ANALYTICS_WH', DATABASE_NAME: null }]]]), 'snowflake_database_not_visible', 'connecting');
    await expectFailure(snowflake({}, [[/TABLES LIMIT 1$/, { error: driverError(`SQL compilation error: Database 'HARBOR' does not exist or not authorized.`, { code: '002003', sqlState: '02000' }) }]]), 'snowflake_database_not_visible', 'reading_catalog');
  });
  it('network_or_timeout', async () => {
    await expectFailure(snowflake({ connectError: driverError('Network error. Could not reach Snowflake.', { code: 401001, cause: { code: 'ECONNREFUSED' } }) }), 'source_unreachable', 'connecting');
    await expectFailure(snowflake({ connectHang: true }), 'source_timeout', 'connecting');
  });
  it('an_unexpected_failure_names_its_step_and_keeps_no_identifier', async () => {
    await expectFailure(snowflake({ connectError: driverError(`Unexpected failure for ${USER} on ${ACCOUNT}`, { code: '250001' }) }), 'connection_test_failed_connecting', 'connecting');
    await expectFailure(snowflake({}, [[/OBJECT_PRIVILEGES/, { error: driverError(`Odd failure for ${USER}`, { code: '100183', sqlState: 'XX000' }) }]]), 'connection_test_failed_checking_role', 'checking_role');
    await expectFailure(snowflake({}, [[/TABLES LIMIT 1$/, { error: driverError('Odd failure', { code: '100184', sqlState: 'XX000' }) }]]), 'connection_test_failed_reading_catalog', 'reading_catalog');
  });
  it('a_role_that_can_write_is_a_warning_not_an_error', async () => {
    await expect(snowflake({}, [[/CURRENT_ROLE\(\)/, [{ ROLE_NAME: 'ACCOUNTADMIN' }]]]).test()).resolves.toMatchObject({ ok: true, readOnly: false, writeAccess: { reason: 'administrative_role' } });
  });
});

describe('Databricks connection test failures (decision 75)', () => {
  it('token_or_oauth_client_refused', async () => {
    await expectFailure(databricks({ connectError: driverError('Received a response with a bad HTTP status code: 401', { statusCode: 401 }) }), 'databricks_token_refused', 'connecting');
    await expectFailure(databricks({ connectError: driverError('invalid_client', {}) }, [], { authMethod: 'oauth_m2m', token: undefined, clientId: 'client-1', clientSecret: 'not-a-real-secret' }), 'databricks_client_refused', 'connecting');
  });
  it('workspace_host_not_found', async () => {
    await expectFailure(databricks({ connectError: driverError(`request to https://${HOST}${PATH} failed, reason: getaddrinfo ENOTFOUND ${HOST}`, { code: 'ENOTFOUND' }) }), 'databricks_host_not_found', 'connecting');
  });
  it('warehouse_missing_or_not_allowed', async () => {
    await expectFailure(databricks({ sessionError: driverError('Received a response with a bad HTTP status code: 404', { statusCode: 404 }) }), 'databricks_warehouse_not_found', 'connecting');
  });
  it('catalog_not_visible', async () => {
    await expectFailure(databricks({ sessionError: driverError("[NO_SUCH_CATALOG_EXCEPTION] Catalog 'harbor' was not found.", { sqlState: '42704' }) }), 'databricks_catalog_not_found', 'connecting');
    await expectFailure(databricks({}, [[/current_user\(\) AS user_name/, [{ user_name: 'svc', catalog_name: 'main' }]]]), 'databricks_catalog_not_found', 'connecting');
  });
  it('warehouse_still_starting', async () => {
    await expectFailure(databricks({}, [[/current_user\(\) AS user_name/, { error: driverError('Warehouse is starting', { code: 'WAREHOUSE_STARTING' }) }]]), 'source_warehouse_starting', 'connecting');
  });
  it('network_or_timeout', async () => {
    await expectFailure(databricks({ connectError: driverError(`connect ECONNREFUSED ${HOST}`, { code: 'ECONNREFUSED' }) }), 'source_unreachable', 'connecting');
    await expectFailure(databricks({ connectHang: true }), 'source_timeout', 'connecting');
  });
  it('an_unexpected_failure_names_its_step_and_keeps_no_identifier', async () => {
    await expectFailure(databricks({ connectError: driverError(`Odd failure at ${HOST}${PATH} with ${TOKEN}`, {}) }), 'connection_test_failed_connecting', 'connecting');
    await expectFailure(databricks({}, [[/catalog_privileges/, { error: driverError('Odd failure', { sqlState: 'XX000' }) }]]), 'connection_test_failed_checking_role', 'checking_role');
    await expectFailure(databricks({}, [[/^SELECT table_name FROM information_schema\.tables LIMIT 1$/, { error: driverError('Odd failure', { sqlState: 'XX000' }) }]]), 'connection_test_failed_reading_catalog', 'reading_catalog');
  });
  it('a_principal_that_owns_objects_is_a_warning_not_an_error', async () => {
    await expect(databricks({}, [[/^SELECT COUNT\(\*\) AS n FROM information_schema\.schemata /, [{ n: 1 }]]]).test()).resolves.toMatchObject({ ok: true, readOnly: false, writeAccess: { reason: 'owns_objects' } });
  });
});

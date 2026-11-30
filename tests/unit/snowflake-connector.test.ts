/**
 * Provenance (decision 73): the key handling, authentication options, sanitized connection failures, statement timeout
 * and error classification cases are ported from RandomX707/INSYGHT backend/tests/snowflakeConnector.test.js and
 * backend/tests/snowflakeQueryErrors.test.js, main at 56669ee, on 30 Nov 2026. Not ported, because Scale Insyght has no
 * such feature: INSYGHT's allowed_schemas / allowed_objects governance and model-written executeReadOnly (replaced by
 * Controls scope and typed intents, covered in tests/contracts/c7_snowflake_connector_guarded_read_only.test.ts), its
 * per-connection session pool (snowflakeSessionPool.test.js; one session per connector here), the stored-row
 * decryption (prepareConnection; secrets here are sealed by encryptConnectionSecret) and the chat routing in
 * queryDataSnowflake.test.js and snowflakeConnection.test.js.
 */
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { assertSnowflakePrivateKey, classifySnowflakeQueryError, createSnowflakeConnector, inIdSample, snowflakeCredentialProblem, snowflakeIdSampleCondition } from '@scaleinsyght/connectors';
import { catalogHandler, fakeSnowflake } from '../support/fake-snowflake.js';

const PASSPHRASE = 'correct horse battery staple';
const { privateKey: encryptedPem } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: PASSPHRASE }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const { privateKey: plainPem } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const { privateKey: ecPem } = generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const credential = { account: 'myorg-myaccount', warehouse: 'ANALYTICS_WH', database: 'ANALYTICS', role: 'INSYGHT_RO', username: 'svc_reader', authMethod: 'key_pair' as const, privateKey: encryptedPem, passphrase: PASSPHRASE };
const sdkError = (message: string, code: string, sqlState?: string) => Object.assign(new Error(message), { code, ...(sqlState ? { sqlState } : {}) });

describe('Snowflake key handling (ported)', () => {
  it('snowflake_private_keys_are_normalised_or_refused_without_echoing_key_material', () => {
    expect(assertSnowflakePrivateKey(encryptedPem, PASSPHRASE)).toMatch(/BEGIN PRIVATE KEY/);
    expect(assertSnowflakePrivateKey(plainPem, '')).toMatch(/BEGIN PRIVATE KEY/);
    for (const [pem, passphrase] of [[encryptedPem, 'wrong'], [encryptedPem, ''], [ecPem, ''], ['not a key', '']] as const) {
      expect(() => assertSnowflakePrivateKey(pem, passphrase)).toThrow(expect.objectContaining({ code: 'snowflake_key_invalid' }));
      try { assertSnowflakePrivateKey(pem, passphrase); } catch (error) { expect(String((error as Error).message)).not.toMatch(/BEGIN/); }
    }
  });

  it('snowflake_credentials_are_checked_before_they_are_stored', () => {
    expect(snowflakeCredentialProblem(credential)).toBeNull();
    expect(snowflakeCredentialProblem({ ...credential, authMethod: 'password', privateKey: '', password: 'pw' })).toBeNull();
    expect(snowflakeCredentialProblem({ ...credential, passphrase: 'wrong' })).toBe('snowflake_key_invalid');
    expect(snowflakeCredentialProblem({ ...credential, privateKey: ecPem, passphrase: '' })).toBe('snowflake_key_invalid');
    for (const broken of [{ warehouse: 'WH; DROP' }, { database: 'a"b' }, { role: "R'" }, { account: 'x y' }, { username: '' }, { authMethod: 'oauth' }])
      expect(snowflakeCredentialProblem({ ...credential, ...broken } as never), JSON.stringify(broken)).toBe('snowflake_credentials_invalid');
  });
});

describe('Snowflake sessions (ported)', () => {
  it('snowflake_key_pair_auth_sends_no_password_and_applies_the_time_limit', async () => {
    const sdk = fakeSnowflake(catalogHandler());
    await createSnowflakeConnector({ ...credential, statementTimeoutMs: 45_000, sdk }).test();
    expect(sdk.record.options).toMatchObject({ authenticator: 'SNOWFLAKE_JWT', account: 'myorg-myaccount', warehouse: 'ANALYTICS_WH', role: 'INSYGHT_RO', database: 'ANALYTICS' });
    expect(String(sdk.record.options!.privateKey)).toMatch(/BEGIN PRIVATE KEY/);
    expect(sdk.record.options).not.toHaveProperty('password');
    const sql = sdk.record.statements.map((item) => item.sqlText);
    expect(sql).toContain('ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = 45');
    expect(sql.some((item) => /ROWS_PER_RESULTSET/.test(item))).toBe(false);
  });

  it('snowflake_password_auth_sends_no_key', async () => {
    const sdk = fakeSnowflake(catalogHandler());
    await createSnowflakeConnector({ ...credential, authMethod: 'password', privateKey: '', passphrase: '', password: 'secret-pw', sdk }).test();
    expect(sdk.record.options).toMatchObject({ authenticator: 'SNOWFLAKE', password: 'secret-pw' });
    expect(sdk.record.options).not.toHaveProperty('privateKey');
  });

  it('snowflake_login_failures_are_reduced_to_a_code_without_account_or_key_text', async () => {
    const sdk = fakeSnowflake(catalogHandler(), { connectError: sdkError(`JWT token is invalid for account myorg-myaccount key ${plainPem.slice(0, 30)}`, '390144') });
    // Decision 75: the specific reason, and a log cause without the account or any key text.
    await expect(createSnowflakeConnector({ ...credential, sdk }).test()).rejects.toSatisfy((error: Error & { logReason?: string }) => error.message === 'snowflake_key_pair_refused' && !/myorg|BEGIN|PRIVATE/i.test(`${error.message} ${error.logReason}`));
    const unreachable = fakeSnowflake(catalogHandler(), { connectError: sdkError('Request to Snowflake failed.', '401002') });
    await expect(createSnowflakeConnector({ ...credential, sdk: unreachable }).test()).rejects.toThrow('source_unreachable');
  });

  it('snowflake_a_hung_statement_is_cancelled_at_the_deadline', async () => {
    const sdk = fakeSnowflake(catalogHandler([[/ENABLED_ROLES/, 'hang']]));
    const started = Date.now();
    await expect(createSnowflakeConnector({ ...credential, statementTimeoutMs: 200, sdk }).test()).rejects.toMatchObject({ message: 'source_timeout', step: 'checking_role' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(sdk.record.cancelled).toBe(1);
    expect(sdk.record.destroyed).toBe(1);
  });
});

describe('Snowflake query errors (ported)', () => {
  it('snowflake_compile_and_runtime_errors_are_query_errors_with_sanitized_reasons', () => {
    const compile = classifySnowflakeQueryError(sdkError("SQL compilation error:\nerror line 1 at position 14\ninvalid identifier 'SERVICE_DATE'", '000904', '42000'), 30_000) as Error & { code: string; kind: string; reason: string; retryable: boolean };
    expect(compile).toMatchObject({ code: 'snowflake_query_failed', kind: 'compile', retryable: true });
    expect(compile.reason).toMatch(/invalid identifier 'SERVICE_DATE'/);
    expect(compile.message).not.toMatch(/credentials|^SQL compilation error|\n/i);
    expect(classifySnowflakeQueryError(sdkError("Numeric value 'N/A' is not recognized", '100038', '22018'), 30_000)).toMatchObject({ code: 'snowflake_query_failed', kind: 'runtime' });
    const leaky = classifySnowflakeQueryError(sdkError('SQL compilation error: Object X does not exist (qid 01b2c3d4-0000-1111-2222-333344445555) at /app/secret.js:10:5 on acct.snowflakecomputing.com', '002003', '42S02'), 30_000) as Error & { reason: string };
    expect(`${leaky.message} ${leaky.reason}`).not.toMatch(/01b2c3d4|secret\.js|snowflakecomputing/);
  });

  it('snowflake_connection_errors_keep_the_credentials_message_and_timeouts_are_their_own_class', () => {
    for (const error of [sdkError('Incorrect username or password was specified.', '390100'), sdkError('JWT token is invalid.', '390144'), sdkError('Request to Snowflake failed.', '401002'), Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), sdkError('Session no longer exists.', '390111')])
      expect(classifySnowflakeQueryError(error, 30_000)).toMatchObject({ code: 'snowflake_connection_failed', message: expect.stringMatching(/Verify the account, credentials, warehouse, role and grants/) });
    expect(classifySnowflakeQueryError(new Error('statement timeout'), 45_000)).toMatchObject({ code: 'snowflake_query_timeout', retryable: false, message: expect.stringMatching(/45-second limit/) });
    expect(classifySnowflakeQueryError(sdkError('Statement reached its statement or warehouse timeout', '000630'), 1_000)).toMatchObject({ code: 'snowflake_query_timeout' });
  });
});

describe('Snowflake ID sample (decision 61)', () => {
  it('snowflake_id_sample_condition_states_the_same_rule_as_the_code', () => {
    const condition = snowflakeIdSampleCondition('V');
    expect(condition).toBe("(CASE WHEN V = '0' THEN TRUE WHEN REGEXP_LIKE(V, '^[1-9][0-9]{0,17}$') THEN MOD(CAST(V AS NUMBER(38,0)), 16) = 0 ELSE LEFT(MD5(V), 1) = '0' END)");
    expect(['0', '16', '32'].every(inIdSample)).toBe(true);
    expect(inIdSample('17')).toBe(false);
  });
});

/**
 * Provenance (CLAUDE.md non-negotiable 2 and section 9: connectors are "refactor"; decision 73)
 *   Source: RandomX707/INSYGHT backend/connectors/snowflakeConnector.js, main at 56669ee. Copied 30 Nov 2026, read only.
 *   Kept from the source: key-pair (default) and password authentication with the private key parsed and re-exported as
 *   unencrypted PKCS#8 before the driver sees it (assertPrivateKey); the connect deadline that destroys a half-open
 *   session; the client deadline that cancels a running statement server-side, on top of the session's
 *   STATEMENT_TIMEOUT_IN_SECONDS; the session QUERY_TAG; the driver's log turned off; the deny list of server features
 *   that read outside the allowlist; error classification (connection, compile, runtime, timeout) with sanitized reasons
 *   that never carry the account, host, user, query ids or key material; every statement checked by the SQL guard.
 *   Changed: TypeScript; one session per connector instance instead of INSYGHT's per-connection pool (a connector lives
 *   for one profile job or one cached analytic connection); INSYGHT's allowed_schemas / allowed_objects governance is
 *   replaced by Scale Insyght's Controls scope (objectScope / columnScope) and the discovered catalog, which becomes the
 *   guard's allowlist; identifiers are taken from the catalog and double-quoted (case-exact), never written by a model,
 *   so the source's "no quoted identifiers" rule (aimed at model-written SQL) does not apply; the guard checks each
 *   statement with its bind markers (?) replaced by a string literal, because node-sql-parser 4.18 cannot parse
 *   Snowflake bind markers, and the original text runs with the binds. New: the ReadOnlyConnector contract (catalog
 *   harvest, profiling with samples, K11 change signatures, view and routine definitions, declared keys, ID values for
 *   fingerprints, typed query intents), the cross-source join reader (readJoinInput, added with #92) and the nightly warehouse
 *   check (decision 73).
 *
 * Decision-13 security and licence review (30 Nov 2026)
 *   - Module: first-party INSYGHT code. No secret is logged or returned; errors are reduced to codes and sanitized
 *     reasons. No write path exists: the guard allows SELECT only, and the only other statements are the constants in
 *     UNGUARDED_STATEMENTS (session settings and two metadata commands), pinned by a contract test. test() refuses
 *     administrative roles and any role holding write or ownership privileges in the database. No action credential is
 *     ever loaded (non-negotiable 3).
 *   - Driver: snowflake-sdk 3.4.1 (Apache-2.0, released 26 Oct 2026, the version INSYGHT pins), pinned exactly. It writes
 *     snowflake.log to the working directory unless configured, so the log level is set to OFF before first use. It pulls
 *     in cloud storage SDKs (AWS, Azure, Google) for stage file transfer and `open` for browser single sign-on; neither
 *     path is used here (no PUT/GET, authenticators SNOWFLAKE_JWT and SNOWFLAKE only). All its dependencies are
 *     permissively licensed (Apache-2.0, MIT, BSD, ISC).
 *   - Cost: every statement runs on the client's warehouse and uses its credits; Controls says so. A nightly run does not
 *     resume a suspended warehouse unless Controls allows it (decision 73).
 */
import { createHash, createPrivateKey } from 'node:crypto';
import { createRequire } from 'node:module';
import { guardSql, mapOutsideQuoted, maskQuoted, parseableName, parseableQuoted } from '@scaleinsyght/sql-guard';
import { classifyColumn } from '@scaleinsyght/classification';
import { columnScope, objectScope } from './scope.js';
import { CATALOG_ROW_LIMIT, sourceTimeouts, withSourceDeadline, type SourceTimeoutOptions } from './limits.js';
import { inIdSample, snowflakeIdSampleCondition } from './id-sample.js';
import { compileJoinProjection, decodeHexProjection, projectionGroup, type JoinProjection } from './join-source.js';
import { DEFAULT_SAMPLING, SENSITIVITY_MIN_VALUES, SENSITIVITY_VALUES, type SamplingLimits, catalogEstimate, samplePercent } from './sampling.js';
import { connectionTestFailure, type ConnectionTestFailure, type ConnectionTestResult, type ConnectionTestStep, type WriteAccessReason } from './test-result.js';
import { UNMEASURED, type ColumnStatistics, type ConnectorScope, type DiscoveredObject, type DiscoveryResult, type ObjectOrigin, type ObjectProfile, type ReadOnlyConnector, type Routine } from './index.js';

/** The parts of snowflake-sdk this connector uses (the package ships no type declarations). */
export type SnowflakeStatement = { cancel(callback?: (error?: unknown) => void): void };
export type SnowflakeSession = {
  connect(callback: (error: unknown, connection?: unknown) => void): void;
  execute(options: { sqlText: string; binds?: unknown[]; complete: (error: unknown, statement: SnowflakeStatement, rows?: Array<Record<string, unknown>>) => void }): SnowflakeStatement;
  destroy(callback: (error?: unknown) => void): void;
};
export type SnowflakeSdk = { createConnection(options: Record<string, unknown>): SnowflakeSession; configure?(options: { logLevel: string }): void };

export type SnowflakeCredential = {
  account: string; warehouse: string; database: string; role?: string | null; username: string;
  authMethod: 'key_pair' | 'password'; privateKey?: string; passphrase?: string; password?: string;
};

/** Unquoted Snowflake identifiers (warehouse, database, role): nothing to escape, case-insensitive. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]{0,254}$/;
/** Account identifier: orgname-accountname, or a locator with region and cloud (xy12345.eu-west-1.aws). */
const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const QUERY_TAG = 'scaleinsyght';
// Snowflake offers no read-only session, so the guard's SELECT-only AST check is backed by this deny list for server-side
// features that read outside the allowlist (from the source). Data statements also never read INFORMATION_SCHEMA.
const DENIED_SQL = /\b(system\$\w+|result_scan|get_ddl|get_presigned_url|query_history|account_usage|copy\s+into)\b/i;
const DENIED_IN_DATA = /\binformation_schema\b/i;
const CONNECTION_CODE = /^(390\d{3}|250\d{3}|40\d{4})$/;
const STATEMENT_TIMEOUT_CODE = '000630';
const ADMIN_ROLES = ['ACCOUNTADMIN', 'ORGADMIN', 'SECURITYADMIN', 'SYSADMIN', 'USERADMIN'];
const WRITE_PRIVILEGES = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'OWNERSHIP', 'CREATE TABLE', 'CREATE VIEW', 'CREATE SCHEMA', 'MODIFY'];
const TEXT_TYPES = new Set(['TEXT']);
const MEASURABLE = new Set(['TEXT', 'NUMBER', 'FLOAT', 'BOOLEAN', 'DATE', 'TIMESTAMP_NTZ', 'TIMESTAMP_LTZ', 'TIMESTAMP_TZ']);

/**
 * The only statements sent without the SQL guard (decision 73): constant session settings and two metadata commands
 * Snowflake offers no SELECT form for. Anything else must pass guardSql first; a contract test sends every connector
 * method through a recording driver and checks each statement against this list or the guard.
 */
export const UNGUARDED_STATEMENTS: readonly RegExp[] = [
  /^ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = \d{1,6}$/,
  /^ALTER SESSION SET QUERY_TAG = 'scaleinsyght'$/,
  /^SHOW WAREHOUSES LIKE '[A-Za-z_][A-Za-z0-9_$]{0,254}'$/,
  /^SHOW IMPORTED KEYS IN DATABASE$/,
];

const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
const keyFor = (name: string) => createHash('sha256').update(`snowflake\0${name}`).digest('hex');
const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
const number = (value: unknown) => (value === null || value === undefined || value === '' ? null : Number(value));
const epochSeconds = (value: unknown) => { if (value === null || value === undefined) return null; const time = value instanceof Date ? value.getTime() : Date.parse(String(value)); return Number.isFinite(time) ? Math.floor(time / 1000) : null; };

function typedError(code: string, message = code, extra: Record<string, unknown> = {}) { return Object.assign(new Error(message), { code, ...extra }); }

export function sanitizeReason(message: unknown): string {
  return String(message || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/^\s*SQL compilation error:\s*/i, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[id]')
    .replace(/[A-Za-z0-9._-]+\.snowflakecomputing\.com/gi, '[host]')
    .replace(/\bat\s+\S+:\d+(?::\d+)?/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

export function sanitizeConnectionError() {
  return typedError('snowflake_connection_failed', 'Snowflake connection or query failed. Verify the account, credentials, warehouse, role and grants.');
}

function isStatementError(error: unknown): boolean {
  const failure = error as { code?: unknown; sqlState?: unknown } | null;
  if (!failure || failure.code === 'snowflake_query_denied') return false;
  const code = String(failure.code ?? '');
  if (CONNECTION_CODE.test(code)) return false;
  return Boolean(failure.sqlState) || /^\d{6}$/.test(code);
}

/** An error from running a statement: a typed query error (compile, runtime, timeout) or the generic connection error. */
export function classifyQueryError(error: unknown, timeoutMs: number) {
  const failure = error as { message?: unknown; code?: unknown; sqlState?: unknown } | null;
  const message = String(failure?.message || '');
  if (/^(statement timeout|source_query_timeout)$/i.test(message) || String(failure?.code) === STATEMENT_TIMEOUT_CODE) {
    const seconds = Math.ceil(timeoutMs / 1000);
    return typedError('snowflake_query_timeout', `The query ran longer than the ${seconds}-second limit and was stopped.`, { kind: 'timeout', retryable: false, reason: `it ran longer than ${seconds} seconds and was stopped` });
  }
  if (!isStatementError(error)) return sanitizeConnectionError();
  const kind = /^\s*SQL compilation error/i.test(message) || /^42/.test(String(failure?.sqlState || '')) ? 'compile' : 'runtime';
  const reason = sanitizeReason(message) || (kind === 'compile' ? 'the SQL could not be compiled' : 'the SQL failed while running');
  return typedError('snowflake_query_failed', `Snowflake could not run the query: ${reason}`, { kind, reason, retryable: true });
}

/** Profiling and discovery speak in the platform's source codes (bug 6): a code, never a driver message. The driver's
 *  error stays on `cause` (never serialized) so a connection test can say exactly what went wrong. */
function sourceError(error: unknown): Error {
  const failure = error as { message?: unknown; code?: unknown } | null;
  const code = String(failure?.code ?? '');
  const message = String(failure?.message ?? '');
  const typed = (value: string, name = value) => Object.defineProperty(typedError(value === 'source_query_timeout' ? 'SOURCE_QUERY_TIMEOUT' : name, value), 'cause', { value: error, enumerable: false });
  if (/^(source_|snowflake_)[a-z_]+$/.test(message)) return error as Error;
  if (message === 'statement timeout' || code === STATEMENT_TIMEOUT_CODE) return typed('source_query_timeout');
  if (['390100', '390144', '390318', '390422'].includes(code)) return typed('source_login_failed');
  if (CONNECTION_CODE.test(code) || message === 'connect timeout') return typed('source_unreachable');
  if (code === '002003') return typed('source_object_missing');
  if (code === '003001') return typed('source_permission_denied');
  if (isStatementError(error)) return typed('source_object_unreadable');
  return typed('source_unreachable');
}

const NETWORK_CODES = ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EAI_AGAIN', 'EPIPE', 'ECONNABORTED'];
const TIMEOUT_CODES = ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNABORTED_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT'];

/**
 * A connection test failure in plain terms (decision 75). The person sees one specific reason; anything unexpected names
 * the step that failed, and its sanitized cause goes to the server log. Codes from snowflake-sdk 3.4.1: 390100
 * (incorrect user name or password), 390144 (key pair JWT refused), 390422 (network policy), 390189 (role not granted),
 * 401001 (could not reach Snowflake; the network cause is on `cause`), 401002 and 401003 (HTTP failure or an unreadable
 * response; 403 and 404 mean the account does not exist), 000606 (no warehouse in the session), 002003 (object does not exist or not authorized), 90105 (no
 * current database). MFA and authentication-policy refusals are recognised by their message as well as their code range.
 */
export function classifyTestFailure(error: unknown, step: ConnectionTestStep, credential: Pick<SnowflakeCredential, 'account' | 'username' | 'authMethod'> & Partial<Pick<SnowflakeCredential, 'password' | 'passphrase'>>): ConnectionTestFailure {
  const outer = error as { message?: unknown; cause?: unknown } | null;
  const raw = (outer?.cause && /^(source_|SOURCE_)/.test(String((outer as { code?: unknown }).code ?? outer.message ?? '')) ? outer.cause : error) as
    { message?: unknown; code?: unknown; sqlState?: unknown; response?: { statusCode?: unknown }; cause?: { code?: unknown; message?: unknown } } | null;
  const message = String(raw?.message ?? '');
  const code = String(raw?.code ?? '');
  const network = String(raw?.cause?.code ?? (raw as { errno?: unknown } | null)?.errno ?? '');
  const status = Number(raw?.response?.statusCode ?? 0);
  // Key material first (a PEM fragment may be cut off), then the configured secrets and identifiers, in any case.
  const withoutKeys = message.replace(/-----BEGIN[\s\S]*?(?:-----END[^-]*-----|$)/g, '[key]');
  let logReason = sanitizeReason(`${code ? `${code} ` : ''}${network ? `${network} ` : ''}${status ? `HTTP ${status} ` : ''}${withoutKeys}`);
  for (const secret of [credential.password, credential.passphrase, credential.account, credential.username]) if (secret) logReason = logReason.replace(new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[redacted]');
  const fail = (value: string) => connectionTestFailure(value, step, logReason);
  if (/^snowflake_(key_invalid|credentials_invalid|query_denied)$/.test(code)) return fail(code);
  if (message === 'connect timeout' || message === 'statement timeout' || code === STATEMENT_TIMEOUT_CODE || TIMEOUT_CODES.includes(network)) return fail('source_timeout');
  if (/multi-?factor|\bMFA\b|\bDuo\b|passcode/i.test(message) || /^394\d{3}$/.test(code)) return fail('snowflake_mfa_required');
  if (/authentication polic|password.{0,60}(not allowed|disabled|blocked|not permitted)|single-factor/i.test(message)) return fail('snowflake_password_sign_in_refused');
  if (code === '390422' || /network policy|IP .{0,60}not allowed/i.test(message)) return fail('snowflake_network_policy_refused');
  if (code === '390189' || /role .{0,80}(is not granted|not authorized|does not exist)/i.test(message)) return fail('snowflake_role_not_granted');
  if (code === '390100') return fail(credential.authMethod === 'password' ? 'snowflake_password_sign_in_refused' : 'snowflake_key_pair_refused');
  if (code === '390144' || /JWT token is invalid/i.test(message)) return fail('snowflake_key_pair_refused');
  if (code === '401001' && network === 'ENOTFOUND') return fail('snowflake_account_not_found');
  if (code === '401002' && (status === 403 || status === 404)) return fail('snowflake_account_not_found');
  if (['401001', '401002', '401003'].includes(code) || NETWORK_CODES.includes(network) || NETWORK_CODES.includes(code)) return fail('source_unreachable');
  if (code === '000606' || /warehouse.{0,80}(does not exist|not authorized)|no active warehouse/i.test(message)) return fail('snowflake_warehouse_unavailable');
  if (code === '90105' || /database.{0,80}(does not exist|not authorized)|does not have a current database/i.test(message)) return fail('snowflake_database_not_visible');
  return fail(`connection_test_failed_${step}`);
}

/** Parses (and, if needed, decrypts) the PEM and re-exports it as unencrypted PKCS#8. Never includes key material in errors. */
export function assertPrivateKey(pem: string, passphrase?: string): string {
  let keyObject;
  try { keyObject = createPrivateKey({ key: pem, passphrase: passphrase || undefined }); }
  catch { throw typedError('snowflake_key_invalid', 'The Snowflake private key could not be read. Check the PEM and its passphrase.'); }
  if (keyObject.asymmetricKeyType !== 'rsa' || (keyObject.asymmetricKeyDetails?.modulusLength || 0) < 2048) {
    throw typedError('snowflake_key_invalid', 'Snowflake key-pair authentication requires an RSA key of at least 2048 bits.');
  }
  return keyObject.export({ type: 'pkcs8', format: 'pem' }).toString();
}

/** Checks a credential before it is stored. Returns an error code, or null when it is usable. */
export function snowflakeCredentialProblem(input: Partial<SnowflakeCredential> | undefined): string | null {
  if (!input || typeof input.account !== 'string' || !ACCOUNT.test(input.account)) return 'snowflake_credentials_invalid';
  for (const value of [input.warehouse, input.database]) if (typeof value !== 'string' || !IDENTIFIER.test(value)) return 'snowflake_credentials_invalid';
  if (input.role !== undefined && input.role !== null && input.role !== '' && (typeof input.role !== 'string' || !IDENTIFIER.test(input.role))) return 'snowflake_credentials_invalid';
  if (typeof input.username !== 'string' || input.username.length < 1 || input.username.length > 255) return 'snowflake_credentials_invalid';
  if (input.authMethod === 'password') return typeof input.password === 'string' && input.password.length > 0 && input.password.length <= 1024 ? null : 'snowflake_credentials_invalid';
  if (input.authMethod !== 'key_pair' || typeof input.privateKey !== 'string' || input.privateKey.length > 16_384) return 'snowflake_credentials_invalid';
  try { assertPrivateKey(input.privateKey, input.passphrase); } catch { return 'snowflake_key_invalid'; }
  return null;
}

export function buildConnectionOptions(credential: SnowflakeCredential): Record<string, unknown> {
  const options: Record<string, unknown> = {
    account: credential.account, username: credential.username, warehouse: credential.warehouse, database: credential.database,
    application: 'ScaleInsyght', clientSessionKeepAlive: false,
  };
  if (credential.role) options.role = credential.role;
  if (credential.authMethod === 'password') { options.authenticator = 'SNOWFLAKE'; options.password = credential.password; }
  else { options.authenticator = 'SNOWFLAKE_JWT'; options.privateKey = assertPrivateKey(credential.privateKey ?? '', credential.passphrase); }
  return options;
}

let configuredSdk: SnowflakeSdk | null = null;
function loadSdk(): SnowflakeSdk {
  if (configuredSdk) return configuredSdk;
  const sdk = createRequire(import.meta.url)('snowflake-sdk') as SnowflakeSdk;
  // The SDK writes snowflake.log to the working directory by default.
  sdk.configure?.({ logLevel: 'OFF' });
  configuredSdk = sdk;
  return sdk;
}

type Table = { schema: string; name: string; type: 'table' | 'view'; rowCount: number | null; owner: string | null; created: number | null };
type Column = { name: string; dataType: string; isNullable: boolean; comment: string | null };
type Statement = { sql: string; binds?: unknown[]; allow: string[]; data: boolean };

export type SnowflakeConnectorInput = SnowflakeCredential & SourceTimeoutOptions & {
  id?: string; name?: string; maxRows?: number; maxCatalogRows?: number; sampling?: Partial<SamplingLimits>; sdk?: SnowflakeSdk;
};

export class SnowflakeConnector implements ReadOnlyConnector {
  readonly type = 'snowflake' as const;
  readonly modelRequests = 0;
  readonly id: string;
  readonly name: string;
  private readonly credential: SnowflakeCredential;
  private readonly timeouts: ReturnType<typeof sourceTimeouts>;
  private readonly maxRows: number;
  private readonly maxCatalogRows: number;
  private readonly limits: SamplingLimits;
  private readonly sdk: SnowflakeSdk | undefined;
  private session: Promise<SnowflakeSession> | null = null;
  private readonly tables = new Map<string, Table>();
  private readonly columnsByTable = new Map<string, Column[]>();
  private readonly seen = new Map<string, string>();

  constructor(input: SnowflakeConnectorInput) {
    const problem = snowflakeCredentialProblem(input);
    if (problem === 'snowflake_credentials_invalid') throw typedError(problem);
    this.credential = { account: input.account, warehouse: input.warehouse, database: input.database, role: input.role ?? null, username: input.username, authMethod: input.authMethod, ...(input.privateKey !== undefined ? { privateKey: input.privateKey } : {}), ...(input.passphrase !== undefined ? { passphrase: input.passphrase } : {}), ...(input.password !== undefined ? { password: input.password } : {}) };
    this.timeouts = sourceTimeouts(input);
    this.maxRows = input.maxRows ?? 1_000;
    this.maxCatalogRows = input.maxCatalogRows ?? CATALOG_ROW_LIMIT;
    if (!Number.isSafeInteger(this.maxRows) || this.maxRows < 1) throw new Error('snowflake_row_limit_invalid');
    if (!Number.isSafeInteger(this.maxCatalogRows) || this.maxCatalogRows < 1) throw new Error('snowflake_catalog_limit_invalid');
    this.limits = { ...DEFAULT_SAMPLING, ...input.sampling };
    this.sdk = input.sdk;
    this.id = input.id ?? 'snowflake-source';
    this.name = input.name ?? 'Snowflake source';
  }

  /** Runs one statement on the session with the client deadline; a timeout cancels it server-side. */
  private sendOn(session: SnowflakeSession, sqlText: string, binds?: unknown[]): Promise<Array<Record<string, unknown>>> {
    let statement: SnowflakeStatement | undefined;
    const running = new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      statement = session.execute({ sqlText, ...(binds?.length ? { binds } : {}), complete: (error, _statement, rows) => (error ? reject(error) : resolve(rows ?? [])) });
    });
    return withSourceDeadline(running, this.timeouts.query, 'statement timeout', () => statement?.cancel(() => undefined));
  }

  private open(): Promise<SnowflakeSession> {
    if (this.session) return this.session;
    const opening = (async () => {
      const sdk = this.sdk ?? loadSdk();
      const session = sdk.createConnection(buildConnectionOptions(this.credential));
      const connected = new Promise<void>((resolve, reject) => session.connect((error) => (error ? reject(error) : resolve())));
      try {
        await withSourceDeadline(connected, this.timeouts.connect, 'connect timeout', () => session.destroy(() => undefined));
        await this.sendOn(session, `ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = ${Math.ceil(this.timeouts.query / 1000)}`);
        await this.sendOn(session, `ALTER SESSION SET QUERY_TAG = '${QUERY_TAG}'`);
      } catch (error) {
        session.destroy(() => undefined);
        throw error;
      }
      return session;
    })();
    this.session = opening;
    opening.catch(() => { if (this.session === opening) this.session = null; });
    return opening;
  }

  /** The guard's check (decision 73). Bind markers become a literal for parsing only; the original text runs. */
  private check(statement: Statement): void {
    const binds = statement.binds ?? [];
    // Decision 100: markers and comments are looked for around quoted names and values only ("intraop?" is a name).
    const code = maskQuoted(statement.sql, 'snowflake');
    if ((code.match(/\?/g) ?? []).length !== binds.length) throw typedError('snowflake_query_denied', 'Bind markers and values do not match.');
    if (/--|\/\*|\/\//.test(code)) throw typedError('snowflake_query_denied', 'SQL comments are not permitted in Snowflake statements.');
    if (DENIED_SQL.test(statement.sql) || (statement.data && DENIED_IN_DATA.test(statement.sql))) throw typedError('snowflake_query_denied', 'This Snowflake feature is not approved.');
    const limit = this.maxCatalogRows + 1;
    const checked = guardSql(parseableQuoted(mapOutsideQuoted(statement.sql, 'snowflake', (part) => part.replace(/\?/g, "'bind'")), 'snowflake'), statement.allow.map((name) => parseableName(name, 'snowflake')), 'snowflake', { requireAllowlist: statement.allow.length > 0, defaultLimit: limit, maxLimit: limit });
    if (!checked.safe) throw typedError('snowflake_query_denied', checked.error);
  }

  private async run(statement: Statement): Promise<Array<Record<string, unknown>>> {
    this.check(statement);
    return this.send(statement.sql, statement.binds);
  }

  /** Sends a statement that passed the guard, or one of UNGUARDED_STATEMENTS. */
  private async send(sql: string, binds?: unknown[]): Promise<Array<Record<string, unknown>>> {
    let session: SnowflakeSession;
    try { session = await this.open(); } catch (error) { throw sourceError(error); }
    try { return await this.sendOn(session, sql, binds); }
    catch (error) {
      // After a timeout or a connection-class failure the session state is unknown: discard it.
      if (!isStatementError(error) || String((error as { code?: unknown }).code) === STATEMENT_TIMEOUT_CODE) { this.session = null; session.destroy(() => undefined); }
      throw sourceError(error);
    }
  }

  private constant(sql: string): Promise<Array<Record<string, unknown>>> {
    if (!UNGUARDED_STATEMENTS.some((pattern) => pattern.test(sql))) throw typedError('snowflake_query_denied', 'Statement is not on the constant list.');
    return this.send(sql);
  }

  /**
   * Connecting, then the session's warehouse and database, then the role, then one catalog read. A role that can write,
   * own or administer is a warning the person can accept (decision 75), never a refusal; nothing here runs outside the
   * SQL guard except the constant session settings. Each failure is classified by step (classifyTestFailure).
   */
  async test(): Promise<ConnectionTestResult> {
    const step = async <T>(name: ConnectionTestStep, work: () => Promise<T>): Promise<T> => {
      try { return await work(); } catch (error) { throw classifyTestFailure(error, name, this.credential); }
    };
    const context = await step('connecting', async () => {
      await this.open();
      return (await this.run({ sql: 'SELECT CURRENT_WAREHOUSE() AS WAREHOUSE_NAME, CURRENT_DATABASE() AS DATABASE_NAME', allow: [], data: false }))[0];
    });
    // Snowflake signs in even when the warehouse or database is missing or not granted; the session then has none.
    if (!context?.WAREHOUSE_NAME) throw connectionTestFailure('snowflake_warehouse_unavailable', 'connecting', 'the session has no current warehouse');
    if (!context?.DATABASE_NAME) throw connectionTestFailure('snowflake_database_not_visible', 'connecting', 'the session has no current database');
    const reason = await step('checking_role', async (): Promise<WriteAccessReason | null> => {
      const roles = (await this.run({ sql: 'SELECT ROLE_NAME FROM INFORMATION_SCHEMA.ENABLED_ROLES', allow: ['information_schema.enabled_roles'], data: false })).map((row) => String(row.ROLE_NAME ?? '').toUpperCase());
      const current = (await this.run({ sql: 'SELECT CURRENT_ROLE() AS ROLE_NAME', allow: [], data: false }))[0]?.ROLE_NAME;
      if ([...roles, String(current ?? '').toUpperCase()].some((role) => ADMIN_ROLES.includes(role))) return 'administrative_role';
      const list = WRITE_PRIVILEGES.map(() => '?').join(', ');
      const writes = await this.run({ sql: `SELECT COUNT(*) AS N FROM INFORMATION_SCHEMA.OBJECT_PRIVILEGES WHERE PRIVILEGE_TYPE IN (${list}) AND GRANTEE IN (SELECT ROLE_NAME FROM INFORMATION_SCHEMA.ENABLED_ROLES)`, binds: WRITE_PRIVILEGES, allow: ['information_schema.object_privileges', 'information_schema.enabled_roles'], data: false });
      const tableWrites = await this.run({ sql: `SELECT COUNT(*) AS N FROM INFORMATION_SCHEMA.TABLE_PRIVILEGES WHERE PRIVILEGE_TYPE IN (${list}) AND GRANTEE IN (SELECT ROLE_NAME FROM INFORMATION_SCHEMA.ENABLED_ROLES)`, binds: WRITE_PRIVILEGES, allow: ['information_schema.table_privileges', 'information_schema.enabled_roles'], data: false });
      return Number(writes[0]?.N ?? 0) !== 0 || Number(tableWrites[0]?.N ?? 0) !== 0 ? 'write_privileges' : null;
    });
    await step('reading_catalog', () => this.run({ sql: 'SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES LIMIT 1', allow: ['information_schema.tables'], data: false }));
    return reason ? { ok: true, capabilities: ['discover', 'profile'], readOnly: false, writeAccess: { reason } } : { ok: true, capabilities: ['discover', 'profile'], readOnly: true };
  }

  /** Decision 73: is the connection's warehouse suspended? Metadata only; it never resumes the warehouse. */
  async warehouseSuspended(): Promise<boolean> {
    const rows = await this.constant(`SHOW WAREHOUSES LIKE '${this.credential.warehouse}'`);
    const found = rows.find((row) => String(row.name ?? '').toUpperCase() === this.credential.warehouse.toUpperCase());
    return ['SUSPENDED', 'SUSPENDING'].includes(String(found?.state ?? '').toUpperCase());
  }

  private async catalog(): Promise<void> {
    const limit = this.maxCatalogRows + 1;
    const tables = await this.run({ sql: `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, ROW_COUNT, TABLE_OWNER, CREATED FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA <> 'INFORMATION_SCHEMA' ORDER BY TABLE_SCHEMA, TABLE_NAME LIMIT ${limit}`, allow: ['information_schema.tables'], data: false });
    if (tables.length > this.maxCatalogRows) throw new Error('snowflake_connector_result_limit_exceeded');
    const columns = await this.run({ sql: `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE, "COMMENT" FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA <> 'INFORMATION_SCHEMA' ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION LIMIT ${limit}`, allow: ['information_schema.columns'], data: false });
    if (columns.length > this.maxCatalogRows) throw new Error('snowflake_connector_result_limit_exceeded');
    this.tables.clear(); this.columnsByTable.clear();
    for (const row of tables) {
      const qualifiedName = `${String(row.TABLE_SCHEMA)}.${String(row.TABLE_NAME)}`;
      this.tables.set(qualifiedName, { schema: String(row.TABLE_SCHEMA), name: String(row.TABLE_NAME), type: /VIEW/i.test(String(row.TABLE_TYPE)) ? 'view' : 'table',
        rowCount: catalogEstimate(number(row.ROW_COUNT)), owner: text(row.TABLE_OWNER), created: epochSeconds(row.CREATED) });
    }
    for (const row of columns) {
      const qualifiedName = `${String(row.TABLE_SCHEMA)}.${String(row.TABLE_NAME)}`;
      if (!this.tables.has(qualifiedName)) continue;
      this.columnsByTable.set(qualifiedName, [...(this.columnsByTable.get(qualifiedName) ?? []), { name: String(row.COLUMN_NAME), dataType: String(row.DATA_TYPE).toUpperCase(), isNullable: String(row.IS_NULLABLE).toUpperCase() === 'YES', comment: text(row.COMMENT) }]);
    }
  }

  async discover(input: { mode: 'profile' | 'nightly'; scope?: ConnectorScope; known?: ReadonlyMap<string, string> }): Promise<DiscoveryResult> {
    // Decision 73: catalog reads need a running warehouse, so a nightly run checks first and stops before any of them.
    if (input.mode === 'nightly' && !input.scope?.policy?.resumeWarehouseForNightly && await this.warehouseSuspended()) throw new Error('source_warehouse_suspended');
    await this.catalog();
    const result: DiscoveryResult = { objects: [], listOnlyObjects: [], excludedObjects: [], inaccessibleObjects: [], coverage: { listed: 0, accessible: 0, inaccessible: 0 }, unchanged: 0, unchangedObjects: [], signatures: {} };
    for (const [qualifiedName, table] of this.tables) {
      result.coverage.listed++;
      const mode = objectScope(input.scope, qualifiedName, table.type);
      if (mode === 'exclude') { result.excludedObjects.push({ qualifiedName, type: table.type }); continue; }
      if (mode === 'list_only') { result.listOnlyObjects.push({ qualifiedName, type: table.type }); continue; }
      result.coverage.accessible++;
      // K11, as in postgres.ts: the columns and, for base tables, the catalog row count.
      const rows = table.type === 'view' ? 'view' : table.rowCount === null ? null : String(table.rowCount);
      const columns = this.columnsByTable.get(qualifiedName) ?? [];
      const signature = createHash('sha256').update(JSON.stringify({ rows, columns: columns.map(({ name, dataType, isNullable, comment }) => ({ column_name: name, data_type: dataType, is_nullable: isNullable, comment })) })).digest('hex');
      result.signatures![qualifiedName] = signature;
      const object: DiscoveredObject = { assetKey: keyFor(qualifiedName), qualifiedName, type: table.type, scopeMode: 'profile' };
      const previous = input.known?.get(qualifiedName) ?? this.seen.get(qualifiedName);
      this.seen.set(qualifiedName, signature);
      if (input.mode === 'nightly' && previous === signature && rows !== null && rows !== 'view') { result.unchanged++; result.unchangedObjects.push(object); continue; }
      result.objects.push(object);
    }
    return result;
  }

  private find(assetKey: string): [string, Table] {
    const found = [...this.tables].find(([name]) => keyFor(name) === assetKey);
    if (!found) throw new Error('asset_not_found');
    return found;
  }
  private fullName(table: Table) { return `${quote(table.schema)}.${quote(table.name)}`; }
  private allow(...tables: Table[]) { return tables.map((table) => `${table.schema}.${table.name}`.toLowerCase()); }

  async profile(assetKey: string, scope?: ConnectorScope): Promise<ObjectProfile> {
    const [qualifiedName, table] = this.find(assetKey);
    if (objectScope(scope, qualifiedName, table.type) !== 'profile') throw new Error('object_out_of_scope');
    const columns = (this.columnsByTable.get(qualifiedName) ?? []).filter((column) => columnScope(scope, qualifiedName, column.name) !== 'exclude');
    const from = this.fullName(table); const allow = this.allow(table);
    let limited: 'timeout' | undefined;
    const timedOut = (error: unknown) => (error as Error)?.message === 'source_query_timeout';
    // Decision 59: the size comes from the catalog (no scan); only a small table or a view is counted.
    const estimate = table.type === 'table' ? table.rowCount : null;
    let rowCount: number | null = null; let rowCountEstimated = false;
    if (estimate !== null && estimate > this.limits.exactCountLimit) { rowCount = estimate; rowCountEstimated = true; }
    else {
      try { rowCount = number((await this.run({ sql: `SELECT COUNT(*) AS ROW_COUNT FROM ${from}`, allow, data: true }))[0]?.ROW_COUNT); }
      catch (error) { if (!timedOut(error)) throw error; limited = 'timeout'; if (estimate !== null) { rowCount = estimate; rowCountEstimated = true; } }
    }
    // Block sampling (TABLESAMPLE SYSTEM) on tables reads whole micro-partitions, never the full table; a view is read
    // with a plain row limit.
    const sampled = (wanted: number) => { const percent = table.type === 'table' ? samplePercent(rowCount, wanted) : null; return percent === null ? '' : ` TABLESAMPLE SYSTEM (${percent})`; };
    // Bounded text samples feed the sensitivity detector only and are discarded here (decision 41, contract 7).
    // K48: the first 400 characters, taken with LEFT. A cast to VARCHAR(400) fails in Snowflake (100078) when a value
    // is longer, instead of truncating, which left every table with one long text value unprofiled.
    const samples = new Map<string, string[]>();
    const textColumns = rowCount === null ? [] : columns.filter((column) => !columnScope(scope, qualifiedName, column.name) && TEXT_TYPES.has(column.dataType));
    try {
      if (textColumns.length) {
        const rows = await this.run({ sql: `SELECT ${textColumns.map((column, index) => `LEFT(CAST(${quote(column.name)} AS VARCHAR), 400) AS "t${index}"`).join(', ')} FROM ${from}${sampled(this.limits.sensitivitySampleRows)} LIMIT ${this.limits.sensitivitySampleRows}`, allow, data: true });
        textColumns.forEach((column, index) => samples.set(column.name, rows.map((row) => row[`t${index}`]).filter((value): value is string => typeof value === 'string').slice(0, SENSITIVITY_VALUES)));
        const sparse = textColumns.filter((column) => samples.get(column.name)!.length < SENSITIVITY_MIN_VALUES && (rowCount ?? 0) > samples.get(column.name)!.length);
        if (sparse.length) {
          const more = await this.run({ sql: `SELECT ${sparse.map((column, index) => `LEFT(CAST(${quote(column.name)} AS VARCHAR), 400) AS "s${index}"`).join(', ')} FROM ${from}${sampled(this.limits.statisticsSampleRows)} WHERE ${sparse.map((column) => `${quote(column.name)} IS NOT NULL`).join(' OR ')} LIMIT ${this.limits.sensitivitySampleRows}`, allow, data: true });
          sparse.forEach((column, index) => samples.set(column.name, [...samples.get(column.name)!, ...more.map((row) => row[`s${index}`]).filter((value): value is string => typeof value === 'string')].slice(0, SENSITIVITY_VALUES)));
        }
      }
    } catch (error) { if (!timedOut(error)) throw error; limited = 'timeout'; samples.clear(); }
    const masked = (name: string) => columnScope(scope, qualifiedName, name) === 'mask';
    const classified = new Map(columns.map((column) => [column.name, classifyColumn({ name: column.name, declaredTags: masked(column.name) ? ['personal'] : [], sample: samples.get(column.name) ?? [] })] as const));
    // Statistics on untagged scalar columns only (contract 7): exact on a small table; on a large one from a capped
    // sample, marked as estimates; there the distinct count is APPROX_COUNT_DISTINCT over the same sample, marked as a
    // sample's count (decision 77: no extra scan, no extra credits).
    const measurable = !limited && rowCount !== null && rowCount > 0 ? columns.filter((column) => !classified.get(column.name)!.tags.length && !columnScope(scope, qualifiedName, column.name) && MEASURABLE.has(column.dataType)) : [];
    const statistics = new Map<string, ColumnStatistics>();
    if (measurable.length) {
      const estimated = rowCountEstimated || rowCount! > this.limits.statisticsSampleRows;
      const parts = measurable.flatMap((column, index) => { const ref = quote(column.name); return [`COUNT(${ref}) AS "n${index}"`, estimated ? `APPROX_COUNT_DISTINCT(${ref}) AS "d${index}"` : `COUNT(DISTINCT ${ref}) AS "d${index}"`, TEXT_TYPES.has(column.dataType) ? `AVG(LENGTH(${ref})) AS "l${index}"` : `CAST(NULL AS FLOAT) AS "l${index}"`]; });
      const source = estimated ? `(SELECT ${measurable.map((column) => quote(column.name)).join(', ')} FROM ${from}${sampled(this.limits.statisticsSampleRows)} LIMIT ${this.limits.statisticsSampleRows}) AS SAMPLED` : from;
      let measured: Record<string, unknown> | undefined;
      try { measured = (await this.run({ sql: `SELECT COUNT(*) AS "total", ${parts.join(', ')} FROM ${source}`, allow, data: true }))[0]; }
      catch (error) { if (!timedOut(error)) throw error; limited = 'timeout'; }
      const total = Number(measured?.total ?? 0);
      if (measured && total > 0) measurable.forEach((column, index) => statistics.set(column.name, { nullRate: 1 - Number(measured![`n${index}`]) / total, distinctCount: Number(measured![`d${index}`]), ...(estimated ? { distinctFromSample: true } : {}), averageLength: measured![`l${index}`] === null || measured![`l${index}`] === undefined ? null : Number(measured![`l${index}`]), ...(estimated ? { estimated: true } : {}) }));
    }
    return {
      assetKey, qualifiedName, version: createHash('sha256').update(JSON.stringify(columns)).digest('hex'), rowCount,
      ...(rowCountEstimated ? { rowCountEstimated: true } : {}), ...(limited ? { limited } : {}),
      columns: columns.map((column) => {
        const found = classified.get(column.name)!;
        return { name: column.name, dataType: column.dataType, isNullable: column.isNullable,
          ...(masked(column.name) ? { sensitivityTags: [...new Set([...found.tags, 'personal'])], sensitivityEvidence: [...found.evidence, { tag: 'personal', detection: 'declared' as const, reason: 'Masked in Controls' }] } : { sensitivityTags: found.tags, sensitivityEvidence: found.evidence }),
          statistics: statistics.get(column.name) ?? UNMEASURED };
      }),
    };
  }

  /** Declared keys only. Snowflake records but does not enforce them, and has no KEY_COLUMN_USAGE view. */
  async structuralReferences(scope?: ConnectorScope) {
    const rows = await this.constant('SHOW IMPORTED KEYS IN DATABASE');
    const permits = (table: string, column: string) => objectScope(scope, table, 'table') === 'profile' && !columnScope(scope, table, column);
    const references = rows.map((row) => ({ from: `${String(row.fk_schema_name)}.${String(row.fk_table_name)}`, to: `${String(row.pk_schema_name)}.${String(row.pk_table_name)}`, fromColumn: String(row.fk_column_name), toColumn: String(row.pk_column_name), evidenceMethod: 'declared' as const }))
      .filter((item) => permits(item.from, item.fromColumn) && permits(item.to, item.toColumn));
    if (references.length > this.maxCatalogRows) throw new Error('snowflake_connector_result_limit_exceeded');
    return references;
  }

  /** Distinct values for the ID agent; with sample, only values the consistent rule keeps (decision 61), selected in SQL. */
  async distinctValues(qualifiedName: string, column: string, limit: number, options: { sample?: boolean } = {}): Promise<string[] | null> {
    const table = this.tables.get(qualifiedName); if (!table) throw new Error('asset_not_found');
    if (!(this.columnsByTable.get(qualifiedName) ?? []).some((item) => item.name === column)) throw new Error('column_not_found');
    const value = `CAST(${quote(column)} AS VARCHAR)`;
    const rows = await this.run({ sql: `SELECT DISTINCT ${value} AS "v" FROM ${this.fullName(table)} WHERE ${quote(column)} IS NOT NULL${options.sample ? ` AND ${snowflakeIdSampleCondition(value)}` : ''} LIMIT ${limit + 1}`, allow: this.allow(table), data: true });
    if (rows.length > limit) return null;
    const values = rows.map((row) => String(row.v));
    return options.sample ? values.filter(inIdSample) : values;
  }

  async viewDefinitions(): Promise<Array<{ qualifiedName: string; schema: string; definition: string | null }>> {
    const rows = await this.run({ sql: `SELECT TABLE_SCHEMA, TABLE_NAME, VIEW_DEFINITION FROM INFORMATION_SCHEMA.VIEWS WHERE TABLE_SCHEMA <> 'INFORMATION_SCHEMA' ORDER BY TABLE_SCHEMA, TABLE_NAME LIMIT ${this.maxCatalogRows + 1}`, allow: ['information_schema.views'], data: false });
    if (rows.length > this.maxCatalogRows) throw new Error('snowflake_connector_result_limit_exceeded');
    // Snowflake shows a view's text to its owner role only; otherwise it is null (withheld, not encrypted).
    return rows.map((row) => ({ qualifiedName: `${String(row.TABLE_SCHEMA)}.${String(row.TABLE_NAME)}`, schema: String(row.TABLE_SCHEMA), definition: text(row.VIEW_DEFINITION) || null }));
  }

  private async routineRows() {
    const limit = this.maxCatalogRows + 1;
    const procedures = await this.run({ sql: `SELECT PROCEDURE_SCHEMA AS ROUTINE_SCHEMA, PROCEDURE_NAME AS ROUTINE_NAME, ARGUMENT_SIGNATURE, DATA_TYPE, PROCEDURE_DEFINITION AS ROUTINE_DEFINITION, PROCEDURE_OWNER AS ROUTINE_OWNER, CREATED FROM INFORMATION_SCHEMA.PROCEDURES ORDER BY PROCEDURE_SCHEMA, PROCEDURE_NAME LIMIT ${limit}`, allow: ['information_schema.procedures'], data: false });
    const functions = await this.run({ sql: `SELECT FUNCTION_SCHEMA AS ROUTINE_SCHEMA, FUNCTION_NAME AS ROUTINE_NAME, ARGUMENT_SIGNATURE, DATA_TYPE, FUNCTION_DEFINITION AS ROUTINE_DEFINITION, IS_SECURE, FUNCTION_OWNER AS ROUTINE_OWNER, CREATED FROM INFORMATION_SCHEMA.FUNCTIONS ORDER BY FUNCTION_SCHEMA, FUNCTION_NAME LIMIT ${limit}`, allow: ['information_schema.functions'], data: false });
    if (procedures.length > this.maxCatalogRows || functions.length > this.maxCatalogRows) throw new Error('snowflake_connector_result_limit_exceeded');
    return [...procedures.map((row) => ({ row, kind: 'procedure' as const })), ...functions.map((row) => ({ row, kind: 'function' as const }))];
  }

  async routines(): Promise<Routine[]> {
    return (await this.routineRows()).map(({ row, kind }) => {
      const signature = String(row.ARGUMENT_SIGNATURE ?? '()');
      const secure = String(row.IS_SECURE ?? '').toUpperCase() === 'YES';
      const returnsTable = /^TABLE\s*\((.*)\)$/is.exec(String(row.DATA_TYPE ?? '').trim());
      return { qualifiedName: `${String(row.ROUTINE_SCHEMA)}.${String(row.ROUTINE_NAME)}${signature}`, kind, definition: secure ? null : text(row.ROUTINE_DEFINITION),
        encrypted: secure, parameters: splitArguments(signature.replace(/^\(|\)$/g, '')).map((item) => ({ ...item, mode: 'in' as const })),
        ...(returnsTable ? { returns: splitArguments(returnsTable[1]!) } : {}) };
    });
  }

  /** Owners and creation order of tables, views, procedures and functions (decision 62). */
  async objectOrigins(): Promise<ObjectOrigin[]> {
    if (!this.tables.size) await this.catalog();
    const routines = await this.routineRows();
    return [...[...this.tables].map(([qualifiedName, table]) => ({ qualifiedName, owner: table.owner, createdOrder: table.created })),
      ...routines.map(({ row }) => ({ qualifiedName: `${String(row.ROUTINE_SCHEMA)}.${String(row.ROUTINE_NAME)}${String(row.ARGUMENT_SIGNATURE ?? '()')}`, owner: text(row.ROUTINE_OWNER), createdOrder: epochSeconds(row.CREATED) }))];
  }

  async categoryValues(table: string, column: string): Promise<{ sql: string; values: string[] } | undefined> {
    const target = this.tables.get(table);
    if (!target || !(this.columnsByTable.get(table) ?? []).some((field) => field.name === column && TEXT_TYPES.has(field.dataType))) return;
    const sql = `SELECT DISTINCT ${quote(column)} AS "value" FROM ${this.fullName(target)} WHERE ${quote(column)} IS NOT NULL ORDER BY "value" LIMIT 101`;
    const rows = await this.run({ sql, allow: this.allow(target), data: true });
    return { sql, values: rows.map((row) => String(row.value)) };
  }

  async queryAggregate(assetKey: string, metric: 'count') {
    if (metric !== 'count') throw new Error('connector_query_not_supported');
    const [, table] = this.find(assetKey);
    const rows = await this.run({ sql: `SELECT COUNT(*) AS "value" FROM ${this.fullName(table)}`, allow: this.allow(table), data: true });
    return { metric: 'count' as const, value: Number(rows[0]?.value ?? 0) };
  }

  /** The typed query intents of sql-server.ts, in Snowflake SQL, every value bound (contract 3). */
  async executeQueryIntent(raw: unknown, includeCellSize = false): Promise<{ sql: string; rows: Array<Record<string, unknown>> }> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('analytic_query_intent_invalid');
    const intent = raw as Record<string, unknown>; const binds: unknown[] = [];
    const object = (name: unknown): Table => { if (typeof name !== 'string') throw new Error('analytic_query_asset_not_found'); const found = this.tables.get(name); if (!found) throw new Error('analytic_query_asset_not_found'); return found; };
    const column = (target: Table, name: unknown) => { if (typeof name !== 'string' || !(this.columnsByTable.get(`${target.schema}.${target.name}`) ?? []).some((item) => item.name === name)) throw new Error('analytic_query_column_not_found'); return quote(name); };
    const operator = (value: unknown) => { const op = ({ eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' } as Record<string, string>)[String(value)]; if (!op) throw new Error('analytic_query_intent_invalid'); return op; };
    const bind = (value: unknown) => { if (!['string', 'number', 'boolean'].includes(typeof value)) throw new Error('analytic_query_intent_invalid'); binds.push(value); return '?'; };
    const aggregate = (target: Table, rawAggregate: unknown, alias = '') => { if (!rawAggregate || typeof rawAggregate !== 'object') throw new Error('analytic_query_intent_invalid'); const spec = rawAggregate as Record<string, unknown>; if (spec.operation === 'count') return 'COUNT(*)'; if (spec.operation === 'sum') return `COALESCE(SUM(${alias}${column(target, spec.column)}), 0)`; throw new Error('analytic_query_intent_invalid'); };
    const conditions = (filters: unknown, resolve: (filter: Record<string, unknown>) => { target: Table; alias: string }) => {
      if (filters === undefined) return [] as string[]; if (!Array.isArray(filters)) throw new Error('analytic_query_intent_invalid');
      return filters.map((item) => { const filter = item as Record<string, unknown>; if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw new Error('analytic_query_intent_invalid'); const { target, alias } = resolve(filter); const col = `${alias}${column(target, filter.column)}`; if (filter.operator === 'is_not_null') return `${col} IS NOT NULL`; return `${col} ${operator(filter.operator)} ${bind(filter.value)}`; });
    };
    const where = (clauses: string[]) => (clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '');
    const cellSize = includeCellSize ? ', COUNT(*) AS "cell_size"' : '';
    let sql: string; let allow: string[];
    if (intent.kind === 'count' || intent.kind === 'compare_aggregates') {
      const target = object(intent.table); allow = this.allow(target);
      sql = `SELECT ${intent.kind === 'count' ? 'COUNT(*)' : aggregate(target, intent.aggregate)} AS "value"${cellSize} FROM ${this.fullName(target)} LIMIT 1`;
    } else if (intent.kind === 'filtered_count') {
      const target = object(intent.table); allow = this.allow(target); const col = column(target, intent.column); const clauses: string[] = [];
      if (intent.operator === 'is_not_null') clauses.push(`${col} IS NOT NULL`);
      else { clauses.push(`${col} ${operator(intent.operator)} ${bind(intent.value)}`); if (intent.upperExclusive !== undefined) { if (intent.operator !== 'gte' || typeof intent.upperExclusive !== 'string') throw new Error('analytic_query_intent_invalid'); clauses.push(`${col} < ${bind(intent.upperExclusive)}`); } }
      clauses.push(...conditions(intent.filters, () => ({ target, alias: '' })));
      sql = `SELECT COUNT(*) AS "value"${cellSize} FROM ${this.fullName(target)}${where(clauses)} LIMIT 1`;
    } else if (intent.kind === 'group_by') {
      const target = object(intent.table); allow = this.allow(target); const group = column(target, intent.groupBy); const expression = aggregate(target, intent.aggregate);
      const direction = intent.order === 'desc' ? 'DESC' : 'ASC'; const order = intent.orderBy === 'value' ? `"value" ${direction}, ${group} ASC` : `${group} ${direction}`;
      const limit = Math.min(Number(intent.limit) || this.maxRows, 100);
      sql = `SELECT CAST(${group} AS VARCHAR) AS "group_value", ${expression} AS "value"${cellSize} FROM ${this.fullName(target)}${where(conditions(intent.filters, () => ({ target, alias: '' })))} GROUP BY ${group} ORDER BY ${order} LIMIT ${limit}`;
    } else if (intent.kind === 'join_aggregate' || intent.kind === 'grouped_join') {
      const left = object(intent.leftTable); const right = object(intent.rightTable); allow = this.allow(left, right);
      const lcol = column(left, intent.leftColumn); const rcol = column(right, intent.rightColumn);
      const side = (filter: Record<string, unknown>) => { if (filter.table === undefined || filter.table === intent.leftTable || filter.table === 'left') return { target: left, alias: 'l.' }; if (filter.table === intent.rightTable || filter.table === 'right') return { target: right, alias: 'r.' }; throw new Error('analytic_query_intent_invalid'); };
      // K12: "each department" counts from the department table, so a department with no rows shows 0 (see postgres.ts).
      const zero = intent.kind === 'grouped_join' && intent.emptyGroups === 'zero' && intent.groupByTable === 'right';
      const filters = (intent.filters ?? []) as Array<Record<string, unknown>>; if (!Array.isArray(filters)) throw new Error('analytic_query_intent_invalid');
      const isFact = (filter: Record<string, unknown>) => filter.table === 'left' || filter.table === intent.leftTable;
      const spec = intent.aggregate as { operation?: string; column?: string } | undefined;
      const expression = zero ? (spec?.operation === 'sum' ? `COALESCE(SUM(l.${column(left, spec.column)}), 0)` : `COUNT(l.${lcol})`) : aggregate(left, intent.aggregate, 'l.');
      const on = zero ? conditions(filters.filter(isFact), side) : [];
      const fromClause = zero ? ` FROM ${this.fullName(right)} r LEFT JOIN ${this.fullName(left)} l ON l.${lcol} = r.${rcol}${on.map((clause) => ` AND ${clause}`).join('')}` : ` FROM ${this.fullName(left)} l JOIN ${this.fullName(right)} r ON l.${lcol} = r.${rcol}`;
      const whereClause = where(conditions(zero ? filters.filter((filter) => !isFact(filter)) : filters, side));
      const cell = zero && includeCellSize ? `, COUNT(l.${lcol}) AS "cell_size"` : cellSize;
      if (intent.kind === 'join_aggregate') sql = `SELECT ${expression} AS "value"${cell}${fromClause}${whereClause} LIMIT 1`;
      else {
        const target = intent.groupByTable === 'left' ? left : right; const alias = intent.groupByTable === 'left' ? 'l.' : 'r.';
        const group = `${alias}${column(target, intent.groupBy)}`; const key = intent.groupKey ? `${alias}${column(target, intent.groupKey)}` : null;
        const direction = intent.order === 'desc' ? 'DESC' : 'ASC'; const limit = Math.min(Number(intent.limit) || 100, 100);
        sql = `SELECT CAST(${group} AS VARCHAR) AS "group_value", ${key ? `CAST(${key} AS VARCHAR) AS "group_key", ` : ''}${expression} AS "value"${cell}${fromClause}${whereClause} GROUP BY ${group}${key ? `, ${key}` : ''} ORDER BY "value" ${direction}, ${key ? key : '"group_value"'} ASC LIMIT ${limit}`;
      }
    } else if (intent.kind === 'average_count_by') {
      const target = object(intent.table); allow = this.allow(target); const entity = column(target, intent.entityColumn); const group = column(target, intent.groupBy); const limit = Math.min(Number(intent.limit) || 100, 100);
      sql = `SELECT "group_value", AVG(CAST("entity_count" AS FLOAT)) AS "value"${includeCellSize ? ', COUNT(*) AS "cell_size"' : ''} FROM (SELECT ${group} AS "group_sort", CAST(${group} AS VARCHAR) AS "group_value", ${entity} AS "entity_key", COUNT(*) AS "entity_count" FROM ${this.fullName(target)} GROUP BY ${group}, ${entity}) AS ENTITY_COUNTS GROUP BY "group_sort", "group_value" ORDER BY "group_sort" LIMIT ${limit}`;
    } else throw new Error('analytic_query_intent_invalid');
    const rows = await this.run({ sql, binds, allow, data: true });
    if (rows.length > this.maxRows) throw new Error('snowflake_connector_result_limit_exceeded');
    return { sql, rows };
  }

  /** The cross-source reader (#92): one guarded projection grouped at the source, its hex keys decoded here. Aborting
   *  destroys the session, which ends the running statement. */
  async *readJoinInput(input: JoinProjection, signal: AbortSignal, scope?: ConnectorScope) {
    signal.throwIfAborted();
    const table = this.tables.get(input.table);
    if (!table) throw new Error('asset_not_found');
    const columns = new Set((this.columnsByTable.get(input.table) ?? []).map((column) => column.name));
    const {sql,binds} = compileJoinProjection(input, this.fullName(table), columns, table.type, scope, 'snowflake');
    const stop = () => { const opening = this.session; this.session = null; if (opening) void opening.then((session) => session.destroy(() => undefined), () => undefined); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      const rows = await this.run({ sql, binds, allow: this.allow(table), data: true });
      for (const row of rows) { signal.throwIfAborted(); yield projectionGroup(decodeHexProjection(row), input.inputRows); }
    } finally { signal.removeEventListener('abort', stop); }
  }

  async close(): Promise<void> {
    const opening = this.session; this.session = null;
    if (!opening) return;
    try { const session = await opening; await withSourceDeadline(new Promise<void>((resolve) => session.destroy(() => resolve())), this.timeouts.connect, 'source_close_timeout'); } catch { /* closing never fails the caller */ }
  }
}

/** "(A NUMBER, B VARCHAR)" without the parentheses, split at top-level commas into names and types. */
function splitArguments(list: string): Array<{ name: string; dataType: string }> {
  const parts: string[] = []; let depth = 0; let current = '';
  for (const char of list) { if (char === '(') depth++; if (char === ')') depth--; if (char === ',' && depth === 0) { parts.push(current); current = ''; } else current += char; }
  if (current.trim()) parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean).map((part, index) => { const match = /^("(?:[^"]|"")+"|\S+)\s+(.+)$/s.exec(part); return match ? { name: match[1]!, dataType: match[2]!.trim() } : { name: `$${index + 1}`, dataType: part }; });
}

export function createSnowflakeConnector(input: SnowflakeConnectorInput) { return new SnowflakeConnector(input); }

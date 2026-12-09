/**
 * Provenance (CLAUDE.md non-negotiable 2 and section 9: connectors are "refactor"; decision 73)
 *   Source: RandomX707/INSYGHT backend/connectors/databricksConnector.js, main at e9279e0 (newer than the 56669ee pin; the
 *   connector does not exist at 56669ee, and decision 73 allows this copy). Copied 30 Nov 2026, read only.
 *   Kept from the source: personal access token and OAuth machine-to-machine authentication through @databricks/sql
 *   (host, HTTP path, token or client id and secret); the connect deadline that closes a half-open client; the client
 *   deadline that cancels a running operation server-side; the warehouse cold-start handling (a "warehouse is starting"
 *   failure is retried until the connect deadline, then reported as its own code, never as bad credentials); Unity Catalog
 *   INFORMATION_SCHEMA harvest with a hive_metastore fallback through SHOW TABLES and DESCRIBE TABLE; backtick-quoted
 *   identifiers; the statement checked by the SQL guard with the original text executed unchanged; error classification
 *   (connection, compile, runtime, timeout) with sanitized reasons that never carry the host, HTTP path or token.
 *   Changed: TypeScript; one session per connector instance instead of INSYGHT's per-connection pool (a connector lives
 *   for one profile job or one cached analytic connection); INSYGHT's allowed_schemas / allowed_objects governance is
 *   replaced by an optional schema scope on the credential plus Scale Insyght's Controls (objectScope / columnScope), and
 *   the discovered catalog becomes the guard's allowlist; the session opens on the configured catalog (initialCatalog),
 *   so every statement uses two-part schema.table names, which the guard's Hive dialect parses, instead of INSYGHT's
 *   synthetic catalog__schema rewrite; the guard checks each statement with its bind markers (?) replaced by a string
 *   literal and with the connector's own TABLESAMPLE (n PERCENT) clause removed, because node-sql-parser 4.18 parses
 *   neither, and the original text runs. New: the ReadOnlyConnector contract (read-only proof, catalog harvest,
 *   profiling with samples, K11 change signatures, view and routine definitions, declared keys, ID values for
 *   fingerprints, typed query intents), the cross-source join reader (readJoinInput, #92) and the nightly warehouse check
 *   (decision 73).
 *
 * Decision-13 security and licence review (30 Nov 2026)
 *   - Module: first-party INSYGHT code. No secret is logged or returned; errors are reduced to codes and sanitized
 *     reasons. No write path exists: the guard allows SELECT only, and the only other statements are the metadata
 *     commands in UNGUARDED_STATEMENTS, pinned by a contract test. test() warns (decision 75) about a principal that owns, or holds a write
 *     or create privilege on, the catalog, its schemas or its tables, as far as Unity Catalog's INFORMATION_SCHEMA shows
 *     them; on hive_metastore it reads SHOW GRANTS per schema and fails closed when grants cannot be read (table access
 *     control off means every user can write). No action credential is ever loaded (non-negotiable 3).
 *   - Driver: @databricks/sql 2.4.0 (Apache-2.0, released 24 Oct 2026, the version INSYGHT locks), pinned exactly. Its
 *     dependencies are permissively licensed (Apache-2.0, MIT, BSD, ISC; flatbuffers ships an Apache-2.0 LICENSE file
 *     without a package.json licence field). Two defaults are switched off here: usage telemetry (on by default, gated by
 *     a feature-flag request to the workspace; telemetryEnabled: false skips both), and the default winston console logger
 *     that registers process-wide exception handlers (replaced by a silent logger). It pulls in `open` and openid-client
 *     for browser OAuth (U2M), apache-arrow and lz4 for results, and proxy-agent for HTTP proxies; the browser flow is
 *     never used (authentication is a token or client credentials only).
 *   - Cost: every statement runs on the client's SQL warehouse and uses its compute; Controls says so. A nightly run reads
 *     the warehouse state through the read-only REST API (GET /api/2.0/sql/warehouses/{id}) and does not start a stopped
 *     warehouse unless Controls allows it (decision 73).
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { guardSql, mapOutsideQuoted, maskQuoted, parseableName, parseableQuoted } from '@scaleinsyght/sql-guard';
import { classifyColumn } from '@scaleinsyght/classification';
import { columnScope, objectScope } from './scope.js';
import { CATALOG_ROW_LIMIT, sourceTimeouts, withSourceDeadline, type SourceTimeoutOptions } from './limits.js';
import { databricksIdSampleCondition, inIdSample } from './id-sample.js';
import { compileJoinProjection, decodeHexProjection, projectionGroup, type JoinProjection } from './join-source.js';
import { DEFAULT_SAMPLING, SENSITIVITY_MIN_VALUES, SENSITIVITY_VALUES, type SamplingLimits, catalogEstimate, samplePercent } from './sampling.js';
import { connectionTestFailure, type ConnectionTestFailure, type ConnectionTestResult, type ConnectionTestStep, type WriteAccessReason } from './test-result.js';
import { UNMEASURED, type ColumnStatistics, type ConnectorScope, type DiscoveredObject, type DiscoveryResult, type ObjectOrigin, type ObjectProfile, type ReadOnlyConnector, type Routine } from './index.js';

/** The parts of @databricks/sql this connector uses. */
export type DatabricksOperation = { fetchAll(): Promise<Array<Record<string, unknown>>>; cancel(): Promise<unknown>; close(): Promise<unknown> };
export type DatabricksSession = {
  executeStatement(sql: string, options: { runAsync?: boolean; queryTimeout?: number; ordinalParameters?: unknown[] }): Promise<DatabricksOperation>;
  close(): Promise<unknown>;
};
export type DatabricksClient = {
  connect(options: Record<string, unknown>): Promise<unknown>;
  openSession(options?: { initialCatalog?: string }): Promise<DatabricksSession>;
  close(): Promise<unknown>;
};
export type DatabricksSdk = { DBSQLClient: new (options?: Record<string, unknown>) => DatabricksClient };
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type DatabricksCredential = {
  host: string; httpPath: string; catalog: string; schemas?: string[] | null;
  authMethod: 'pat' | 'oauth_m2m'; token?: string; clientId?: string; clientSecret?: string;
};

/** Databricks identifiers used in metadata commands: letters, digits, underscore, dollar and hyphen. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$-]{0,254}$/;
const HOST = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
/** A SQL warehouse's HTTP path; its last part is the warehouse id the nightly check reads. */
const HTTP_PATH = /^\/sql\/1\.0\/(?:warehouses|endpoints)\/([A-Za-z0-9]{1,64})$/;
// Data statements never read the catalog's metadata or the system catalog (from the source's deny list).
const DENIED_ALWAYS = /\bsystem\s*\.\s*(?:information_schema|query|billing|compute|access|storage|lakeflow|marketplace)\b|\b(?:read_files|java_method|reflect|http_request|ai_query)\s*\(/i;
const DENIED_IN_DATA = /\binformation_schema\b/i;
const TABLESAMPLE = / TABLESAMPLE \(\d{1,3}(?:\.\d{1,6})? PERCENT\)/g;
/** Privileges that let a principal change data or create objects (Unity Catalog). */
const WRITE_PRIVILEGES = ['ALL PRIVILEGES', 'MODIFY', 'CREATE', 'CREATE SCHEMA', 'CREATE TABLE', 'CREATE FUNCTION', 'CREATE MATERIALIZED VIEW', 'CREATE MODEL', 'CREATE VOLUME', 'WRITE VOLUME', 'WRITE FILES', 'APPLY TAG', 'MANAGE', 'REFRESH', 'USE CONNECTION'];
/** hive_metastore table access control actions that write or own. */
const HIVE_WRITE_ACTIONS = ['ALL PRIVILEGES', 'MODIFY', 'CREATE', 'OWN', 'MODIFY_CLASSPATH', 'CREATE_NAMED_FUNCTION'];
const TEXT_TYPES = new Set(['STRING', 'VARCHAR', 'CHAR']);
const MEASURABLE = new Set([...TEXT_TYPES, 'TINYINT', 'BYTE', 'SMALLINT', 'SHORT', 'INT', 'INTEGER', 'BIGINT', 'LONG', 'DECIMAL', 'DEC', 'NUMERIC', 'FLOAT', 'REAL', 'DOUBLE', 'BOOLEAN', 'DATE', 'TIMESTAMP', 'TIMESTAMP_NTZ']);
const RETRY_MS = 1_500;

/**
 * The only statements sent without the SQL guard (decision 73): metadata commands Databricks offers no SELECT form for,
 * each with identifiers validated and backtick-quoted by the connector. hive_metastore has no INFORMATION_SCHEMA, so its
 * schemas, tables, views, columns and grants are read with these; a table's statistics (its row count after ANALYZE)
 * are in DESCRIBE TABLE EXTENDED only. Anything else must pass guardSql first; a contract test sends every connector
 * method through a recording driver and checks each statement against this list or the guard.
 */
const ID = '`[A-Za-z_][A-Za-z0-9_$-]{0,254}`';
export const UNGUARDED_STATEMENTS: readonly RegExp[] = [
  /^SHOW SCHEMAS$/,
  new RegExp(`^SHOW TABLES IN ${ID}$`),
  new RegExp(`^SHOW VIEWS IN ${ID}$`),
  new RegExp(`^DESCRIBE TABLE EXTENDED ${ID}\\.${ID}$`),
  new RegExp(`^SHOW GRANTS ON SCHEMA ${ID}$`),
];

const quote = (value: string) => `\`${value.replaceAll('`', '``')}\``;
const keyFor = (name: string) => createHash('sha256').update(`databricks\0${name}`).digest('hex');
const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
const epochSeconds = (value: unknown) => { if (value === null || value === undefined) return null; const time = value instanceof Date ? value.getTime() : Date.parse(String(value)); return Number.isFinite(time) ? Math.floor(time / 1000) : null; };
const baseType = (type: unknown) => String(type ?? '').toUpperCase().replace(/[(<].*$/s, '').trim();
/** Result rows keyed in lower case (the driver keeps the server's case; INSYGHT normalised the same way). */
const lower = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
const SILENT_LOGGER = { log: () => undefined, setLevel: () => undefined };

function typedError(code: string, message = code, extra: Record<string, unknown> = {}) { return Object.assign(new Error(message), { code, ...extra }); }
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function sanitizeReason(message: unknown, credential?: Pick<DatabricksCredential, 'host' | 'httpPath'>): string {
  let reason = String(message || '');
  if (credential?.host) reason = reason.split(credential.host).join('[host]');
  if (credential?.httpPath) reason = reason.split(credential.httpPath).join('[path]');
  return reason
    .replace(/\r?\n+/g, ' ')
    .replace(/https?:\/\/\S+/g, '[endpoint]')
    .replace(/[A-Za-z0-9._-]+\.(?:cloud\.databricks\.com|azuredatabricks\.net|gcp\.databricks\.com|databricks\.com)/gi, '[host]')
    .replace(/\/sql\/[0-9.]+\/(?:warehouses|endpoints)\/\S+/gi, '[path]')
    .replace(/\bdapi[0-9a-f]{20,}\b/gi, '[token]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[id]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

export function connectionError() {
  return typedError('databricks_connection_failed', 'Databricks connection failed. Verify the workspace hostname, HTTP path, authentication, and warehouse permissions.');
}

/** From the source: a warehouse that is still starting is its own state, never a credentials failure. */
export function isWarehouseStarting(error: unknown): boolean {
  const failure = error as { message?: unknown; code?: unknown; sqlState?: unknown } | null;
  const value = `${String(failure?.message ?? '')} ${String(failure?.code ?? '')} ${String(failure?.sqlState ?? '')}`;
  return /warehouse.{0,40}(start|starting|warm|available)|compute.{0,40}(start|starting)|temporarily unavailable|warehouse_not_running/i.test(value);
}

function sqlState(error: unknown): string {
  const failure = error as { sqlState?: unknown; code?: unknown; errorCode?: unknown; response?: { sqlState?: unknown } } | null;
  return String(failure?.sqlState ?? failure?.response?.sqlState ?? '');
}
function isStatementError(error: unknown): boolean { return /^(?:42|22|23|0A|21)/.test(sqlState(error)); }

/** An error from running a statement: a typed query error (compile, runtime, timeout) or the generic connection error. */
export function classifyQueryError(error: unknown, timeoutMs: number, credential?: Pick<DatabricksCredential, 'host' | 'httpPath'>) {
  const failure = error as { message?: unknown; response?: { displayMessage?: unknown } } | null;
  const message = String(failure?.message ?? '');
  if (/^(statement timeout|source_query_timeout)$/i.test(message)) {
    const seconds = Math.ceil(timeoutMs / 1000);
    return typedError('databricks_query_timeout', `The query ran longer than the ${seconds}-second limit and was stopped.`, { kind: 'timeout', retryable: false, reason: `it ran longer than ${seconds} seconds and was stopped` });
  }
  if (isWarehouseStarting(error)) return typedError('databricks_warehouse_starting', 'Warehouse is starting, retrying… The warehouse did not become ready before the connection timeout.', { kind: 'warehouse_starting', retryable: false });
  if (!isStatementError(error)) return connectionError();
  const reason = sanitizeReason(failure?.response?.displayMessage ?? message, credential) || 'the SQL failed while running';
  const kind = /^42|PARSE|SYNTAX/i.test(sqlState(error)) ? 'compile' : 'runtime';
  return typedError('databricks_query_failed', `Databricks could not run the query: ${reason}`, { kind, reason, retryable: true });
}

/** Profiling and discovery speak in the platform's source codes (bug 6): a code, never a driver message. The driver's
 *  error stays on `cause` (never serialized) so a connection test can say exactly what went wrong. */
function sourceError(error: unknown): Error {
  const failure = error as { message?: unknown; code?: unknown; statusCode?: unknown } | null;
  const message = String(failure?.message ?? '');
  const code = String(failure?.code ?? '');
  const state = sqlState(error);
  const typed = (value: string, name = value) => Object.defineProperty(typedError(name, value), 'cause', { value: error, enumerable: false });
  if (/^(source_|databricks_)[a-z_]+$/.test(message)) return error as Error;
  if (message === 'statement timeout') return typed('source_query_timeout', 'SOURCE_QUERY_TIMEOUT');
  if (isWarehouseStarting(error)) return typed('source_warehouse_starting', 'databricks_warehouse_starting');
  if (state === '42501' || /PERMISSION_DENIED|INSUFFICIENT_PERMISSIONS/i.test(message)) return typed('source_permission_denied');
  if (state === '42P01' || /TABLE_OR_VIEW_NOT_FOUND|SCHEMA_NOT_FOUND/i.test(message)) return typed('source_object_missing');
  if (isStatementError(error)) return typed('source_object_unreadable');
  if (/\b(401|403)\b|unauthori[sz]ed|invalid access token|invalid_client|forbidden/i.test(`${message} ${String(failure?.statusCode ?? '')}`)) return typed('source_login_failed');
  if (['ENOTFOUND', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(code) || message === 'connect timeout') return typed('source_unreachable');
  return typed('source_unreachable');
}

/**
 * A connection test failure in plain terms (decision 75): one specific reason, or the step that failed with its sanitized
 * cause for the server log. Shapes from @databricks/sql 2.4.0: HTTP failures are THTTPException with `statusCode` (401 and
 * 403: the token or OAuth client was refused; 404: no SQL warehouse at the HTTP path); network failures carry the Node
 * code (ENOTFOUND: no such workspace host); a missing or unusable catalog fails openSession with NO_SUCH_CATALOG or
 * CATALOG_NOT_FOUND.
 */
export function classifyTestFailure(error: unknown, step: ConnectionTestStep, credential: Pick<DatabricksCredential, 'host' | 'httpPath' | 'authMethod'> & Partial<Pick<DatabricksCredential, 'token' | 'clientId' | 'clientSecret'>>): ConnectionTestFailure {
  const outer = error as { message?: unknown; code?: unknown; cause?: unknown } | null;
  const raw = (outer?.cause && /^(source_|SOURCE_)/.test(String(outer.code ?? outer.message ?? '')) ? outer.cause : error) as
    { message?: unknown; code?: unknown; errno?: unknown; statusCode?: unknown; response?: { displayMessage?: unknown } } | null;
  const message = String(raw?.message ?? '');
  const code = String(raw?.code ?? raw?.errno ?? '');
  const status = Number(raw?.statusCode ?? 0);
  let logReason = sanitizeReason(`${code ? `${code} ` : ''}${status ? `HTTP ${status} ` : ''}${String(raw?.response?.displayMessage ?? message)}`, credential);
  for (const secret of [credential.token, credential.clientSecret, credential.clientId]) if (secret) logReason = logReason.split(secret).join('[redacted]');
  const fail = (value: string) => connectionTestFailure(value, step, logReason);
  if (/^databricks_(credentials_invalid|query_denied|read_only_unverifiable|catalog_not_found)$/.test(message)) return fail(message);
  if (/^databricks_(credentials_invalid|query_denied)$/.test(code)) return fail(code);
  if (message === 'source_warehouse_starting' || code === 'databricks_warehouse_starting') return fail('source_warehouse_starting');
  if (message === 'connect timeout' || message === 'statement timeout' || ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return fail('source_timeout');
  if (code === 'ENOTFOUND' || /getaddrinfo ENOTFOUND/.test(message)) return fail('databricks_host_not_found');
  if (status === 401 || status === 403 || /\b(401|403)\b|unauthori[sz]ed|invalid access token|invalid_client|forbidden/i.test(message)) return fail(credential.authMethod === 'oauth_m2m' ? 'databricks_client_refused' : 'databricks_token_refused');
  if (status === 404 || /RESOURCE_DOES_NOT_EXIST|warehouse.{0,60}(not found|does not exist)/i.test(message)) return fail('databricks_warehouse_not_found');
  if (/NO_SUCH_CATALOG|CATALOG_NOT_FOUND|catalog .{0,80}(not found|does not exist)/i.test(message)) return fail('databricks_catalog_not_found');
  if (['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EAI_AGAIN', 'EPIPE'].includes(code) || /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ECONNRESET/.test(message)) return fail('source_unreachable');
  return fail(`connection_test_failed_${step}`);
}

/** Checks a credential before it is stored. Returns an error code, or null when it is usable. */
export function databricksCredentialProblem(input: Partial<DatabricksCredential> | undefined): string | null {
  if (!input || typeof input.host !== 'string' || !HOST.test(input.host)) return 'databricks_credentials_invalid';
  if (typeof input.httpPath !== 'string' || !HTTP_PATH.test(input.httpPath)) return 'databricks_credentials_invalid';
  if (typeof input.catalog !== 'string' || !IDENTIFIER.test(input.catalog) || ['system', 'samples'].includes(input.catalog.toLowerCase())) return 'databricks_credentials_invalid';
  if (input.schemas !== undefined && input.schemas !== null) {
    if (!Array.isArray(input.schemas) || input.schemas.length > 1_000 || input.schemas.some((schema) => typeof schema !== 'string' || !IDENTIFIER.test(schema) || schema.toLowerCase() === 'information_schema')) return 'databricks_credentials_invalid';
  }
  if (input.authMethod === 'pat') return typeof input.token === 'string' && /^[\x21-\x7e]{8,1024}$/.test(input.token) ? null : 'databricks_credentials_invalid';
  if (input.authMethod !== 'oauth_m2m') return 'databricks_credentials_invalid';
  if (typeof input.clientId !== 'string' || !/^[A-Za-z0-9._-]{1,255}$/.test(input.clientId)) return 'databricks_credentials_invalid';
  return typeof input.clientSecret === 'string' && /^[\x21-\x7e]{8,1024}$/.test(input.clientSecret) ? null : 'databricks_credentials_invalid';
}

/** The driver's connection options (from the source), with telemetry off. */
export function buildConnectionOptions(credential: DatabricksCredential): Record<string, unknown> {
  const options: Record<string, unknown> = { host: credential.host, path: credential.httpPath, telemetryEnabled: false, userAgentEntry: 'ScaleInsyght' };
  if (credential.authMethod === 'pat') options.token = credential.token;
  else { options.authType = 'databricks-oauth'; options.oauthClientId = credential.clientId; options.oauthClientSecret = credential.clientSecret; }
  return options;
}

function loadSdk(): DatabricksSdk { return createRequire(import.meta.url)('@databricks/sql') as DatabricksSdk; }

type Table = { schema: string; name: string; type: 'table' | 'view'; tableType: string; owner: string | null; created: number | null; changed: string | null };
type Column = { name: string; dataType: string; isNullable: boolean; comment: string | null };
type Statement = { sql: string; binds?: unknown[]; allow: string[]; data: boolean };
type Open = { client: DatabricksClient; session: DatabricksSession };

export type DatabricksConnectorInput = DatabricksCredential & SourceTimeoutOptions & {
  id?: string; name?: string; maxRows?: number; maxCatalogRows?: number; sampling?: Partial<SamplingLimits>; sdk?: DatabricksSdk; fetch?: FetchLike; retryMs?: number;
};

export class DatabricksConnector implements ReadOnlyConnector {
  readonly type = 'databricks' as const;
  readonly modelRequests = 0;
  readonly id: string;
  readonly name: string;
  private readonly credential: DatabricksCredential;
  private readonly timeouts: ReturnType<typeof sourceTimeouts>;
  private readonly maxRows: number;
  private readonly maxCatalogRows: number;
  private readonly limits: SamplingLimits;
  private readonly sdk: DatabricksSdk | undefined;
  private readonly fetcher: FetchLike | undefined;
  private readonly retryMs: number;
  private opened: Promise<Open> | null = null;
  private readonly tables = new Map<string, Table>();
  private readonly columnsByTable = new Map<string, Column[]>();
  private readonly seen = new Map<string, string>();
  /** How often a starting warehouse was waited for (decision 73); for the profile log and tests. */
  warehouseRetries = 0;

  constructor(input: DatabricksConnectorInput) {
    if (databricksCredentialProblem(input)) throw typedError('databricks_credentials_invalid');
    this.credential = { host: input.host, httpPath: input.httpPath, catalog: input.catalog, schemas: input.schemas?.length ? [...input.schemas] : null, authMethod: input.authMethod,
      ...(input.authMethod === 'pat' ? { token: input.token! } : { clientId: input.clientId!, clientSecret: input.clientSecret! }) };
    this.timeouts = sourceTimeouts(input);
    this.maxRows = input.maxRows ?? 1_000;
    this.maxCatalogRows = input.maxCatalogRows ?? CATALOG_ROW_LIMIT;
    if (!Number.isSafeInteger(this.maxRows) || this.maxRows < 1) throw new Error('databricks_row_limit_invalid');
    if (!Number.isSafeInteger(this.maxCatalogRows) || this.maxCatalogRows < 1) throw new Error('databricks_catalog_limit_invalid');
    this.limits = { ...DEFAULT_SAMPLING, ...input.sampling };
    this.sdk = input.sdk;
    this.fetcher = input.fetch;
    this.retryMs = input.retryMs ?? RETRY_MS;
    this.id = input.id ?? 'databricks-source';
    this.name = input.name ?? 'Databricks source';
  }

  private get hive() { return this.credential.catalog.toLowerCase() === 'hive_metastore'; }

  /** Opens a client and a session on the configured catalog, within the connect deadline. */
  private open(): Promise<Open> {
    if (this.opened) return this.opened;
    const opening = (async () => {
      const sdk = this.sdk ?? loadSdk();
      const client = new sdk.DBSQLClient({ logger: SILENT_LOGGER });
      try {
        await withSourceDeadline(client.connect(buildConnectionOptions(this.credential)), this.timeouts.connect, 'connect timeout', () => void client.close().catch(() => undefined));
        const session = await withSourceDeadline(client.openSession({ initialCatalog: this.credential.catalog }), this.timeouts.connect, 'connect timeout', () => void client.close().catch(() => undefined));
        return { client, session };
      } catch (error) { await client.close().catch(() => undefined); throw error; }
    })();
    this.opened = opening;
    opening.catch(() => { if (this.opened === opening) this.opened = null; });
    return opening;
  }

  private discard(open: Open | null) {
    this.opened = null;
    if (open) void open.session.close().catch(() => undefined).then(() => open.client.close().catch(() => undefined));
  }

  /** Runs one statement with the server-side query timeout and the client deadline; a timeout cancels the operation. */
  private async sendOn(open: Open, sql: string, binds?: unknown[]): Promise<Array<Record<string, unknown>>> {
    let operation: DatabricksOperation | undefined;
    const running = (async () => {
      operation = await open.session.executeStatement(sql, { runAsync: true, queryTimeout: Math.ceil(this.timeouts.query / 1000), ...(binds?.length ? { ordinalParameters: binds } : {}) });
      try { return (await operation.fetchAll()).map(lower); } finally { await operation.close().catch(() => undefined); }
    })();
    return withSourceDeadline(running, this.timeouts.query, 'statement timeout', () => void operation?.cancel().catch(() => undefined));
  }

  /** The guard's check (decision 73). Bind markers become a literal and the connector's TABLESAMPLE clause is removed for
   *  parsing only; the original text runs. */
  private check(statement: Statement): void {
    const binds = statement.binds ?? [];
    // Decision 100: markers, comments and separators are looked for around quoted names and values only.
    const code = maskQuoted(statement.sql, 'databricks');
    if ((code.match(/\?/g) ?? []).length !== binds.length) throw typedError('databricks_query_denied', 'Bind markers and values do not match.');
    if (/--|\/\*|\*\/|;/.test(code)) throw typedError('databricks_query_denied', 'SQL comments and multiple statements are not permitted in Databricks statements.');
    if (DENIED_ALWAYS.test(statement.sql) || (statement.data && DENIED_IN_DATA.test(statement.sql))) throw typedError('databricks_query_denied', 'Databricks metadata and system tables are not approved for data statements.');
    const limit = this.maxCatalogRows + 1;
    const parsed = mapOutsideQuoted(statement.sql.replace(TABLESAMPLE, ''), 'databricks', (part) => part.replace(/\?/g, "'bind'"));
    if (/TABLESAMPLE/i.test(parsed)) throw typedError('databricks_query_denied', 'Only the connector\'s own sample clause is permitted.');
    const checked = guardSql(parseableQuoted(parsed, 'databricks'), statement.allow.map((name) => parseableName(name, 'databricks')), 'databricks', { requireAllowlist: statement.allow.length > 0, defaultLimit: limit, maxLimit: limit });
    if (!checked.safe) throw typedError('databricks_query_denied', checked.error);
  }

  private async run(statement: Statement): Promise<Array<Record<string, unknown>>> {
    this.check(statement);
    return this.send(statement.sql, statement.binds);
  }

  /** Sends a statement that passed the guard, or one of UNGUARDED_STATEMENTS. A warehouse that is still starting is waited
   *  for until the connect deadline (from the source), then reported as its own code. */
  private async send(sql: string, binds?: unknown[]): Promise<Array<Record<string, unknown>>> {
    const deadline = Date.now() + this.timeouts.connect;
    for (;;) {
      let open: Open | null = null;
      try {
        open = await this.open();
        return await this.sendOn(open, sql, binds);
      } catch (error) {
        // After a timeout, a starting warehouse or a connection-class failure the session state is unknown: discard it.
        if (!isStatementError(error)) this.discard(open);
        if (isWarehouseStarting(error) && Date.now() + this.retryMs < deadline) { this.warehouseRetries++; await delay(this.retryMs); continue; }
        throw sourceError(error);
      }
    }
  }

  private constant(sql: string): Promise<Array<Record<string, unknown>>> {
    if (!UNGUARDED_STATEMENTS.some((pattern) => pattern.test(sql))) throw typedError('databricks_query_denied', 'Statement is not on the constant list.');
    return this.send(sql);
  }

  private schemaFilter(column: string): { clause: string; binds: string[] } {
    const schemas = this.credential.schemas ?? [];
    return schemas.length ? { clause: ` AND lower(${column}) IN (${schemas.map(() => '?').join(', ')})`, binds: schemas.map((schema) => schema.toLowerCase()) } : { clause: '', binds: [] };
  }

  /**
   * Connecting (session on the catalog), then the principal's privileges and ownership, then one catalog read. Write or
   * ownership access is a warning the person can accept (decision 75), never a refusal; the guard applies either way.
   * Each failure is classified by step (classifyTestFailure).
   */
  async test(): Promise<ConnectionTestResult> {
    const step = async <T>(name: ConnectionTestStep, work: () => Promise<T>): Promise<T> => {
      try { return await work(); } catch (error) { throw classifyTestFailure(error, name, this.credential); }
    };
    const who = await step('connecting', async () => (await this.run({ sql: 'SELECT current_user() AS user_name, current_catalog() AS catalog_name', allow: [], data: false }))[0]);
    if (String(who?.catalog_name ?? '').toLowerCase() !== this.credential.catalog.toLowerCase()) throw connectionTestFailure('databricks_catalog_not_found', 'connecting', 'the session opened on a different catalog');
    const reason = await step('checking_role', async (): Promise<WriteAccessReason | null> => {
      if (this.hive) return await this.hiveGrantsAllowChanges(String(who?.user_name ?? '')) ? 'write_privileges' : null;
      const list = WRITE_PRIVILEGES.map(() => '?').join(', ');
      const principal = (column: string) => `(${column} = current_user() OR is_account_group_member(${column}))`;
      const schemas = this.schemaFilter('schema_name'); const tableSchemas = this.schemaFilter('table_schema');
      const privileges: Statement[] = [
        { sql: `SELECT COUNT(*) AS n FROM information_schema.catalog_privileges WHERE privilege_type IN (${list}) AND ${principal('grantee')}`, binds: WRITE_PRIVILEGES, allow: ['information_schema.catalog_privileges'], data: false },
        { sql: `SELECT COUNT(*) AS n FROM information_schema.schema_privileges WHERE privilege_type IN (${list}) AND ${principal('grantee')}${schemas.clause}`, binds: [...WRITE_PRIVILEGES, ...schemas.binds], allow: ['information_schema.schema_privileges'], data: false },
        { sql: `SELECT COUNT(*) AS n FROM information_schema.table_privileges WHERE privilege_type IN (${list}) AND ${principal('grantee')}${tableSchemas.clause}`, binds: [...WRITE_PRIVILEGES, ...tableSchemas.binds], allow: ['information_schema.table_privileges'], data: false },
      ];
      const ownership: Statement[] = [
        { sql: `SELECT COUNT(*) AS n FROM information_schema.catalogs WHERE ${principal('catalog_owner')}`, allow: ['information_schema.catalogs'], data: false },
        { sql: `SELECT COUNT(*) AS n FROM information_schema.schemata WHERE ${principal('schema_owner')}${schemas.clause}`, binds: schemas.binds, allow: ['information_schema.schemata'], data: false },
        { sql: `SELECT COUNT(*) AS n FROM information_schema.tables WHERE ${principal('table_owner')}${tableSchemas.clause}`, binds: tableSchemas.binds, allow: ['information_schema.tables'], data: false },
      ];
      for (const check of privileges) if (Number((await this.run(check))[0]?.n ?? 0) !== 0) return 'write_privileges';
      for (const check of ownership) if (Number((await this.run(check))[0]?.n ?? 0) !== 0) return 'owns_objects';
      return null;
    });
    if (!this.hive) await step('reading_catalog', () => this.run({ sql: 'SELECT table_name FROM information_schema.tables LIMIT 1', allow: ['information_schema.tables'], data: false }));
    return reason ? { ok: true, capabilities: ['discover', 'profile'], readOnly: false, writeAccess: { reason } } : { ok: true, capabilities: ['discover', 'profile'], readOnly: true };
  }

  /** hive_metastore: grants per schema from table access control; fails closed (an error) when they cannot be read. */
  private async hiveGrantsAllowChanges(user: string): Promise<boolean> {
    for (const schema of await this.hiveSchemas()) {
      let grants: Array<Record<string, unknown>>;
      try { grants = await this.constant(`SHOW GRANTS ON SCHEMA ${quote(schema)}`); }
      catch { throw new Error('databricks_read_only_unverifiable'); }
      for (const grant of grants) {
        const action = String(grant.actiontype ?? grant.action_type ?? '').toUpperCase();
        if (!HIVE_WRITE_ACTIONS.includes(action)) continue;
        const principal = String(grant.principal ?? '');
        if (principal.toLowerCase() === user.toLowerCase()) return true;
        const member = await this.run({ sql: 'SELECT is_member(?) AS member', binds: [principal], allow: [], data: false });
        if (member[0]?.member === true || String(member[0]?.member).toLowerCase() === 'true') return true;
      }
    }
    return false;
  }

  private async hiveSchemas(): Promise<string[]> {
    const wanted = new Set((this.credential.schemas ?? []).map((schema) => schema.toLowerCase()));
    return (await this.constant('SHOW SCHEMAS')).map((row) => String(row.databasename ?? row.namespace ?? row.schema_name ?? Object.values(row)[0] ?? ''))
      .filter((schema) => IDENTIFIER.test(schema) && schema.toLowerCase() !== 'information_schema' && (!wanted.size || wanted.has(schema.toLowerCase())));
  }

  /** Decision 73: is the connection's SQL warehouse stopped? Read-only REST call; it never starts the warehouse. */
  async warehouseStopped(): Promise<boolean> {
    const warehouse = HTTP_PATH.exec(this.credential.httpPath)![1]!;
    const fetcher = this.fetcher ?? (globalThis.fetch as unknown as FetchLike);
    const signal = AbortSignal.timeout(this.timeouts.connect);
    let token = this.credential.token;
    try {
      if (this.credential.authMethod === 'oauth_m2m') {
        const basic = Buffer.from(`${this.credential.clientId}:${this.credential.clientSecret}`).toString('base64');
        const issued = await fetcher(`https://${this.credential.host}/oidc/v1/token`, { method: 'POST', headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials&scope=all-apis', signal });
        if (!issued.ok) throw typedError('source_login_failed', 'source_login_failed');
        token = String(((await issued.json()) as { access_token?: unknown }).access_token ?? '');
      }
      const response = await fetcher(`https://${this.credential.host}/api/2.0/sql/warehouses/${warehouse}`, { method: 'GET', headers: { authorization: `Bearer ${token}` }, signal });
      if (response.status === 401 || response.status === 403) throw typedError('source_login_failed', 'source_login_failed');
      if (!response.ok) throw typedError('source_unreachable', 'source_unreachable');
      return ['STOPPED', 'STOPPING', 'DELETED', 'DELETING'].includes(String(((await response.json()) as { state?: unknown }).state ?? '').toUpperCase());
    } catch (error) { throw sourceError(error); }
  }

  private async catalog(): Promise<void> {
    this.tables.clear(); this.columnsByTable.clear();
    if (this.hive) { await this.hiveCatalog(); return; }
    const limit = this.maxCatalogRows + 1;
    const scope = this.schemaFilter('table_schema');
    const tables = await this.run({ sql: `SELECT table_schema, table_name, table_type, table_owner, created, last_altered FROM information_schema.tables WHERE table_schema <> 'information_schema'${scope.clause} ORDER BY table_schema, table_name LIMIT ${limit}`, binds: scope.binds, allow: ['information_schema.tables'], data: false });
    if (tables.length > this.maxCatalogRows) throw new Error('databricks_connector_result_limit_exceeded');
    const columns = await this.run({ sql: `SELECT table_schema, table_name, column_name, data_type, is_nullable, comment FROM information_schema.columns WHERE table_schema <> 'information_schema'${scope.clause} ORDER BY table_schema, table_name, ordinal_position LIMIT ${limit}`, binds: scope.binds, allow: ['information_schema.columns'], data: false });
    if (columns.length > this.maxCatalogRows) throw new Error('databricks_connector_result_limit_exceeded');
    for (const row of tables) {
      const tableType = String(row.table_type ?? '').toUpperCase();
      this.tables.set(`${String(row.table_schema)}.${String(row.table_name)}`, { schema: String(row.table_schema), name: String(row.table_name), type: /VIEW/.test(tableType) ? 'view' : 'table', tableType,
        owner: text(row.table_owner), created: epochSeconds(row.created), changed: row.last_altered === null || row.last_altered === undefined ? null : String(row.last_altered instanceof Date ? row.last_altered.toISOString() : row.last_altered) });
    }
    for (const row of columns) {
      const qualifiedName = `${String(row.table_schema)}.${String(row.table_name)}`;
      if (!this.tables.has(qualifiedName)) continue;
      this.columnsByTable.set(qualifiedName, [...(this.columnsByTable.get(qualifiedName) ?? []), { name: String(row.column_name), dataType: String(row.data_type ?? '').toUpperCase(), isNullable: String(row.is_nullable).toUpperCase() !== 'NO', comment: text(row.comment) }]);
    }
  }

  /** hive_metastore (from the source): SHOW TABLES and SHOW VIEWS per schema, DESCRIBE TABLE EXTENDED per object. */
  private async hiveCatalog(): Promise<void> {
    let listed = 0;
    for (const schema of await this.hiveSchemas()) {
      const views = new Set((await this.constant(`SHOW VIEWS IN ${quote(schema)}`)).map((row) => String(row.viewname ?? row.view_name ?? '').toLowerCase()));
      for (const row of await this.constant(`SHOW TABLES IN ${quote(schema)}`)) {
        if (String(row.istemporary ?? 'false').toLowerCase() === 'true') continue;
        const name = String(row.tablename ?? row.table_name ?? '');
        if (!IDENTIFIER.test(name)) continue;
        if (++listed > this.maxCatalogRows) throw new Error('databricks_connector_result_limit_exceeded');
        const detail = await this.constant(`DESCRIBE TABLE EXTENDED ${quote(schema)}.${quote(name)}`);
        const columns: Column[] = []; let section = false; const info = new Map<string, string>();
        for (const item of detail) {
          const field = String(item.col_name ?? ''); const value = String(item.data_type ?? '');
          if (!field || field.startsWith('#')) { section = true; continue; }
          if (section) info.set(field.toLowerCase(), value);
          else columns.push({ name: field, dataType: baseType(value), isNullable: true, comment: text(item.comment) || null });
        }
        const view = views.has(name.toLowerCase()) || /VIEW/i.test(info.get('type') ?? '');
        this.tables.set(`${schema}.${name}`, { schema, name, type: view ? 'view' : 'table', tableType: view ? 'VIEW' : (info.get('type') ?? 'TABLE').toUpperCase(), owner: info.get('owner') ?? null, created: epochSeconds(info.get('created time')), changed: null });
        this.columnsByTable.set(`${schema}.${name}`, columns);
      }
    }
  }

  async discover(input: { mode: 'profile' | 'nightly'; scope?: ConnectorScope; known?: ReadonlyMap<string, string> }): Promise<DiscoveryResult> {
    // Decision 73: catalog reads need a running warehouse, so a nightly run checks first and stops before any of them.
    if (input.mode === 'nightly' && !input.scope?.policy?.resumeWarehouseForNightly && await this.warehouseStopped()) throw new Error('source_warehouse_suspended');
    await this.catalog();
    const result: DiscoveryResult = { objects: [], listOnlyObjects: [], excludedObjects: [], inaccessibleObjects: [], coverage: { listed: 0, accessible: 0, inaccessible: 0 }, unchanged: 0, unchangedObjects: [], signatures: {} };
    for (const [qualifiedName, table] of this.tables) {
      result.coverage.listed++;
      const mode = objectScope(input.scope, qualifiedName, table.type);
      if (mode === 'exclude') { result.excludedObjects.push({ qualifiedName, type: table.type }); continue; }
      if (mode === 'list_only') { result.listOnlyObjects.push({ qualifiedName, type: table.type }); continue; }
      result.coverage.accessible++;
      // K11, as in postgres.ts: the columns and, for base tables, the catalog's change marker. Unity Catalog records when
      // a table last changed (last_altered), which is free to read, where a row count is not; hive_metastore has neither,
      // so its tables are always profiled again.
      const changed = table.type === 'view' ? 'view' : table.changed;
      const columns = this.columnsByTable.get(qualifiedName) ?? [];
      const signature = createHash('sha256').update(JSON.stringify({ rows: changed, columns: columns.map(({ name, dataType, isNullable, comment }) => ({ column_name: name, data_type: dataType, is_nullable: isNullable, comment })) })).digest('hex');
      result.signatures![qualifiedName] = signature;
      const object: DiscoveredObject = { assetKey: keyFor(qualifiedName), qualifiedName, type: table.type, scopeMode: 'profile' };
      const previous = input.known?.get(qualifiedName) ?? this.seen.get(qualifiedName);
      this.seen.set(qualifiedName, signature);
      if (input.mode === 'nightly' && previous === signature && changed !== null && changed !== 'view') { result.unchanged++; result.unchangedObjects.push(object); continue; }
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

  /** A table's row count from its statistics (DESCRIBE TABLE EXTENDED: "N bytes, M rows" after ANALYZE), or null. */
  private async catalogRows(table: Table): Promise<number | null> {
    if (table.type === 'view' || !IDENTIFIER.test(table.schema) || !IDENTIFIER.test(table.name)) return null;
    const detail = await this.constant(`DESCRIBE TABLE EXTENDED ${quote(table.schema)}.${quote(table.name)}`);
    const statistics = detail.find((row) => String(row.col_name ?? '').toLowerCase() === 'statistics');
    const rows = /(\d+)\s+rows/i.exec(String(statistics?.data_type ?? ''));
    return rows ? catalogEstimate(Number(rows[1])) : null;
  }

  async profile(assetKey: string, scope?: ConnectorScope): Promise<ObjectProfile> {
    const [qualifiedName, table] = this.find(assetKey);
    if (objectScope(scope, qualifiedName, table.type) !== 'profile') throw new Error('object_out_of_scope');
    const columns = (this.columnsByTable.get(qualifiedName) ?? []).filter((column) => columnScope(scope, qualifiedName, column.name) !== 'exclude');
    const from = this.fullName(table); const allow = this.allow(table);
    let limited: 'timeout' | undefined;
    const timedOut = (error: unknown) => (error as Error)?.message === 'source_query_timeout';
    // Decision 59: the size comes from the table's statistics (no scan); otherwise it is counted. A Delta table answers
    // COUNT(*) from its transaction log, without reading the data files.
    let estimate: number | null = null;
    try { estimate = await this.catalogRows(table); } catch (error) { if (!timedOut(error)) throw error; limited = 'timeout'; }
    let rowCount: number | null = null; let rowCountEstimated = false;
    if (estimate !== null && estimate > this.limits.exactCountLimit) { rowCount = estimate; rowCountEstimated = true; }
    else {
      try { const counted = (await this.run({ sql: `SELECT COUNT(*) AS row_count FROM ${from}`, allow, data: true }))[0]?.row_count; rowCount = counted === null || counted === undefined ? null : Number(counted); }
      catch (error) { if (!timedOut(error)) throw error; limited = 'timeout'; if (estimate !== null) { rowCount = estimate; rowCountEstimated = true; } }
    }
    // TABLESAMPLE (n PERCENT) on tables reads a share of the files, never the full table; a view is read with a row limit.
    const sampled = (wanted: number) => { const percent = table.type === 'table' ? samplePercent(rowCount, wanted) : null; return percent === null ? '' : ` TABLESAMPLE (${Math.min(100, percent)} PERCENT)`; };
    // Bounded text samples feed the sensitivity detector only and are discarded here (decision 41, contract 7).
    const samples = new Map<string, string[]>();
    const isText = (column: Column) => TEXT_TYPES.has(baseType(column.dataType));
    const textColumns = rowCount === null ? [] : columns.filter((column) => !columnScope(scope, qualifiedName, column.name) && isText(column));
    try {
      if (textColumns.length) {
        const rows = await this.run({ sql: `SELECT ${textColumns.map((column, index) => `CAST(${quote(column.name)} AS STRING) AS \`t${index}\``).join(', ')} FROM ${from}${sampled(this.limits.sensitivitySampleRows)} LIMIT ${this.limits.sensitivitySampleRows}`, allow, data: true });
        textColumns.forEach((column, index) => samples.set(column.name, rows.map((row) => row[`t${index}`]).filter((value): value is string => typeof value === 'string').map((value) => value.slice(0, 400)).slice(0, SENSITIVITY_VALUES)));
        const sparse = textColumns.filter((column) => samples.get(column.name)!.length < SENSITIVITY_MIN_VALUES && (rowCount ?? 0) > samples.get(column.name)!.length);
        if (sparse.length) {
          const more = await this.run({ sql: `SELECT ${sparse.map((column, index) => `CAST(${quote(column.name)} AS STRING) AS \`s${index}\``).join(', ')} FROM ${from}${sampled(this.limits.statisticsSampleRows)} WHERE ${sparse.map((column) => `${quote(column.name)} IS NOT NULL`).join(' OR ')} LIMIT ${this.limits.sensitivitySampleRows}`, allow, data: true });
          sparse.forEach((column, index) => samples.set(column.name, [...samples.get(column.name)!, ...more.map((row) => row[`s${index}`]).filter((value): value is string => typeof value === 'string')].slice(0, SENSITIVITY_VALUES)));
        }
      }
    } catch (error) { if (!timedOut(error)) throw error; limited = 'timeout'; samples.clear(); }
    const masked = (name: string) => columnScope(scope, qualifiedName, name) === 'mask';
    const classified = new Map(columns.map((column) => [column.name, classifyColumn({ name: column.name, declaredTags: masked(column.name) ? ['personal'] : [], sample: samples.get(column.name) ?? [] })] as const));
    // Statistics on untagged scalar columns only (contract 7): exact on a small table; on a large one from a capped
    // sample, marked as estimates, and a distinct count from a sample is never reported.
    const measurable = !limited && rowCount !== null && rowCount > 0 ? columns.filter((column) => !classified.get(column.name)!.tags.length && !columnScope(scope, qualifiedName, column.name) && MEASURABLE.has(baseType(column.dataType))) : [];
    const statistics = new Map<string, ColumnStatistics>();
    if (measurable.length) {
      const estimated = rowCountEstimated || rowCount! > this.limits.statisticsSampleRows;
      const parts = measurable.flatMap((column, index) => { const ref = quote(column.name); return [`COUNT(${ref}) AS \`n${index}\``, ...(estimated ? [] : [`COUNT(DISTINCT ${ref}) AS \`d${index}\``]), isText(column) ? `AVG(LENGTH(${ref})) AS \`l${index}\`` : `CAST(NULL AS DOUBLE) AS \`l${index}\``]; });
      const source = estimated ? `(SELECT ${measurable.map((column) => quote(column.name)).join(', ')} FROM ${from}${sampled(this.limits.statisticsSampleRows)} LIMIT ${this.limits.statisticsSampleRows}) AS sampled` : from;
      let measured: Record<string, unknown> | undefined;
      try { measured = (await this.run({ sql: `SELECT COUNT(*) AS \`total\`, ${parts.join(', ')} FROM ${source}`, allow, data: true }))[0]; }
      catch (error) { if (!timedOut(error)) throw error; limited = 'timeout'; }
      const total = Number(measured?.total ?? 0);
      if (measured && total > 0) measurable.forEach((column, index) => statistics.set(column.name, { nullRate: 1 - Number(measured![`n${index}`]) / total, distinctCount: estimated ? null : Number(measured![`d${index}`]), averageLength: measured![`l${index}`] === null || measured![`l${index}`] === undefined ? null : Number(measured![`l${index}`]), ...(estimated ? { estimated: true } : {}) }));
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

  /** Declared foreign keys (Unity Catalog records but does not enforce them); hive_metastore has none. */
  async structuralReferences(scope?: ConnectorScope) {
    if (this.hive) return [];
    const filter = this.schemaFilter('f.table_schema');
    const rows = await this.run({ sql: `SELECT f.table_schema AS from_schema, f.table_name AS from_table, f.column_name AS from_column, p.table_schema AS to_schema, p.table_name AS to_table, p.column_name AS to_column FROM information_schema.referential_constraints r JOIN information_schema.key_column_usage f ON f.constraint_schema = r.constraint_schema AND f.constraint_name = r.constraint_name JOIN information_schema.key_column_usage p ON p.constraint_schema = r.unique_constraint_schema AND p.constraint_name = r.unique_constraint_name AND p.ordinal_position = f.position_in_unique_constraint WHERE f.table_schema <> 'information_schema'${filter.clause} ORDER BY from_schema, from_table, from_column LIMIT ${this.maxCatalogRows + 1}`, binds: filter.binds, allow: ['information_schema.referential_constraints', 'information_schema.key_column_usage'], data: false });
    if (rows.length > this.maxCatalogRows) throw new Error('databricks_connector_result_limit_exceeded');
    const permits = (table: string, column: string) => objectScope(scope, table, 'table') === 'profile' && !columnScope(scope, table, column);
    return rows.map((row) => ({ from: `${String(row.from_schema)}.${String(row.from_table)}`, to: `${String(row.to_schema)}.${String(row.to_table)}`, fromColumn: String(row.from_column), toColumn: String(row.to_column), evidenceMethod: 'declared' as const }))
      .filter((item) => permits(item.from, item.fromColumn) && permits(item.to, item.toColumn));
  }

  /** Distinct values for the ID agent; with sample, only values the consistent rule keeps (decision 61), selected in SQL. */
  async distinctValues(qualifiedName: string, column: string, limit: number, options: { sample?: boolean } = {}): Promise<string[] | null> {
    const table = this.tables.get(qualifiedName); if (!table) throw new Error('asset_not_found');
    if (!(this.columnsByTable.get(qualifiedName) ?? []).some((item) => item.name === column)) throw new Error('column_not_found');
    const value = `CAST(${quote(column)} AS STRING)`;
    const rows = await this.run({ sql: `SELECT DISTINCT ${value} AS \`v\` FROM ${this.fullName(table)} WHERE ${quote(column)} IS NOT NULL${options.sample ? ` AND ${databricksIdSampleCondition(value)}` : ''} LIMIT ${limit + 1}`, allow: this.allow(table), data: true });
    if (rows.length > limit) return null;
    const values = rows.map((row) => String(row.v));
    return options.sample ? values.filter(inIdSample) : values;
  }

  async viewDefinitions(): Promise<Array<{ qualifiedName: string; schema: string; definition: string | null }>> {
    if (this.hive) return [...this.tables].filter(([, table]) => table.type === 'view').map(([qualifiedName, table]) => ({ qualifiedName, schema: table.schema, definition: null }));
    const scope = this.schemaFilter('table_schema');
    const rows = await this.run({ sql: `SELECT table_schema, table_name, view_definition FROM information_schema.views WHERE table_schema <> 'information_schema'${scope.clause} ORDER BY table_schema, table_name LIMIT ${this.maxCatalogRows + 1}`, binds: scope.binds, allow: ['information_schema.views'], data: false });
    if (rows.length > this.maxCatalogRows) throw new Error('databricks_connector_result_limit_exceeded');
    // Unity Catalog shows a view's text to principals who can read it; otherwise it is null (withheld, not encrypted).
    return rows.map((row) => ({ qualifiedName: `${String(row.table_schema)}.${String(row.table_name)}`, schema: String(row.table_schema), definition: text(row.view_definition) || null }));
  }

  private async routineRows() {
    if (this.hive) return { routines: [] as Array<Record<string, unknown>>, parameters: [] as Array<Record<string, unknown>>, returned: [] as Array<Record<string, unknown>> };
    const limit = this.maxCatalogRows + 1;
    const scope = this.schemaFilter('routine_schema'); const specific = this.schemaFilter('specific_schema');
    const routines = await this.run({ sql: `SELECT specific_schema, specific_name, routine_schema, routine_name, routine_type, routine_definition, routine_owner, created FROM information_schema.routines WHERE routine_schema <> 'information_schema'${scope.clause} ORDER BY routine_schema, routine_name LIMIT ${limit}`, binds: scope.binds, allow: ['information_schema.routines'], data: false });
    const parameters = await this.run({ sql: `SELECT specific_schema, specific_name, parameter_name, full_data_type, parameter_mode, ordinal_position FROM information_schema.parameters WHERE specific_schema <> 'information_schema'${specific.clause} ORDER BY specific_schema, specific_name, ordinal_position LIMIT ${limit}`, binds: specific.binds, allow: ['information_schema.parameters'], data: false });
    const returned = await this.run({ sql: `SELECT specific_schema, specific_name, column_name, full_data_type, ordinal_position FROM information_schema.routine_columns WHERE specific_schema <> 'information_schema'${specific.clause} ORDER BY specific_schema, specific_name, ordinal_position LIMIT ${limit}`, binds: specific.binds, allow: ['information_schema.routine_columns'], data: false });
    if ([routines, parameters, returned].some((rows) => rows.length > this.maxCatalogRows)) throw new Error('databricks_connector_result_limit_exceeded');
    return { routines, parameters, returned };
  }

  /** Functions (Unity Catalog has no stored procedures in INFORMATION_SCHEMA): their parameters and, for table functions,
   *  their returned columns, listed apart (decision 64). */
  async routines(): Promise<Routine[]> {
    const { routines, parameters, returned } = await this.routineRows();
    const by = (rows: Array<Record<string, unknown>>) => { const map = new Map<string, Array<Record<string, unknown>>>(); for (const row of rows) { const key = `${String(row.specific_schema)}.${String(row.specific_name)}`; map.set(key, [...(map.get(key) ?? []), row]); } return map; };
    const parametersBy = by(parameters); const returnedBy = by(returned);
    return routines.map((row) => {
      const key = `${String(row.specific_schema)}.${String(row.specific_name)}`;
      const kind = String(row.routine_type ?? '').toUpperCase() === 'PROCEDURE' ? 'procedure' as const : 'function' as const;
      const returns = (returnedBy.get(key) ?? []).map((item) => ({ name: String(item.column_name), dataType: String(item.full_data_type ?? '') }));
      return { qualifiedName: `${String(row.routine_schema)}.${String(row.routine_name)}`, kind, definition: text(row.routine_definition) || null, encrypted: false,
        parameters: (parametersBy.get(key) ?? []).map((item) => ({ name: String(item.parameter_name), dataType: String(item.full_data_type ?? ''), mode: String(item.parameter_mode ?? 'IN').toUpperCase() === 'OUT' ? 'out' as const : String(item.parameter_mode ?? '').toUpperCase() === 'INOUT' ? 'inout' as const : 'in' as const })),
        ...(returns.length ? { returns } : {}) };
    });
  }

  /** Owners and creation order of tables, views and functions (decision 62). */
  async objectOrigins(): Promise<ObjectOrigin[]> {
    if (!this.tables.size) await this.catalog();
    const { routines } = await this.routineRows();
    return [...[...this.tables].map(([qualifiedName, table]) => ({ qualifiedName, owner: table.owner, createdOrder: table.created })),
      ...routines.map((row) => ({ qualifiedName: `${String(row.routine_schema)}.${String(row.routine_name)}`, owner: text(row.routine_owner), createdOrder: epochSeconds(row.created) }))];
  }

  async categoryValues(table: string, column: string): Promise<{ sql: string; values: string[] } | undefined> {
    const target = this.tables.get(table);
    if (!target || !(this.columnsByTable.get(table) ?? []).some((field) => field.name === column && TEXT_TYPES.has(baseType(field.dataType)))) return;
    const sql = `SELECT DISTINCT ${quote(column)} AS \`value\` FROM ${this.fullName(target)} WHERE ${quote(column)} IS NOT NULL ORDER BY \`value\` LIMIT 101`;
    const rows = await this.run({ sql, allow: this.allow(target), data: true });
    return { sql, values: rows.map((row) => String(row.value)) };
  }

  async queryAggregate(assetKey: string, metric: 'count') {
    if (metric !== 'count') throw new Error('connector_query_not_supported');
    const [, table] = this.find(assetKey);
    const rows = await this.run({ sql: `SELECT COUNT(*) AS \`value\` FROM ${this.fullName(table)}`, allow: this.allow(table), data: true });
    return { metric: 'count' as const, value: Number(rows[0]?.value ?? 0) };
  }

  /** The typed query intents of sql-server.ts, in Databricks SQL, every value bound (contract 3). */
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
    const cellSize = includeCellSize ? ', COUNT(*) AS `cell_size`' : '';
    let sql: string; let allow: string[];
    if (intent.kind === 'count' || intent.kind === 'compare_aggregates') {
      const target = object(intent.table); allow = this.allow(target);
      sql = `SELECT ${intent.kind === 'count' ? 'COUNT(*)' : aggregate(target, intent.aggregate)} AS \`value\`${cellSize} FROM ${this.fullName(target)} LIMIT 1`;
    } else if (intent.kind === 'filtered_count') {
      const target = object(intent.table); allow = this.allow(target); const col = column(target, intent.column); const clauses: string[] = [];
      if (intent.operator === 'is_not_null') clauses.push(`${col} IS NOT NULL`);
      else { clauses.push(`${col} ${operator(intent.operator)} ${bind(intent.value)}`); if (intent.upperExclusive !== undefined) { if (intent.operator !== 'gte' || typeof intent.upperExclusive !== 'string') throw new Error('analytic_query_intent_invalid'); clauses.push(`${col} < ${bind(intent.upperExclusive)}`); } }
      clauses.push(...conditions(intent.filters, () => ({ target, alias: '' })));
      sql = `SELECT COUNT(*) AS \`value\`${cellSize} FROM ${this.fullName(target)}${where(clauses)} LIMIT 1`;
    } else if (intent.kind === 'group_by') {
      const target = object(intent.table); allow = this.allow(target); const group = column(target, intent.groupBy); const expression = aggregate(target, intent.aggregate);
      const direction = intent.order === 'desc' ? 'DESC' : 'ASC'; const order = intent.orderBy === 'value' ? `\`value\` ${direction}, ${group} ASC` : `${group} ${direction}`;
      const limit = Math.min(Number(intent.limit) || this.maxRows, 100);
      sql = `SELECT CAST(${group} AS STRING) AS \`group_value\`, ${expression} AS \`value\`${cellSize} FROM ${this.fullName(target)}${where(conditions(intent.filters, () => ({ target, alias: '' })))} GROUP BY ${group} ORDER BY ${order} LIMIT ${limit}`;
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
      const cell = zero && includeCellSize ? `, COUNT(l.${lcol}) AS \`cell_size\`` : cellSize;
      if (intent.kind === 'join_aggregate') sql = `SELECT ${expression} AS \`value\`${cell}${fromClause}${whereClause} LIMIT 1`;
      else {
        const target = intent.groupByTable === 'left' ? left : right; const alias = intent.groupByTable === 'left' ? 'l.' : 'r.';
        const group = `${alias}${column(target, intent.groupBy)}`; const key = intent.groupKey ? `${alias}${column(target, intent.groupKey)}` : null;
        const direction = intent.order === 'desc' ? 'DESC' : 'ASC'; const limit = Math.min(Number(intent.limit) || 100, 100);
        sql = `SELECT CAST(${group} AS STRING) AS \`group_value\`, ${key ? `CAST(${key} AS STRING) AS \`group_key\`, ` : ''}${expression} AS \`value\`${cell}${fromClause}${whereClause} GROUP BY ${group}${key ? `, ${key}` : ''} ORDER BY \`value\` ${direction}, ${key ? key : '`group_value`'} ASC LIMIT ${limit}`;
      }
    } else if (intent.kind === 'average_count_by') {
      const target = object(intent.table); allow = this.allow(target); const entity = column(target, intent.entityColumn); const group = column(target, intent.groupBy); const limit = Math.min(Number(intent.limit) || 100, 100);
      sql = `SELECT \`group_value\`, AVG(CAST(\`entity_count\` AS DOUBLE)) AS \`value\`${includeCellSize ? ', COUNT(*) AS `cell_size`' : ''} FROM (SELECT ${group} AS \`group_sort\`, CAST(${group} AS STRING) AS \`group_value\`, ${entity} AS \`entity_key\`, COUNT(*) AS \`entity_count\` FROM ${this.fullName(target)} GROUP BY ${group}, ${entity}) AS entity_counts GROUP BY \`group_sort\`, \`group_value\` ORDER BY \`group_sort\` LIMIT ${limit}`;
    } else throw new Error('analytic_query_intent_invalid');
    const rows = await this.run({ sql, binds, allow, data: true });
    if (rows.length > this.maxRows) throw new Error('databricks_connector_result_limit_exceeded');
    return { sql, rows };
  }

  /** The cross-source reader (#92): one guarded projection grouped at the source, its hex keys decoded here. Aborting
   *  discards the session, which cancels the running operation. */
  async *readJoinInput(input: JoinProjection, signal: AbortSignal, scope?: ConnectorScope) {
    signal.throwIfAborted();
    const table = this.tables.get(input.table);
    if (!table) throw new Error('asset_not_found');
    const columns = new Set((this.columnsByTable.get(input.table) ?? []).map((column) => column.name));
    const {sql,binds} = compileJoinProjection(input, this.fullName(table), columns, table.type, scope, 'databricks');
    const stop = () => { const opening = this.opened; if (opening) void opening.then((open) => this.discard(open), () => undefined); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      const rows = await this.run({ sql, binds, allow: this.allow(table), data: true });
      for (const row of rows) { signal.throwIfAborted(); yield projectionGroup(decodeHexProjection(row), input.inputRows); }
    } finally { signal.removeEventListener('abort', stop); }
  }

  async close(): Promise<void> {
    const opening = this.opened; this.opened = null;
    if (!opening) return;
    try {
      const open = await opening;
      await withSourceDeadline((async () => { await open.session.close().catch(() => undefined); await open.client.close().catch(() => undefined); })(), this.timeouts.connect, 'source_close_timeout');
    } catch { /* closing never fails the caller */ }
  }
}

export function createDatabricksConnector(input: DatabricksConnectorInput) { return new DatabricksConnector(input); }

/** Why a login is not read-only (decision 75). Snowflake and Databricks report it as a warning the person can accept
 *  ("Connect anyway"); PostgreSQL and SQL Server still refuse such logins. Every statement goes through the SQL guard either way. */
export type WriteAccessReason = 'administrative_role' | 'write_privileges' | 'owns_objects';
export type ConnectionTestResult =
  | { ok: true; capabilities: ['discover', 'profile']; readOnly: true }
  | { ok: true; capabilities: ['discover', 'profile']; readOnly: false; writeAccess: { reason: WriteAccessReason } };

/** The steps of a connection test, named in the message when a failure has no specific reason of its own. */
export type ConnectionTestStep = 'connecting' | 'checking_role' | 'reading_catalog';
/** A failed connection test. `message` is the code the API returns and the web turns into a plain sentence;
 *  `logReason` is a sanitized cause for the server log only (no account, host, user, path, token or key). */
export type ConnectionTestFailure = Error & { code: string; step: ConnectionTestStep; logReason: string };
export function connectionTestFailure(code: string, step: ConnectionTestStep, logReason = ''): ConnectionTestFailure {
  return Object.assign(new Error(code), { code, step, logReason });
}
export function isConnectionTestFailure(error: unknown): error is ConnectionTestFailure {
  return error instanceof Error && typeof (error as { step?: unknown }).step === 'string' && typeof (error as { logReason?: unknown }).logReason === 'string';
}

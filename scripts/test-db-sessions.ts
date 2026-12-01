/**
 * Which sessions on the test database the reset may end (CI on #118, 1 Dec 2026). PostgreSQL 16 lets a non-superuser end
 * only sessions of roles it may signal; an autovacuum worker has no role and counts as a superuser process, so ending
 * every session failed whenever autovacuum was cleaning the test database ("autovacuum: VACUUM graph.assertions").
 * - Our own roles' sessions are ended.
 * - Autovacuum workers are left to DROP DATABASE, which ends them itself.
 * - Anything else is waited for, and named if it stays.
 */
export const OWN_ROLES = ['si_app', 'si_worker', 'si_migrate', 'si_admin', 'si_backup'] as const;
export type Session = { pid: number; usename: string | null; backend_type: string };
export function sessionsToHandle(sessions: Session[]): { end: number[]; leaveToDrop: number[]; waitFor: Session[] } {
  const own = new Set<string>(OWN_ROLES);
  return {
    end: sessions.filter((session) => session.usename !== null && own.has(session.usename)).map((session) => session.pid),
    leaveToDrop: sessions.filter((session) => session.backend_type === 'autovacuum worker').map((session) => session.pid),
    waitFor: sessions.filter((session) => !(session.usename !== null && own.has(session.usename)) && session.backend_type !== 'autovacuum worker'),
  };
}
export const describeBlocking = (database: string, sessions: Session[]) =>
  `Cannot reset ${database}: ${sessions.length} other session${sessions.length === 1 ? '' : 's'} still connected after 30 s (${[...new Set(sessions.map((session) => `role ${session.usename ?? 'none'}, ${session.backend_type}`))].join('; ')}). Close ${sessions.length === 1 ? 'it' : 'them'} and run the reset again.`;

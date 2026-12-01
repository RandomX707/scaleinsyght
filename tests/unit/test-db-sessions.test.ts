import { describe, expect, it } from 'vitest';
import { describeBlocking, sessionsToHandle } from '../../scripts/test-db-sessions.js';

// CI on #118 (1 Dec 2026): the reset tried to end every session and PostgreSQL refused to let si_admin end
// "autovacuum: VACUUM graph.assertions", whose worker has no role and counts as a superuser process.
describe('test database reset: which sessions it ends', () => {
  it('ends our roles, leaves autovacuum to DROP DATABASE, and waits for anything else', () => {
    const plan = sessionsToHandle([
      { pid: 1, usename: 'si_app', backend_type: 'client backend' }, { pid: 2, usename: 'si_worker', backend_type: 'client backend' },
      { pid: 299, usename: null, backend_type: 'autovacuum worker' }, { pid: 7, usename: 'postgres', backend_type: 'client backend' },
    ]);
    expect(plan.end).toEqual([1, 2]);
    expect(plan.leaveToDrop).toEqual([299]);
    expect(plan.waitFor.map((session) => session.pid)).toEqual([7]);
  });
  it('an autovacuum worker alone does not block the reset', () => {
    expect(sessionsToHandle([{ pid: 299, usename: null, backend_type: 'autovacuum worker' }]).waitFor).toEqual([]);
  });
  it('names the blocking role when it cannot proceed', () => {
    expect(describeBlocking('si_test', [{ pid: 7, usename: 'postgres', backend_type: 'client backend' }]))
      .toBe('Cannot reset si_test: 1 other session still connected after 30 s (role postgres, client backend). Close it and run the reset again.');
  });
});

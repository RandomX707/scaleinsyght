// v1 readiness B9: the load test on the PostgreSQL and scale testbeds, with the testbed's servers and replay. Run with
// `pnpm test:load:concurrent` (or under the testbed lock in the tb worktree); never part of the regular testbed pass.
import base from './playwright.testbed.config.js';
export default { ...base, testMatch: 'load-ten-people.spec.ts', timeout: 1_800_000 };

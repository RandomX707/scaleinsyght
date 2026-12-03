import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// Decision 85 (3): only download steps may retry. Lint, typecheck and tests fail on their first failure.
const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
const retried = workflow.split('\n').filter((line) => line.includes('ci-retry.sh')).map((line) => line.replace(/^.*ci-retry\.sh\s+/, '').trim());

const DOWNLOADS = [
  /^sudo curl .*https:\/\/www\.postgresql\.org\/media\/keys\//,
  /^sudo apt-get update$/,
  /^sudo apt-get install -y postgresql-client-16$/,
  /^corepack install$/,
  /^pnpm install --frozen-lockfile$/,
  /^pnpm exec playwright install --with-deps chromium$/,
  /^pnpm exec playwright install-deps chromium$/,
];

it('retries only the decided download steps', () => {
  expect(retried.length).toBeGreaterThan(0);
  for (const command of retried) expect(DOWNLOADS.some((allowed) => allowed.test(command)), command).toBe(true);
});

it('never retries lint, typecheck, evaluation or any test step', () => {
  const checks = workflow.split('\n').filter((line) => /pnpm (lint|typecheck|eval:|test)/.test(line));
  expect(checks.length).toBeGreaterThan(5);
  for (const line of checks) expect(line, line).not.toMatch(/ci-retry/);
});

it('makes at most three attempts, 20 seconds apart', () => {
  const script = readFileSync(new URL('../../scripts/ci-retry.sh', import.meta.url), 'utf8');
  expect(script).toMatch(/^attempts=3$/m);
  expect(script).toMatch(/^pause=20$/m);
});

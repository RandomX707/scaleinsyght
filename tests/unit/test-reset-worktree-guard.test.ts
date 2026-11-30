import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const tsx = createRequire(import.meta.url).resolve('tsx');
const reset = resolve('scripts/prepare-test-db.ts');

it('refuses inherited database names and requires a regular worktree .env before connecting', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'test-reset-worktree-'));
  const env = { ...process.env, NODE_OPTIONS: '', SI_TEST_DATABASE: 'si_test_main', DATABASE_URL_ADMIN: 'unused' };
  const run = () => spawnSync(process.execPath, ['--import', tsx, reset], { cwd, env, encoding: 'utf8' });
  try {
    const missing = run();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toBe('');

    writeFileSync(join(cwd, 'other.env'), 'SI_TEST_DATABASE=si_test_main\n');
    symlinkSync('other.env', join(cwd, '.env'));
    const symlinked = run();
    expect(symlinked.status).toBe(1);
    expect(symlinked.stderr).toBe('');

    rmSync(join(cwd, '.env'));
    writeFileSync(join(cwd, '.env'), 'SI_TEST_DATABASE=si_test\n');
    const mismatched = run();
    expect(mismatched.status).toBe(1);
    expect(mismatched.stdout).toBe('');
    expect(mismatched.stderr.trim()).toBe('si_test');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

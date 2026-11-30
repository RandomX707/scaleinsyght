import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { adminUrl, assertRuntimeDatabaseUrl, backupUrl } from '@scaleinsyght/db';

/** Decision 74: the operational roles never run the API or the worker, and only pnpm db:setup uses the superuser. */
const run = promisify(execFile);
const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });
const url = (role: string, database = 'scale_insyght') => `postgresql://${role}:not-a-real-password@127.0.0.1:5432/${database}`;

describe('operational roles (decision 74)', () => {
  it('runtime_database_url_refuses_si_admin_si_backup_and_a_backup_url', () => {
    expect(assertRuntimeDatabaseUrl('DATABASE_URL', { DATABASE_URL: url('si_app') })).toBe(url('si_app'));
    expect(assertRuntimeDatabaseUrl('DATABASE_URL_WORKER', { DATABASE_URL_WORKER: url('si_worker') })).toBe(url('si_worker'));
    expect(() => assertRuntimeDatabaseUrl('DATABASE_URL', { DATABASE_URL: url('si_admin') })).toThrow(/^runtime_role_refused: DATABASE_URL uses si_admin/);
    expect(() => assertRuntimeDatabaseUrl('DATABASE_URL_WORKER', { DATABASE_URL_WORKER: url('si_backup') })).toThrow(/^runtime_role_refused: DATABASE_URL_WORKER uses si_backup/);
    expect(() => assertRuntimeDatabaseUrl('DATABASE_URL', { DATABASE_URL: url('si_app'), DATABASE_URL_BACKUP: url('si_backup') })).toThrow(/DATABASE_URL_BACKUP must never be in the API or worker environment/);
    expect(() => assertRuntimeDatabaseUrl('DATABASE_URL', { DATABASE_URL: url('si_app', 'insyght_dev') })).toThrow(/database_not_allowed/);
    expect(() => assertRuntimeDatabaseUrl('DATABASE_URL', { DATABASE_URL: url('si_admin') })).not.toThrow(/not-a-real-password/);
  });

  it('admin_url_is_si_admin_only_and_never_falls_back_to_the_superuser', () => {
    delete process.env.DATABASE_URL_ADMIN;
    expect(() => adminUrl()).toThrow(/DATABASE_URL_ADMIN is required/);
    process.env.DATABASE_URL_ADMIN = url('postgres', 'postgres');
    expect(() => adminUrl()).toThrow(/must use the si_admin role/);
    process.env.DATABASE_URL_ADMIN = url('si_admin', 'postgres');
    expect(new URL(adminUrl('si_test_cc')).pathname).toBe('/si_test_cc');
    expect(new URL(adminUrl()).pathname).toBe('/postgres');
    expect(() => adminUrl('insyght_dev')).toThrow(/database_not_allowed/);
  });

  it('backup_url_comes_from_its_own_file_never_from_the_environment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'si-backup-env-'));
    process.env.SCALEINSYGHT_BACKUP_ENV = join(dir, 'backup.env');
    process.env.DATABASE_URL_BACKUP = url('si_backup');
    expect(() => backupUrl('scale_insyght')).toThrow(/is missing; run pnpm db:setup/);
    writeFileSync(process.env.SCALEINSYGHT_BACKUP_ENV, `DATABASE_URL_BACKUP=${url('si_app')}\n`);
    expect(() => backupUrl('scale_insyght')).toThrow(/must use the si_backup role/);
    writeFileSync(process.env.SCALEINSYGHT_BACKUP_ENV, `DATABASE_URL_BACKUP=${url('si_backup')}\n`);
    expect(new URL(backupUrl('si_test')).pathname).toBe('/si_test');
    expect(() => backupUrl('insyght_dev')).toThrow(/database_not_allowed/);
  });

  it('the_api_and_worker_refuse_to_start_as_an_operational_role', async () => {
    for (const [entry, key, role] of [['apps/api/src/main.ts', 'DATABASE_URL', 'si_backup'], ['apps/worker/src/main.ts', 'DATABASE_URL_WORKER', 'si_admin']] as const) {
      const started = run('node_modules/.bin/tsx', [entry], { env: { ...saved, [key]: url(role), DATABASE_URL_BACKUP: '' }, timeout: 60_000 });
      await expect(started, entry).rejects.toMatchObject({ stderr: expect.stringContaining(`runtime_role_refused: ${key} uses ${role}`) });
    }
  }, 120_000);

  it('si_backups_url_is_used_only_by_the_backup_step', () => {
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      if (['node_modules', 'dist', 'target', 'results'].includes(entry) || entry.startsWith('.')) return [];
      return statSync(path).isDirectory() ? walk(path) : /\.(ts|tsx|mts|mjs|js|sh|ya?ml|json)$/.test(entry) ? [path] : [];
    });
    const files = [...['scripts', 'testbed', 'tests', 'apps', 'packages'].flatMap(walk), 'package.json', '.env.example', 'compose.yaml', '.github/workflows/ci.yml'];
    const reaches = /backupUrl\(|backupEnvPath\(|DATABASE_URL_BACKUP|backup\.env\b/;
    // The only files that may name si_backup's URL: where it is defined and refused (packages/db), where db:setup creates
    // it, the backup step (the backup drill), the contract that proves si_backup's bounds, and this test.
    const allowed = new Set(['packages/db/src/operational-roles.ts', 'packages/db/src/index.ts', 'scripts/db-setup.ts', 'scripts/backup-drill.ts',
      'tests/contracts/c1_operational_roles_are_bounded.test.ts', 'tests/unit/operational-roles.test.ts']);
    expect(files.filter((file) => !allowed.has(file) && reaches.test(readFileSync(file, 'utf8')))).toEqual([]);
    // Named explicitly: the API, the worker, the test reset and the spend tally never load it.
    for (const file of ['apps/api/src/main.ts', 'apps/api/src/server.ts', 'apps/worker/src/main.ts', 'scripts/prepare-test-db.ts',
      'packages/model-gateway/src/index.ts', 'packages/model-gateway/src/spend-tally.ts', 'tests/support/e2e-api-main.ts', 'tests/support/e2e-worker.ts']) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(reaches);
    }
    // It is never in an .env (which every process loads): not in the example, and db:setup writes it only to its own file.
    expect(readFileSync('.env.example', 'utf8')).not.toMatch(/DATABASE_URL_BACKUP/);
    expect(readFileSync('scripts/db-setup.ts', 'utf8')).not.toMatch(/envPath[^\n]*DATABASE_URL_BACKUP/);
    // The backup drill dumps through it; the restore and the drill's own setup do not.
    const drill = readFileSync('scripts/backup-drill.ts', 'utf8');
    expect(drill.match(/backupUrl\(/g)?.length).toBe(1);
    expect(drill).toMatch(/execFile\('pg_dump',[^\n]*pgEnv\(backupUrl\(sourceName\)\)/);
  });

  it('only_db_setup_reaches_the_superuser', () => {
    const roots = ['scripts', 'testbed', 'tests', 'apps', 'packages'];
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      if (['node_modules', 'dist', 'target', 'results'].includes(entry) || entry.startsWith('.')) return [];
      return statSync(path).isDirectory() ? walk(path) : /\.(ts|tsx|mts|mjs|js)$/.test(entry) ? [path] : [];
    });
    const files = roots.flatMap(walk).filter((file) => file !== 'tests/unit/operational-roles.test.ts');
    // The operating-system account (the local superuser) as a database user, or the superuser URL, outside db:setup.
    const superuser = /userInfo\(\)\.username|process\.env\.(USER|LOGNAME)\b|DATABASE_URL_SUPERUSER/;
    expect(files.filter((file) => file !== 'scripts/db-setup.ts' && superuser.test(readFileSync(file, 'utf8')))).toEqual([]);
    for (const config of ['compose.yaml', '.github/workflows/ci.yml']) {
      const text = readFileSync(config, 'utf8');
      // The superuser URL appears only as DATABASE_URL_SUPERUSER (db:setup, and CI's diagnostics), never as the admin URL.
      expect(text, config).not.toMatch(/DATABASE_URL_ADMIN:\s*postgresql:\/\/postgres:/);
    }
  });
});

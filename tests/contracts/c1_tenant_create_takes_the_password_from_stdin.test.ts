import { afterAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer } from '@scaleinsyght/api/server';
import { withTenant } from '@scaleinsyght/db';

// A deployment creates its first tenant with no terminal (docs/deploy/ec2.md and CI's compose smoke test):
// `pnpm tenant:create --name … --email … --display-name … --password-stdin` reads the password from standard input, so it
// is never in the process list or shell history. The first user is a tenant admin who can sign in.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`);
  const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString();
};
const app = new Pool({ connectionString: url('DATABASE_URL') }); const migrate = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
afterAll(async () => { await app.end(); await migrate.end(); });

describe('tenant:create without a terminal', () => {
  it('c1_tenant_create_takes_the_password_from_stdin_and_the_first_user_is_an_admin_who_can_sign_in', async () => {
    const name = `Stdin ${randomUUID().slice(0, 8)}`; const tenantId = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const password = 'stdin-first-user-password-long';
    const run = (input: string, extra: string[] = []) => spawnSync('pnpm', ['-s', 'exec', 'tsx', 'scripts/tenant-create.ts', '--test', '--name', name, '--email', 'Admin@Stdin.Example', '--display-name', 'First Admin', '--password-stdin', ...extra],
      { input, encoding: 'utf8', env: { ...process.env, PUBLIC_APP_URL: 'https://insyght.example.test' } });
    const created = run(`${password}\n`);
    expect(created.stderr).toBe('');
    expect(created.status).toBe(0);
    expect(created.stdout).toBe(`First user: admin@stdin.example\nSign-in link: https://insyght.example.test/login?tenant=${tenantId}\n`);
    expect(created.stdout).not.toContain(password);
    const admin = await withTenant(migrate, tenantId, async (db) => (await db.query<{ capability_id: string }>(
      "SELECT e.capability_id FROM core.entitlements e JOIN core.users u ON u.tenant_id=e.tenant_id AND u.user_id=e.principal_id WHERE e.tenant_id=$1 AND u.email='admin@stdin.example' AND e.allowed ORDER BY 1", [tenantId])).rows.map((row) => row.capability_id));
    expect(admin).toContain('tenant.admin');
    const server = await buildServer({ pool: app, sessionSecret: 's'.repeat(64), testAccounts: [{ tenantId, email: 'admin@stdin.example' }] });
    try { expect((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email: 'admin@stdin.example', password } })).statusCode).toBe(200); }
    finally { await server.close(); }
    // A short password on stdin is refused like one typed in, and nothing is created.
    const short = spawnSync('pnpm', ['-s', 'exec', 'tsx', 'scripts/tenant-create.ts', '--test', '--name', `${name} b`, '--email', 'b@stdin.example', '--display-name', 'B', '--password-stdin'], { input: 'short\n', encoding: 'utf8' });
    expect(short.status).toBe(1);
    expect(short.stderr).toBe('password_too_short\n');
  }, 60_000);
});

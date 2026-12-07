import { afterAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { buildServer, hashPassword } from '@scaleinsyght/api/server';
import { withTenant } from '@scaleinsyght/db';
import { createTenant } from '../../scripts/tenant-create.js';

// Contract 1: an admin role grants configuration rights. 7 Dec 2026: PUT /api/tenant/settings (tenant time zone and
// self-approval) had no admin check, so any signed-in member could change them. A member can read them, never change them.
config({ path: '.env' });
const url = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; contract tests are never skipped`);
  const parsed = new URL(value); parsed.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return parsed.toString();
};
const app = new Pool({ connectionString: url('DATABASE_URL') }); const migrate = new Pool({ connectionString: url('DATABASE_URL_MIGRATE') });
afterAll(async () => { await app.end(); await migrate.end(); });

describe('contract 1 tenant settings', () => {
  it('c1_tenant_settings_are_changed_by_an_admin_only_and_a_member_is_refused', async () => {
    const tenantId = `settings-${randomUUID()}`; const admin = `admin@${tenantId}.synthetic.example`; const member = `member@${tenantId}.synthetic.example`; const password = 'tenant-settings-password';
    await createTenant(migrate, { tenantId, name: 'Settings', displayName: 'Admin', email: admin, password });
    await withTenant(migrate, tenantId, (db) => db.query('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3)', [tenantId, member, hashPassword(password)]));
    const server = await buildServer({ pool: app, sessionSecret: randomUUID() + randomUUID(), testAccounts: [{ tenantId, email: admin }, { tenantId, email: member }] });
    try {
      const login = async (email: string) => String((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password } })).headers['set-cookie']).split(';')[0]!;
      const [adminCookie, memberCookie] = [await login(admin), await login(member)];
      const change = { allowSelfApproval: true, timeZone: 'Europe/London' };
      // A member reads the settings, is told they are not an admin, and cannot change them.
      expect((await server.inject({ method: 'GET', url: '/api/tenant/settings', headers: { cookie: memberCookie } })).json()).toEqual({ allowSelfApproval: false, timeZone: 'Asia/Kolkata', admin: false });
      const refused = await server.inject({ method: 'PUT', url: '/api/tenant/settings', headers: { cookie: memberCookie }, payload: change });
      expect(refused.statusCode).toBe(403); expect(refused.json()).toEqual({ error: 'admin_required' });
      const stored = await withTenant(migrate, tenantId, async (db) => (await db.query('SELECT allow_self_approval,time_zone FROM core.tenants WHERE tenant_id=$1', [tenantId])).rows[0]);
      expect(stored).toEqual({ allow_self_approval: false, time_zone: 'Asia/Kolkata' });
      // The admin can.
      const saved = await server.inject({ method: 'PUT', url: '/api/tenant/settings', headers: { cookie: adminCookie }, payload: change });
      expect(saved.statusCode).toBe(200); expect(saved.json()).toEqual(change);
      expect((await server.inject({ method: 'GET', url: '/api/tenant/settings', headers: { cookie: adminCookie } })).json()).toEqual({ ...change, admin: true });
    } finally { await server.close(); }
  });
});

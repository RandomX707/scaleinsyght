import { afterAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { Client, Pool } from 'pg';
import { backupUrl } from '@scaleinsyght/db';

/**
 * Decision 74. Non-negotiable 4 governs the runtime roles: si_app and si_worker never bypass RLS and own nothing. The
 * operational roles stay inside their bounds: si_admin creates databases and roles but is not a superuser and cannot
 * bypass RLS; si_backup bypasses RLS but only reads (it cannot insert, update, delete or create anything) and owns
 * nothing. Neither runs the API or the worker (tests/unit/operational-roles.test.ts).
 */
config({ path: '.env' });
const testDatabase = process.env.SI_TEST_DATABASE ?? 'si_test';
const migrateUrl = (() => { const url = new URL(process.env.DATABASE_URL_MIGRATE!); url.pathname = `/${testDatabase}`; return url.toString(); })();
const migrate = new Pool({ connectionString: migrateUrl, max: 1 });

type RoleRow = { rolname: string; rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean; rolinherit: boolean; rolbypassrls: boolean; rolcanlogin: boolean };
const OWNED = `SELECT (SELECT count(*) FROM pg_class WHERE relowner = r.oid) + (SELECT count(*) FROM pg_namespace WHERE nspowner = r.oid)
  + (SELECT count(*) FROM pg_proc WHERE proowner = r.oid) + (SELECT count(*) FROM pg_type WHERE typowner = r.oid AND typrelid = 0)
  + (SELECT count(*) FROM pg_database WHERE datdba = r.oid) AS owned FROM pg_roles r WHERE r.rolname = $1`;

describe('contract 1 operational roles (decision 74)', () => {
  afterAll(async () => { await migrate.end(); });

  it('c1_runtime_roles_cannot_bypass_rls_and_own_nothing', async () => {
    for (const role of ['si_app', 'si_worker']) {
      const attributes = (await migrate.query<RoleRow>('SELECT * FROM pg_roles WHERE rolname = $1', [role])).rows[0]!;
      expect(attributes, role).toMatchObject({ rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false });
      expect(Number((await migrate.query<{ owned: string }>(OWNED, [role])).rows[0]!.owned), `${role} owns nothing`).toBe(0);
    }
  });

  it('c1_si_admin_is_not_a_superuser_and_cannot_bypass_rls', async () => {
    const admin = (await migrate.query<RoleRow>('SELECT * FROM pg_roles WHERE rolname = $1', ['si_admin'])).rows[0]!;
    expect(admin).toMatchObject({ rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolcreatedb: true, rolcreaterole: true });
    // It may act as si_migrate only by SET ROLE: it does not inherit si_migrate's rights.
    const membership = await migrate.query<{ inherit_option: boolean; set_option: boolean }>(`SELECT m.inherit_option, m.set_option FROM pg_auth_members m
      JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member WHERE g.rolname = 'si_migrate' AND r.rolname = 'si_admin'`);
    expect(membership.rows).toEqual([{ inherit_option: false, set_option: true }]);
    const connect = await migrate.query<{ allowed: boolean }>(`SELECT has_database_privilege('si_admin', 'scale_insyght', 'CONNECT') AS allowed`);
    expect(connect.rows[0]!.allowed, 'si_admin cannot connect to the application database').toBe(false);
  });

  it('c1_si_backup_reads_only_and_owns_nothing', async () => {
    const backup = (await migrate.query<RoleRow>('SELECT * FROM pg_roles WHERE rolname = $1', ['si_backup'])).rows[0]!;
    expect(backup).toMatchObject({ rolcanlogin: true, rolsuper: false, rolbypassrls: true, rolcreatedb: false, rolcreaterole: false, rolinherit: false });
    expect(Number((await migrate.query<{ owned: string }>(OWNED, ['si_backup'])).rows[0]!.owned)).toBe(0);

    const client = new Client({ connectionString: backupUrl(testDatabase) });
    await client.connect();
    try {
      // It can read a tenant table whole (BYPASSRLS, pg_read_all_data) ...
      await expect(client.query('SELECT count(*) FROM core.tenants')).resolves.toBeTruthy();
      // ... and can change or create nothing.
      for (const statement of [
        "INSERT INTO core.tenants(tenant_id, name) VALUES ('backup-probe', 'Backup probe')",
        "UPDATE core.tenants SET name = name WHERE false",
        'DELETE FROM core.tenants WHERE false',
        'CREATE TABLE public.backup_probe(id integer)',
        'CREATE TEMPORARY TABLE backup_probe(id integer)',
        'CREATE SCHEMA backup_probe',
        'CREATE FUNCTION public.backup_probe() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$',
        'CREATE ROLE backup_probe',
        'CREATE DATABASE si_backup_probe',
      ]) {
        await expect(client.query(statement), statement).rejects.toMatchObject({ code: '42501' });
      }
    } finally { await client.end(); }
  });
});

import { afterAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { hashPassword } from '@scaleinsyght/api/server';
import { buildTestServer } from '../support/test-api.js';

// GET /api/evaluation read memory.evaluation_cases without setting app.principal_id, which that table's policy compares
// as a uuid. On a pooled connection where an earlier transaction had set it locally, the setting reads '' and the cast
// failed (500, found by the tenant isolation sweep, 9 Dec 2026); on a fresh one the policy matched nothing (always 0).
// The hashes are bytea, and were sent as serialized Buffer objects; they are now hex strings.
config({ path: '.env' });
function testUrl(key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; PostgreSQL contract tests are never skipped`);
  const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString();
}
// One connection, so the second request reuses the one the first request's transaction ran on.
const app = new Pool({ connectionString: testUrl('DATABASE_URL'), max: 1 });
const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE'), max: 1 });
afterAll(async () => { await app.end(); await migrate.end(); });

it('c4_evaluation_cases_are_read_for_the_signed_in_person_on_a_reused_connection', async () => {
  const tenantId = `evaluation-${randomUUID().slice(0, 8)}`; const email = `person@${tenantId}.example`;
  await withTenant(migrate, tenantId, async (db) => {
    await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
    const users = [];
    for (const address of [email, `other@${tenantId}.example`]) users.push((await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3) RETURNING user_id', [tenantId, address, hashPassword('evaluation-password')])).rows[0]!.user_id);
    for (const [index, user] of users.entries()) {
      await db.query("SELECT set_config('app.principal_id',$1,true)", [user]);
      await db.query("INSERT INTO memory.evaluation_cases(tenant_id,principal_id,question_hash,expected_claims) VALUES($1,$2,$3,'[]'::jsonb)", [tenantId, user, `question-${index}`]);
    }
  });
  const server = await buildTestServer({ pool: app, sessionSecret: 'e'.repeat(64), testAccounts: [] });
  try {
    const cookie = String((await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password: 'evaluation-password' } })).headers['set-cookie']).split(';')[0]!;
    expect((await server.inject({ method: 'GET', url: '/api/me/saved-questions', headers: { cookie } })).statusCode).toBe(200);
    const response = await server.inject({ method: 'GET', url: '/api/evaluation', headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ count: 1, questionIds: [Buffer.from('question-0').toString('hex')] });
  } finally { await server.close(); }
});

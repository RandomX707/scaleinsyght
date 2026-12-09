import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { buildTestServer as buildServer } from '../support/test-api.js';
import { hashPassword } from '@scaleinsyght/api/server';

// Contract 1 (v1 readiness, 9 Dec 2026; decision 96): password sign-in is limited per account and per client address.
// After 5 failed attempts for one account, or 20 from one address, within 15 minutes, sign-in is refused with 429 and
// says when to try again; the right password does not get through early. A success clears the account's count.
config({ path: '.env' });
function testUrl(key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; PostgreSQL contract tests are never skipped`);
  const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString();
}
const appPool = new Pool({ connectionString: testUrl('DATABASE_URL'), max: 2 });
const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE'), max: 1 });
const tenantId = `limit-${randomUUID()}`;
const people = ['ana', 'ben', 'cy'].map((name) => `${name}@limit.example`);
let clock = Date.UTC(2026, 11, 9, 12, 0, 0);
const minutes = (count: number) => { clock += count * 60_000; };
type Server = Awaited<ReturnType<typeof buildServer>>;
const servers: Server[] = [];
const build = async (trustedProxies?: string) => { const server = await buildServer({ pool: appPool, sessionSecret: 's'.repeat(64), testAccounts: [], loginLimits: { now: () => clock }, ...(trustedProxies ? { trustedProxies } : {}) }); servers.push(server); return server; };
const login = (server: Server, email: string, password: string, from: string, forwardedFor?: string) => server.inject({
  method: 'POST', url: '/api/auth/login', remoteAddress: from, payload: { tenantId, email, password },
  ...(forwardedFor ? { headers: { 'x-forwarded-for': forwardedFor } } : {}),
});

describe('contract 1 sign-in rate limits', () => {
  beforeAll(async () => {
    await withTenant(migrate, tenantId, async (db) => {
      await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      for (const email of people) await db.query('INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,$3)', [tenantId, email, hashPassword('right-password')]);
    });
  });
  afterAll(async () => { for (const server of servers) await server.close(); await appPool.end(); await migrate.end(); });

  it('c1_five_failed_sign_ins_lock_the_account_for_fifteen_minutes_with_a_clear_message', async () => {
    const server = await build();
    for (let attempt = 0; attempt < 5; attempt++) expect((await login(server, people[0]!, 'wrong', '10.0.0.1')).statusCode).toBe(401);
    // Even the right password, and from another address, until the window has passed.
    const refused = await login(server, people[0]!, 'right-password', '10.0.0.2');
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toEqual({ error: 'too_many_attempts', retryAfterMinutes: 15, message: 'Too many attempts, try again in 15 minutes.' });
    expect(refused.headers['retry-after']).toBe('900');
    expect(refused.headers['set-cookie']).toBeUndefined();
    // Another account on the same address is not affected.
    expect((await login(server, people[1]!, 'right-password', '10.0.0.1')).statusCode).toBe(200);
    minutes(11);
    expect((await login(server, people[0]!, 'right-password', '10.0.0.1')).json()).toMatchObject({ retryAfterMinutes: 4 });
    minutes(4);
    expect((await login(server, people[0]!, 'right-password', '10.0.0.1')).statusCode).toBe(200);
  });

  it('c1_a_successful_sign_in_clears_the_account_count', async () => {
    const server = await build();
    for (let attempt = 0; attempt < 4; attempt++) expect((await login(server, people[2]!, 'wrong', '10.0.1.1')).statusCode).toBe(401);
    expect((await login(server, people[2]!, 'right-password', '10.0.1.1')).statusCode).toBe(200);
    for (let attempt = 0; attempt < 4; attempt++) expect((await login(server, people[2]!, 'wrong', '10.0.1.1')).statusCode).toBe(401);
    expect((await login(server, people[2]!, 'right-password', '10.0.1.1')).statusCode).toBe(200);
  });

  it('c1_twenty_failed_sign_ins_from_one_address_lock_that_address_only', async () => {
    const server = await build();
    // Twenty failures spread over accounts that do not exist, so no account reaches its own limit.
    for (let attempt = 0; attempt < 20; attempt++) expect((await login(server, `nobody-${attempt}@limit.example`, 'wrong', '10.0.2.1')).statusCode).toBe(401);
    const refused = await login(server, people[1]!, 'right-password', '10.0.2.1');
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ error: 'too_many_attempts', retryAfterMinutes: 15 });
    expect((await login(server, people[1]!, 'right-password', '10.0.2.2')).statusCode).toBe(200);
  });

  it('c1_the_client_address_comes_from_the_trusted_proxy_hop_only', async () => {
    // Behind the deployment's proxy (the web container, on the private network) the address is the forwarded one; with no
    // trusted proxy a forwarded header is ignored, so a caller cannot dodge the limit by sending a different one each time.
    const proxied = await build('uniquelocal');
    for (let attempt = 0; attempt < 20; attempt++) await login(proxied, `p-${attempt}@limit.example`, 'wrong', '172.18.0.5', '203.0.113.7');
    expect((await login(proxied, people[1]!, 'right-password', '172.18.0.5', '203.0.113.7')).statusCode).toBe(429);
    expect((await login(proxied, people[1]!, 'right-password', '172.18.0.5', '203.0.113.8')).statusCode).toBe(200);
    const direct = await build();
    for (let attempt = 0; attempt < 20; attempt++) await login(direct, `d-${attempt}@limit.example`, 'wrong', '10.0.3.1', `198.51.100.${attempt}`);
    expect((await login(direct, people[1]!, 'right-password', '10.0.3.1', '198.51.100.99')).statusCode).toBe(429);
  });
});

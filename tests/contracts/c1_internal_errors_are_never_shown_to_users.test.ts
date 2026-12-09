import { afterAll, expect, it } from 'vitest';
import { Pool } from 'pg';
import { buildTestServer } from '../support/test-api.js';

// v1 readiness B10 (9 Dec 2026). An unexpected failure answers 500 with a plain message and nothing internal: no
// driver or database text, no error code, no stack. Fastify's default handler sent the error's message, which for a
// database failure is the driver's text (the isolation sweep saw `invalid input syntax for type uuid`).
const unreachable = new Pool({ connectionString: 'postgresql://si_app:never@127.0.0.1:1/si_test', connectionTimeoutMillis: 2_000 });
afterAll(async () => { await unreachable.end(); });

it('c1_an_unexpected_failure_answers_500_with_a_plain_message_and_nothing_internal', async () => {
  const server = await buildTestServer({ pool: unreachable, sessionSecret: 'i'.repeat(64), testAccounts: [] });
  try {
    const response = await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId: 'any-workspace', email: 'person@example.com', password: 'whatever-password' } });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error', message: 'Something went wrong on our side. Try again; if it keeps happening, tell your administrator.' });
    expect(response.body).not.toMatch(/ECONNREFUSED|127\.0\.0\.1|si_app|at .*\.(ts|js)|stack/i);
  } finally { await server.close(); }
});

it('c1_the_health_endpoint_reveals_nothing_but_ok', async () => {
  const server = await buildTestServer({ pool: unreachable, sessionSecret: 'i'.repeat(64), testAccounts: [] });
  try {
    const response = await server.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('{"status":"ok"}');
    expect(response.headers['x-powered-by']).toBeUndefined();
    expect(response.headers.server).toBeUndefined();
  } finally { await server.close(); }
});

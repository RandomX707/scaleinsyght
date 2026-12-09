import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { hashPassword } from '@scaleinsyght/api/server';
import { buildTestServer } from '../support/test-api.js';
import { provisionTestTenant } from '../support/tenant.js';
import { profileNow } from '../../scripts/profile-now.js';

// Decision 103 (10 Dec 2026): Run profile now records who started the profile, in the same transaction as the job: an
// activity event 'profile_started' with the person, the source and the job. An operator start (pnpm profile:now) goes
// through the same function, acting as a person who must be an active member, and also records who ran it and on whose
// instruction. Nothing is written for a source that cannot be profiled or a person who is not an active member.
config({ path: '.env' });
function testUrl(key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; PostgreSQL contract tests are never skipped`);
  const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString();
}
const app = new Pool({ connectionString: testUrl('DATABASE_URL'), max: 3 });
const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE'), max: 1 });
const password = 'profile-started-password-2026';
let server: Awaited<ReturnType<typeof buildTestServer>>;
const tenantId = `started-${randomUUID().slice(0, 8)}`;
let adminId = ''; let cookie = ''; let source = '';

const events = () => withTenant(migrate, tenantId, async (db) => (await db.query<{ principal_id: string; connector_id: string; connector_type: string; safe_details: Record<string, unknown> }>(
  "SELECT principal_id,connector_id,connector_type,safe_details FROM core.activity_events WHERE tenant_id=$1 AND event_type='profile_started' ORDER BY occurred_at", [tenantId])).rows);
const openJobs = () => withTenant(migrate, tenantId, async (db) => (await db.query<{ job_id: string }>("SELECT job_id FROM profiler.jobs WHERE tenant_id=$1 AND state IN ('QUEUED','RUNNING')", [tenantId])).rows.map((row) => row.job_id));

describe('decision 103 Run profile now records who started it', () => {
  beforeAll(async () => {
    process.env.ARTIFACT_MASTER_KEY ??= Buffer.alloc(32, 9).toString('base64');
    server = await buildTestServer({ pool: app, sessionSecret: 'p'.repeat(64) });
    adminId = (await provisionTestTenant(migrate, { tenantId, email: `admin@${tenantId}.example`, displayName: 'Admin', password })).userId;
    const login = await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email: `admin@${tenantId}.example`, password } });
    cookie = String(login.headers['set-cookie']).split(';')[0]!;
    source = String((await server.inject({ method: 'POST', url: '/api/connections', headers: { cookie }, payload: { sourceId: 'local-hospital' } })).json().connectionId);
    expect((await server.inject({ method: 'POST', url: `/api/connections/${source}/test`, headers: { cookie } })).statusCode).toBe(200);
    expect((await server.inject({ method: 'POST', url: `/api/connections/${source}/activate`, headers: { cookie }, payload: { scope: [] } })).statusCode).toBe(200);
    // Activation queues the first profile; clear it so Run profile now queues a new one.
    await withTenant(migrate, tenantId, (db) => db.query("UPDATE profiler.jobs SET state='CANCELLED',lease_expires_at=NULL WHERE tenant_id=$1 AND state IN ('QUEUED','RUNNING')", [tenantId]));
  }, 60_000);
  afterAll(async () => { await server.close(); await app.end(); await migrate.end(); });

  it('c1_run_profile_now_in_the_app_records_the_person_the_source_and_the_job', async () => {
    const response = await server.inject({ method: 'POST', url: `/api/connections/${source}/profile-jobs`, headers: { cookie } });
    expect(response.statusCode).toBe(202);
    const { jobId } = response.json() as { jobId: string };
    expect(await events()).toEqual([{ principal_id: adminId, connector_id: source, connector_type: 'postgres', safe_details: { jobId, jobState: 'QUEUED' } }]);
    await withTenant(migrate, tenantId, (db) => db.query("UPDATE profiler.jobs SET state='CANCELLED',lease_expires_at=NULL WHERE tenant_id=$1 AND job_id=$2", [tenantId, jobId]));
  });

  it('c1_an_operator_start_acts_as_a_member_and_records_who_ran_it_and_on_whose_instruction', async () => {
    const before = (await events()).length;
    const job = await profileNow(app, { tenantId, connectionId: source, principalId: adminId, operator: { by: 'claude_code', instruction: 'Admin, 10 Dec 2026' } });
    expect(await openJobs()).toEqual([job.jobId]);
    expect((await events()).slice(before)).toEqual([{ principal_id: adminId, connector_id: source, connector_type: 'postgres',
      safe_details: { jobId: job.jobId, jobState: 'QUEUED', startedBy: 'claude_code', instruction: 'Admin, 10 Dec 2026' } }]);
    await withTenant(migrate, tenantId, (db) => db.query("UPDATE profiler.jobs SET state='CANCELLED',lease_expires_at=NULL WHERE tenant_id=$1 AND job_id=$2", [tenantId, job.jobId]));
  });

  it('c1_an_operator_start_writes_nothing_for_someone_who_is_not_an_active_member_or_a_source_that_cannot_be_profiled', async () => {
    const before = (await events()).length;
    const outsider = await withTenant(migrate, tenantId, async (db) => (await db.query<{ user_id: string }>(
      'INSERT INTO core.users(tenant_id,email,display_name,password_hash,is_active) VALUES($1,$2,$3,$4,false) RETURNING user_id', [tenantId, `gone@${tenantId}.example`, 'Gone', hashPassword(password)])).rows[0]!.user_id);
    await expect(profileNow(app, { tenantId, connectionId: source, principalId: outsider, operator: { by: 'claude_code', instruction: 'x' } })).rejects.toThrow('not_an_active_member');
    await expect(profileNow(app, { tenantId, connectionId: randomUUID(), principalId: adminId, operator: { by: 'claude_code', instruction: 'x' } })).rejects.toThrow('connection_not_found');
    expect((await events()).length).toBe(before);
    expect(await openJobs()).toEqual([]);
  });
});

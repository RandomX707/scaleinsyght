import { describe, expect, it } from 'vitest';
import { profileHeadline, profileProgress, profileStatus } from '../../apps/web/src/profile-progress.js';
import { isObjectError, sourceErrorCode } from '@scaleinsyght/profiler';
import { errorCopy } from '../../apps/web/src/error-copy.js';

// Decision 57: the Profile page shows a discovery job's real progress, and errors reach people in plain language.
describe('profile progress', () => {
  const states = (job: Parameters<typeof profileProgress>[0]) => profileProgress(job).steps.map((step) => step.state);
  it('moves through queued, listing, profiling and relationships from the job the worker writes', () => {
    expect(profileProgress({ state: 'QUEUED', phase: 'queued' })).toMatchObject({ percent: 0, running: true, complete: false });
    expect(states({ state: 'QUEUED', phase: 'queued' })).toEqual(['now', 'todo', 'todo', 'todo']);
    expect(profileProgress({ state: 'RUNNING', phase: 'listing' }).percent).toBe(5);
    const half = profileProgress({ state: 'RUNNING', phase: 'profiling', planned_count: 1200, profiled_count: 600 });
    expect(half.percent).toBe(50);
    expect(half.steps.map((step) => step.state)).toEqual(['done', 'done', 'now', 'todo']);
    expect(half.steps[2]!.label).toBe('Profiling tables, views and columns: 600 of 1,200 objects');
    expect(profileProgress({ state: 'RUNNING', phase: 'relationships', planned_count: 3, profiled_count: 3 }).percent).toBe(92);
    // K13: the ID agent's steps move the ring from 90% to 99% and show on the last step.
    const ids = profileProgress({ state: 'RUNNING', phase: 'relationships', planned_count: 3, profiled_count: 3, id_steps_planned: 80, id_steps_done: 20 });
    expect(ids.percent).toBe(92);
    expect(ids.steps[3]).toEqual({ label: 'Mapping relationships, lineage and IDs: IDs 25% done', state: 'now' });
    expect(profileProgress({ state: 'RUNNING', phase: 'relationships', id_steps_planned: 80, id_steps_done: 80 }).percent).toBe(99);
  });
  it('is green and complete at the end, including jobs written before background profiling', () => {
    expect(profileProgress({ state: 'COMPLETED', phase: 'done' })).toMatchObject({ percent: 100, running: false, complete: true, message: null });
    expect(states({ state: 'COMPLETED', phase: null })).toEqual(['done', 'done', 'done', 'done']);
  });
  it('explains a stopped profile in plain words, never by code', () => {
    const failed = profileProgress({ state: 'FAILED', phase: 'profiling', planned_count: 10, profiled_count: 4, failure_code: 'discovery_failed' });
    expect(failed).toMatchObject({ failed: true, running: false });
    expect(failed.steps.map((step) => step.state)).toEqual(['done', 'done', 'failed', 'todo']);
    expect(failed.message).toBe('Profiling could not finish. Check that the source is reachable, then retry.');
    expect(profileProgress({ state: 'PARTIAL', phase: 'relationships' }).message).toMatch(/^The tables and columns were profiled/);
    expect(profileProgress({ state: 'FAILED', phase: 'listing', failure_code: 'discovery_abandoned' }).message).not.toMatch(/_/);
  });
});

describe('error copy', () => {
  it('never shows a raw code', () => {
    expect(errorCopy('connection_draft_not_found')).toBe('This connection no longer exists. Refresh the page and add it again.');
    expect(errorCopy('postgres_connector_role_not_read_only')).toBe('This PostgreSQL login can change data. Use a read-only login.');
    for (const code of ['saved_question_not_found', 'invalid_schedule', 'query_required', 'gateway_lease_stale', 'something_new']) {
      expect(errorCopy(code)).not.toMatch(/_/);
      expect(errorCopy(code)).toMatch(/^[A-Z].*\.$/);
    }
    expect(errorCopy(undefined)).toBe('The request could not be completed. Try again.');
    expect(errorCopy('Workbook file not found, upload it again.')).toBe('Workbook file not found, upload it again.');
  });
});

// Bug 6: a failed profile says why and what to do; one slow table never fails the profile.
describe('profile failures and notes', () => {
  it('names the cause of a failed profile and the fix, never a code', () => {
    expect(profileProgress({ state: 'FAILED', phase: 'listing', failure_code: 'source_ssl_not_supported' }).message)
      .toBe('The server doesn’t accept encrypted connections. Remove this connection and add it again with SSL mode set to Disable, if your network allows it.');
    for (const code of ['source_ssl_required', 'source_certificate_rejected', 'source_login_failed', 'source_database_not_found', 'source_unreachable', 'source_permission_denied', 'source_query_timeout', 'discovery_abandoned', 'anything_else'])
      expect(profileProgress({ state: 'FAILED', phase: 'listing', failure_code: code }).message).not.toMatch(/_/);
  });
  it('explains a nightly run skipped for a suspended or stopped warehouse, not as a removed connection', () => {
    // Decision 73: Snowflake and Databricks end such a run as CANCELLED with its own reason.
    expect(profileProgress({ state: 'CANCELLED', phase: 'listing', failure_code: 'source_warehouse_suspended' }).message).toMatch(/warehouse was suspended or stopped/);
    expect(profileProgress({ state: 'CANCELLED', phase: 'listing' }).message).toBe('This profile was stopped because the connection was removed.');
    for (const code of ['source_warehouse_starting', 'databricks_connector_role_not_read_only', 'databricks_read_only_unverifiable', 'databricks_catalog_not_found'])
      expect(profileProgress({ state: 'FAILED', phase: 'listing', failure_code: code }).message, code).not.toMatch(/_/);
  });
  it('explains what a completed profile could not do fully', () => {
    expect(profileProgress({ state: 'COMPLETED', phase: 'done', limited_count: 9, failed_count: 1 }).notes).toEqual([
      '9 large tables were profiled without statistics or sensitivity samples, because the source took too long to scan them. Their columns and row counts are recorded.',
      '1 object could not be read and was skipped. Check the login’s permissions, then run the profile again.',
    ]);
    expect(profileProgress({ state: 'COMPLETED', phase: 'done' }).notes).toEqual([]);
    expect(profileProgress({ state: 'COMPLETED', phase: 'done', id_fields_skipped: 1 }).notes).toEqual(['1 ID field was too large to read in time and was skipped; earlier ID matches for it are kept.']);
  });
  it('gives the connector card an honest status and offers a profile only when none is open', () => {
    expect(profileStatus({ state: null })).toMatchObject({ badge: 'Profile needed', line: 'Last profile: not run yet', canRun: true });
    // Finding 2: an open job never hides the last completed profile, and Run profile now is always offered (the API
    // returns the open job instead of queuing a second one).
    expect(profileStatus({ state: 'RUNNING' })).toMatchObject({ badge: 'Profiling', line: 'Profile running now. No completed profile yet', canRun: true });
    expect(profileStatus({ state: 'QUEUED', completedAt: '2026-11-30T10:43:00Z' })).toMatchObject({ badge: 'Profile queued', canRun: true, line: expect.stringMatching(/^Profile waiting to start\. Last completed profile: 30 Nov, \d\d:\d\d$/) });
    // A nightly run skipped on a suspended or stopped warehouse is never shown as queued or as "not run yet".
    const skipped = profileStatus({ state: 'CANCELLED', failure: 'source_warehouse_suspended', at: '2026-12-01T01:00:00Z', completedAt: '2026-11-30T10:43:00Z' });
    expect(skipped).toMatchObject({ badge: 'Skipped: warehouse suspended', tone: 'warn', canRun: true });
    expect(skipped.line).toMatch(/^Nightly run skipped 1 Dec, \d\d:\d\d: the warehouse was suspended or stopped, and Controls does not allow the nightly run to resume it\. Last completed profile: 30 Nov, \d\d:\d\d$/);
    expect(profileStatus({ state: 'CANCELLED', completedAt: '2026-11-30T10:43:00Z' }).badge).toBe('Profile stopped');
    expect(profileStatus({ state: null, completedAt: '2026-11-30T10:43:00Z' }).line).toMatch(/^Last completed profile: /);
    expect(profileStatus({ state: 'FAILED', at: '2026-11-26T12:00:00Z' })).toMatchObject({ badge: 'Profile failed', tone: 'bad', canRun: true });
    expect(profileStatus({ state: 'COMPLETED', at: '2026-11-26T12:00:00Z', limited: 9 }).line).toMatch(/^Last profile: completed .+, with notes$/);
  });
  it('turns source errors into reason codes, and only object errors let a profile carry on', () => {
    expect(sourceErrorCode(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }))).toBe('source_query_timeout');
    expect(sourceErrorCode(new Error('The server does not support SSL connections'))).toBe('source_ssl_not_supported');
    expect(sourceErrorCode(Object.assign(new Error('no pg_hba.conf entry for host "h", user "u", database "d", no encryption'), { code: '28000' }))).toBe('source_ssl_required');
    expect(sourceErrorCode(Object.assign(new Error('password authentication failed for user "u"'), { code: '28P01' }))).toBe('source_login_failed');
    expect(sourceErrorCode(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), { code: 'ECONNREFUSED' }))).toBe('source_unreachable');
    expect(sourceErrorCode(Object.assign(new Error('permission denied for table t'), { code: '42501' }))).toBe('source_permission_denied');
    expect(sourceErrorCode(new Error('postgres_connector_role_not_read_only'))).toBe('postgres_connector_role_not_read_only');
    expect(sourceErrorCode(new Error('something odd with host db.internal'))).toBe('discovery_failed');
    expect(isObjectError('source_query_timeout')).toBe(true);
    expect(isObjectError('source_unreachable')).toBe(false);
    expect(isObjectError('source_login_failed')).toBe(false);
  });
  it('shows the follow-up steps as their own step while the job is still running (K37)', () => {
    const progress = profileProgress({ state: 'RUNNING', phase: 'describing', planned_count: 9, profiled_count: 9, id_steps_planned: 4, id_steps_done: 4 } as never);
    expect(progress.percent).toBe(99); expect(progress.complete).toBe(false);
    expect(progress.steps).toHaveLength(4);
    expect(progress.steps.at(-1)).toEqual({ label: 'Mapping relationships, lineage and IDs: matching IDs and writing descriptions', state: 'now' });
    expect(progress.steps.slice(0, -1).every((step) => step.state === 'done')).toBe(true);
  });
});

describe('profileHeadline (the Profile page never looks like it is running when it is not, 2 Dec 2026)', () => {
  const at = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  it('says when the last profile completed', () => {
    expect(profileHeadline({ state: 'COMPLETED', updated_at: '2026-12-02T08:42:00Z', last_completed_at: '2026-12-02T08:42:00Z' })).toBe(`Last profile: completed ${at('2026-12-02T08:42:00Z')}`);
  });
  it('gives the last completed profile when a later nightly run failed or was skipped', () => {
    expect(profileHeadline({ state: 'FAILED', failure_code: 'source_unreachable', updated_at: '2026-12-02T01:30:00Z', last_completed_at: '2026-12-01T08:42:00Z' }))
      .toBe(`Last profile: failed ${at('2026-12-02T01:30:00Z')}. Last completed profile: ${at('2026-12-01T08:42:00Z')}`);
    expect(profileHeadline({ state: 'CANCELLED', failure_code: 'source_warehouse_suspended', updated_at: '2026-12-02T01:30:00Z', last_completed_at: null })).toMatch(/^Nightly run skipped .*No completed profile yet$/);
  });
  it('uses live wording only while a job is queued or running', () => {
    expect(profileHeadline({ state: 'RUNNING', created_at: '2026-12-02T08:16:00Z' })).toBe(`Profiling now, started ${at('2026-12-02T08:16:00Z')}`);
    expect(profileHeadline({ state: 'QUEUED', created_at: '2026-12-02T08:16:00Z' })).toBe(`Profile waiting to start, queued ${at('2026-12-02T08:16:00Z')}`);
    for (const state of ['COMPLETED', 'FAILED', 'PARTIAL', 'CANCELLED']) expect(profileHeadline({ state, updated_at: '2026-12-02T08:16:00Z' })).not.toMatch(/now|waiting/i);
  });
});

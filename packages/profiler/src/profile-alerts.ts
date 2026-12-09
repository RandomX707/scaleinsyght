import type { PoolClient } from 'pg';

/**
 * Decision 102 (10 Dec 2026): a profile that fails or is skipped is never silent, and never noisy.
 *   - The first problem opens one Approval matrix alert for the connection (finding kind 'profile_failing') and notifies
 *     the workspace admins and the source's owner, not every member.
 *   - Each later problem, while that alert is open, updates it (how many times, the last reason and when) and notifies
 *     nobody again.
 *   - A completed profile closes it ('resolved', by no person); a later problem opens a new one.
 * A problem is a profile that ended FAILED or PARTIAL, a nightly cancelled because the warehouse was suspended, a job
 * abandoned after too many claims, or a night skipped because the window closed (decision 87). Called inside the
 * transaction that records the job's outcome, with app.tenant_id set to the job's tenant.
 */
export type ProfileProblem = { tenantId: string; connectionId: string; jobId: string | null; reason: string; state: 'FAILED' | 'PARTIAL' | 'CANCELLED' | 'SKIPPED'; windowEnd?: string | null };

/** Workspace admins and the person who activated the source (decision 99's owner), active people only. */
async function recipients(client: PoolClient, tenantId: string, connectionId: string): Promise<string[]> {
  return (await client.query<{ user_id: string }>(
    `SELECT u.user_id FROM core.users u
      WHERE u.tenant_id=$1 AND u.is_active AND (
        EXISTS (SELECT 1 FROM core.entitlements e WHERE e.tenant_id=u.tenant_id AND e.principal_id=u.user_id AND e.capability_id='tenant.admin' AND e.allowed AND e.resource_id IS NULL)
        OR u.user_id::text=(SELECT a.principal_id::text FROM core.activity_events a WHERE a.tenant_id=$1 AND a.event_type='connector_activated'
                             AND a.connector_id::text=$2 AND a.principal_id IS NOT NULL ORDER BY a.occurred_at DESC LIMIT 1))
      ORDER BY u.user_id`, [tenantId, connectionId])).rows.map((row) => row.user_id);
}

/** Opens or updates the connection's alert; notifies admins and the owner when it opens. Returns whether it opened. */
export async function recordProfileProblem(client: PoolClient, problem: ProfileProblem): Promise<{ findingId: string; opened: boolean }> {
  const at = (await client.query<{ at: string }>(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)).rows[0]!.at;
  const row = (await client.query<{ finding_id: string; opened: boolean }>(
    `INSERT INTO profiler.findings(tenant_id,connection_id,job_id,kind,subject,detail)
     SELECT $1,$2,$3,'profile_failing',left(coalesce(nullif(c.display_name,''),c.connector_type),500),
            jsonb_build_object('since',$6::text,'count',1,'lastReason',$4::text,'lastState',$5::text,'lastAt',$6::text)
       FROM registry.connections c WHERE c.tenant_id=$1 AND c.connection_id=$2
     ON CONFLICT (tenant_id,connection_id) WHERE kind='profile_failing' AND status='open'
     DO UPDATE SET job_id=coalesce(EXCLUDED.job_id,profiler.findings.job_id),
       detail=profiler.findings.detail||jsonb_build_object('count',coalesce((profiler.findings.detail->>'count')::int,0)+1,'lastReason',$4::text,'lastState',$5::text,'lastAt',$6::text)
     RETURNING finding_id,(xmax=0) AS opened`,
    [problem.tenantId, problem.connectionId, problem.jobId, problem.reason, problem.state, at])).rows[0];
  if (!row) throw new Error('profile_alert_connection_not_found');
  if (row.opened) {
    // Decision 87's words for a skipped night; every other problem is a failed profile.
    const type = problem.reason === 'night_window_closed' ? 'nightly_skipped' : 'profile_failed';
    const summary = JSON.stringify({ reason: problem.reason, state: problem.state, findingId: row.finding_id, ...(problem.reason === 'night_window_closed' ? { windowEnd: problem.windowEnd ?? null } : {}) });
    for (const userId of await recipients(client, problem.tenantId, problem.connectionId)) {
      await client.query("SELECT set_config('app.principal_id',$1,true)", [userId]);
      await client.query(
        `INSERT INTO core.notifications(tenant_id,user_id,connection_id,job_id,notification_type,safe_summary) VALUES($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT DO NOTHING`,
        [problem.tenantId, userId, problem.connectionId, problem.jobId, type, summary]);
    }
  }
  return { findingId: row.finding_id, opened: row.opened };
}

/** A completed profile closes the connection's open alert, if any. */
export async function closeProfileAlert(client: PoolClient, input: { tenantId: string; connectionId: string; jobId: string }): Promise<boolean> {
  const closed = await client.query(
    `UPDATE profiler.findings SET status='resolved',decided_at=clock_timestamp(),detail=detail||jsonb_build_object('resolvedJobId',$3::text)
      WHERE tenant_id=$1 AND connection_id=$2 AND kind='profile_failing' AND status='open'`, [input.tenantId, input.connectionId, input.jobId]);
  return Boolean(closed.rowCount);
}

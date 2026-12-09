import type { PoolClient } from 'pg';
import { queueDiscovery } from './discovery-jobs.js';

const PROFILABLE = ['postgres', 'sql_server', 'snowflake', 'databricks', 'excel'];
/** Who ran an operator start and on whose instruction, e.g. { by: 'claude_code', instruction: 'Yashaswi, 10 Dec 2026' }. */
export type OperatorStart = { by: string; instruction: string };

/**
 * Decision 103: Run profile now. Inside the caller's tenant transaction: the connection must be active and profilable;
 * the job is queued (or the open one returned) and a 'profile_started' activity event records the person it acts for,
 * the job, and for an operator start who ran it and on whose instruction. Returns null when the connection is not
 * found, not active, or not profilable; nothing is written then.
 */
export async function startProfileNow(client: PoolClient, input: { tenantId: string; connectionId: string; principalId: string; operator?: OperatorStart }): Promise<{ jobId: string; state: string } | null> {
  const row = (await client.query<{ status: string; connector_type: string }>('SELECT status,connector_type FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2', [input.tenantId, input.connectionId])).rows[0];
  if (!row || row.status !== 'active' || !PROFILABLE.includes(row.connector_type)) return null;
  const job = await queueDiscovery(client, input.tenantId, input.connectionId);
  const details = { jobId: job.jobId, jobState: job.state, ...(input.operator ? { startedBy: input.operator.by.slice(0, 80), instruction: input.operator.instruction.slice(0, 200) } : {}) };
  await client.query(`INSERT INTO core.activity_events(tenant_id,event_type,principal_id,connector_id,connector_type,safe_details) VALUES($1,'profile_started',$2,$3,$4,$5::jsonb)`,
    [input.tenantId, input.principalId, input.connectionId, row.connector_type, JSON.stringify(details)]);
  return job;
}

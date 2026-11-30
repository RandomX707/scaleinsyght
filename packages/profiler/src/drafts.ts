import type { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import type { EncryptedArtifactStore } from '@scaleinsyght/artifacts';

/**
 * Removes connection drafts that were never activated: status 'draft', no agent, no profile job and no asset, older
 * than `olderThanHours`. Their secret, scope rows and any uploaded workbook (row and encrypted file) go with them. An
 * activated connection is never touched: the cross-tenant read sees drafts only, and each delete re-checks every
 * condition under a row lock in the draft's own tenant. Anything else that refers to the draft makes the database
 * refuse the delete (its foreign keys), and that draft is left as it is.
 */
export async function removeStaleDrafts(pool: Pool, options: { olderThanHours?: number; store?: Pick<EncryptedArtifactStore, 'remove'>; limit?: number } = {}): Promise<{ removed: number; kept: number }> {
  const hours = options.olderThanHours ?? 24;
  const client = await pool.connect();
  let candidates: Array<{ tenant_id: string; connection_id: string }>;
  try {
    await client.query('RESET app.tenant_id'); await client.query('BEGIN');
    await client.query("SELECT set_config('app.worker_claim','enabled',true)");
    candidates = (await client.query<{ tenant_id: string; connection_id: string }>(
      `SELECT tenant_id,connection_id FROM registry.connections WHERE status='draft' AND connector_agent_id IS NULL AND created_at < clock_timestamp()-make_interval(hours=>$1)
       ORDER BY created_at LIMIT $2`, [hours, options.limit ?? 200])).rows;
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
  finally { client.release(); }
  let removed = 0; let kept = 0;
  for (const candidate of candidates) {
    try {
      const artifacts = await withTenant(pool, candidate.tenant_id, async (db) => {
        const draft = await db.query(
          `SELECT 1 FROM registry.connections c WHERE c.tenant_id=$1 AND c.connection_id=$2 AND c.status='draft' AND c.connector_agent_id IS NULL
             AND c.created_at < clock_timestamp()-make_interval(hours=>$3)
             AND NOT EXISTS (SELECT 1 FROM profiler.jobs j WHERE j.tenant_id=c.tenant_id AND j.connection_id=c.connection_id)
             AND NOT EXISTS (SELECT 1 FROM graph.assets a WHERE a.tenant_id=c.tenant_id AND a.source_id=c.connection_id)
           FOR UPDATE`, [candidate.tenant_id, candidate.connection_id, hours]);
        if (!draft.rowCount) return null;
        const workbooks = (await db.query<{ artifact_id: string }>('DELETE FROM artifacts.workbooks WHERE tenant_id=$1 AND connection_id=$2 RETURNING artifact_id', [candidate.tenant_id, candidate.connection_id])).rows.map((row) => row.artifact_id);
        await db.query('DELETE FROM registry.connection_secrets WHERE tenant_id=$1 AND connection_id=$2', [candidate.tenant_id, candidate.connection_id]);
        await db.query('DELETE FROM registry.connection_scopes WHERE tenant_id=$1 AND connection_id=$2', [candidate.tenant_id, candidate.connection_id]);
        await db.query("DELETE FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2 AND status='draft' AND connector_agent_id IS NULL", [candidate.tenant_id, candidate.connection_id]);
        return workbooks;
      });
      if (!artifacts) { kept += 1; continue; }
      removed += 1;
      if (options.store) await Promise.all(artifacts.map((artifactId) => options.store!.remove(candidate.tenant_id, artifactId).catch(() => undefined)));
    } catch (error) {
      // 23503: something else still refers to this draft; leave it.
      if ((error as { code?: string }).code === '23503') { kept += 1; continue; }
      throw error;
    }
  }
  return { removed, kept };
}

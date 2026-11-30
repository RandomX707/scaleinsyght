import { config } from 'dotenv';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { assertRuntimeDatabaseUrl, withTenant } from '@scaleinsyght/db';
import { inferProbableCopies } from '@scaleinsyght/profiler';

/**
 * Decision 76 backfill: infers probable copies for a tenant's already-profiled database connections, exactly as a
 * finished discovery does, from stored metadata only (no source is queried, no model is called). Idempotent: pairs
 * already linked in either direction, whatever their status, are left alone. Runs as the worker role.
 *   pnpm exec tsx scripts/probable-copies.ts --tenant <tenant id>
 */
config({ path: resolve('.env') });
const tenantId = process.argv[process.argv.indexOf('--tenant') + 1];
if (!process.argv.includes('--tenant') || !tenantId || tenantId.startsWith('--')) throw new Error('Usage: tsx scripts/probable-copies.ts --tenant <tenant id>');
const pool = new Pool({ connectionString: assertRuntimeDatabaseUrl('DATABASE_URL_WORKER') });
try {
  const connections = await withTenant(pool, tenantId, (client) => client.query<{ connection_id: string; display_name: string; job_id: string | null }>(
    `SELECT c.connection_id,coalesce(nullif(c.display_name,''),c.connector_type) AS display_name,
       (SELECT job_id FROM profiler.jobs j WHERE j.tenant_id=c.tenant_id AND j.connection_id=c.connection_id AND j.state IN ('COMPLETED','PARTIAL') ORDER BY j.updated_at DESC LIMIT 1) AS job_id
     FROM registry.connections c WHERE c.tenant_id=$1 AND c.status='active' AND c.connector_type IN ('postgres','sql_server','snowflake','databricks') ORDER BY c.created_at`, [tenantId]));
  let tables = 0; let columns = 0;
  for (const connection of connections.rows) {
    if (!connection.job_id) { console.log(`${connection.display_name}: not profiled yet, skipped`); continue; }
    const result = await withTenant(pool, tenantId, (client) => inferProbableCopies(client, { tenantId, connectionId: connection.connection_id, jobId: connection.job_id! }));
    console.log(`${connection.display_name}: ${result.tables.toLocaleString('en-US')} new probable copies (${result.columns.toLocaleString('en-US')} columns)`);
    tables += result.tables; columns += result.columns;
  }
  console.log(`Total: ${tables.toLocaleString('en-US')} probable copies, ${columns.toLocaleString('en-US')} column links`);
} finally { await pool.end(); }

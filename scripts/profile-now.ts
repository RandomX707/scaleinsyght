// Decision 103: an operator starts Run profile now for one source on a person's instruction, acting as that person,
// through the same function as POST /api/connections/:connectionId/profile-jobs (startProfileNow). The person must be an
// active member of the tenant, as the route's session check requires. The activity event records the job, who ran it
// and on whose instruction. Runs as the app role (DATABASE_URL) under row-level security; writes no job row by hand.
//   pnpm profile:now --tenant <id> --connection <uuid> --as <user uuid> --by claude_code --instruction "Yashaswi, 10 Dec 2026"
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { startProfileNow, type OperatorStart } from '@scaleinsyght/profiler';

export async function profileNow(pool: Pool, input: { tenantId: string; connectionId: string; principalId: string; operator: OperatorStart }) {
  return withTenant(pool, input.tenantId, async (client) => {
    const member = (await client.query(`SELECT 1 FROM core.users u JOIN core.entitlements e ON e.tenant_id=u.tenant_id AND e.principal_id=u.user_id
      WHERE u.tenant_id=$1 AND u.user_id::text=$2 AND u.is_active AND e.capability_id='tenant.member' AND e.allowed AND e.resource_id IS NULL`, [input.tenantId, input.principalId])).rowCount;
    if (!member) throw new Error('not_an_active_member');
    const job = await startProfileNow(client, input);
    if (!job) throw new Error('connection_not_found');
    return job;
  });
}

const flag = (name: string) => { const at = process.argv.indexOf(`--${name}`); const value = at >= 0 ? process.argv[at + 1] : undefined; if (!value) throw new Error(`--${name} is required`); return value; };
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  config({ path: resolve('.env') });
  const url = process.env.DATABASE_URL; if (!url) throw new Error('DATABASE_URL is required');
  const pool = new Pool({ connectionString: url, max: 1 });
  try {
    const job = await profileNow(pool, { tenantId: flag('tenant'), connectionId: flag('connection'), principalId: flag('as'), operator: { by: flag('by'), instruction: flag('instruction') } });
    process.stdout.write(`${new Date().toISOString()} profile ${job.jobId} ${job.state}\n`);
  } finally { await pool.end(); }
}

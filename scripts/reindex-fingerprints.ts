/**
 * Decision 86 (3), decided by Yashaswi on 3 Dec 2026: rebuild the two identifier fingerprint indexes once, now that
 * decision 84 (3) stopped the delete-and-reinsert churn (on 4284 the primary key was 3,315 MB and the lookup index
 * 669 MB for 2.66 million rows). A maintenance step run as the migration role, never by the worker:
 *   pnpm db:reindex-fingerprints
 * REINDEX INDEX CONCURRENTLY takes no long lock, so profiles and answers keep running; it cannot run inside a
 * transaction, so it is not a migration. It refuses to start while a profile is queued or running.
 * It prints each index's size before and after, and proves the ID data reads back identically through the indexes:
 * per tenant, a digest of every fingerprint row read with sequential scans off, and the current ID-match assertions.
 * Only sizes, counts and digests are printed, never fingerprints or values.
 */
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { config } from 'dotenv';
import { Pool, type PoolClient } from 'pg';

export const FINGERPRINT_INDEXES = ['graph.id_fingerprints_pkey', 'graph.id_fingerprints_lookup'] as const;
export const LOOKUP_SQL = `SELECT count(*)::bigint::text AS n,coalesce(sum(('x'||substr(md5(encode(fingerprint,'hex')||in_sample::text||key_version::text),1,15))::bit(60)::bigint),0)::text AS h
  FROM (SELECT fingerprint,in_sample,key_version FROM graph.id_fingerprints WHERE tenant_id=$1 ORDER BY fingerprint) s`;
type Snapshot = Record<string, { fingerprints: number; rows: string; lookup: string; matches: string }>;
export type ReindexReport = { sizes: Array<{ index: string; beforeBytes: number; afterBytes: number }>; before: Snapshot; after: Snapshot; identical: boolean };

async function asTenant<T>(client: PoolClient, tenantId: string, read: () => Promise<T>): Promise<T> {
  await client.query('BEGIN READ ONLY'); await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
  await client.query('SET LOCAL enable_seqscan=off'); await client.query('SET LOCAL enable_bitmapscan=off');
  try { return await read(); } finally { await client.query('COMMIT'); }
}
/** Every tenant, read the way row-level security allows the migration role: core.tenants forces RLS on its owner, so
 * the list is read under the maintenance policy (decision 95), in a read-only transaction. */
export async function listTenants(pool: Pool): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY'); await client.query("SELECT set_config('app.maintenance','list_tenants',true)");
    try { return (await client.query<{ tenant_id: string }>('SELECT tenant_id FROM core.tenants ORDER BY tenant_id')).rows.map((row) => row.tenant_id); }
    finally { await client.query('COMMIT'); }
  } finally { client.release(); }
}
const digest = (rows: unknown[]) => createHash('sha256').update(JSON.stringify(rows)).digest('hex');

/** Per tenant: every fingerprint row in primary-key order and, through the lookup index, per fingerprint; and the
 * current SAME_AS assertions. Read with sequential scans off, so both indexes are what is read. */
async function snapshot(client: PoolClient, tenants: string[]): Promise<Snapshot> {
  const result: Snapshot = {};
  for (const tenantId of tenants) result[tenantId] = await asTenant(client, tenantId, async () => {
    // Primary key: each field's rows in key order, hashed in the database (fields hold at most 100,000 values).
    const rows = (await client.query<{ n: number; h: string }>(`SELECT asset_id,field_name,count(*)::int AS n,md5(string_agg(encode(fingerprint,'hex')||in_sample::text||key_version::text,',' ORDER BY fingerprint)) AS h
      FROM graph.id_fingerprints WHERE tenant_id=$1 GROUP BY tenant_id,asset_id,field_name ORDER BY asset_id,field_name`, [tenantId])).rows;
    // Lookup index (tenant_id, fingerprint): every row in fingerprint order, as a count and an order-independent checksum.
    const lookup = (await client.query(LOOKUP_SQL, [tenantId])).rows;
    const matches = (await client.query(`SELECT r.from_asset_id,r.to_asset_id,a.confidence_score::text AS confidence FROM graph.assertions a JOIN graph.relationships r ON r.tenant_id=a.tenant_id AND r.relationship_id=a.relationship_id
      WHERE a.tenant_id=$1 AND r.relationship_type='SAME_AS' AND a.valid_to IS NULL ORDER BY 1,2`, [tenantId])).rows;
    return { fingerprints: rows.reduce((sum, row) => sum + row.n, 0), rows: digest(rows), lookup: digest(lookup), matches: digest(matches) };
  });
  return result;
}

const sizes = async (client: PoolClient) => Object.fromEntries((await client.query<{ name: string; bytes: string }>(
  'SELECT n AS name,pg_relation_size(n::regclass)::text AS bytes FROM unnest($1::text[]) AS n', [[...FINGERPRINT_INDEXES]])).rows.map((row) => [row.name, Number(row.bytes)]));

/** `tenants` limits the idle check and the snapshot (tests); by default every tenant. The rebuild is always global. */
export async function reindexFingerprints(pool: Pool, options: { tenants?: string[] } = {}): Promise<ReindexReport> {
  const client = await pool.connect();
  try {
    const role = (await client.query<{ role: string }>('SELECT current_user AS role')).rows[0]!.role;
    const owner = (await client.query<{ owner: string }>("SELECT tableowner AS owner FROM pg_tables WHERE schemaname='graph' AND tablename='id_fingerprints'")).rows[0]?.owner;
    if (role !== owner) throw new Error(`Run as the migration role (DATABASE_URL_MIGRATE): connected as ${role}, the table is owned by ${owner ?? 'nobody'}`);
    // profiler.jobs forces row-level security on its owner too, so each tenant is checked under its own setting. With no
    // tenant in view, "no profile running" and "data identical" would hold over nothing, so it refuses (9 Dec 2026).
    const tenants = options.tenants ?? await listTenants(pool);
    if (!tenants.length) throw new Error('No tenants visible to the migration role; refusing, since the idle and identity checks would check nothing');
    let busy = 0;
    for (const tenantId of tenants)
      busy += await asTenant(client, tenantId, async () => (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM profiler.jobs WHERE tenant_id=$1 AND state IN ('QUEUED','RUNNING')", [tenantId])).rows[0]!.n);
    if (busy) throw new Error(`Not started: ${busy} profile(s) queued or running; run it when profiling is idle`);
    const before = await snapshot(client, tenants); const sizeBefore = await sizes(client);
    for (const index of FINGERPRINT_INDEXES) await client.query(`REINDEX INDEX CONCURRENTLY ${index}`);
    await client.query('ANALYZE graph.id_fingerprints');
    const after = await snapshot(client, tenants); const sizeAfter = await sizes(client);
    return { sizes: FINGERPRINT_INDEXES.map((index) => ({ index, beforeBytes: sizeBefore[index]!, afterBytes: sizeAfter[index]! })), before, after, identical: JSON.stringify(before) === JSON.stringify(after) };
  } finally { client.release(); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  config({ path: '.env' });
  const url = process.env.DATABASE_URL_MIGRATE; if (!url) throw new Error('DATABASE_URL_MIGRATE is required');
  const pool = new Pool({ connectionString: url });
  try {
    const report = await reindexFingerprints(pool);
    const mb = (bytes: number) => `${(bytes / 1024 / 1024).toLocaleString('en-US', { maximumFractionDigits: 1 })} MB`;
    for (const item of report.sizes) console.log(`${item.index}: ${mb(item.beforeBytes)} -> ${mb(item.afterBytes)}`);
    const rows = Object.values(report.after).reduce((sum, tenant) => sum + tenant.fingerprints, 0);
    console.log(`${rows.toLocaleString('en-US')} fingerprint rows in ${Object.keys(report.after).length} tenants; ID data read through the indexes ${report.identical ? 'identical before and after' : 'DIFFERS: investigate before anything else'}`);
    if (!report.identical) process.exitCode = 1;
  } finally { await pool.end(); }
}

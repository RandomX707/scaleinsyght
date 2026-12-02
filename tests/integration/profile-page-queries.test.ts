import { afterAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { listIdEntities, type IdEntity } from '@scaleinsyght/graph';
import { PROFILE_JOB_SQL } from '../../apps/api/src/profile-sql.js';

// Slow loads on 4284 (2 Dec 2026): the Profile page's job query took 62.6 s and the ID trace page's entity list 29.9 s.
// The faster queries must return the same rows in the same order as before. The previous query and function are kept
// here verbatim as the reference and run against the same real PostgreSQL data.
config({ path: '.env' });
function testUrl(key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE'): string {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; these tests need real PostgreSQL`);
  const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString();
}
const app = new Pool({ connectionString: testUrl('DATABASE_URL'), max: 2 });
const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE'), max: 2 });
afterAll(async () => { await app.end(); await migrate.end(); });

/** The Profile page's job query before 2 Dec 2026, verbatim. */
const PROFILE_JOB_SQL_BEFORE = `SELECT j.job_id,j.job_type,j.state,j.phase,j.planned_count,j.failure_code,j.limited_count,j.failed_count,j.id_steps_planned,j.id_steps_done,j.id_fields_skipped,coalesce(jsonb_array_length(j.time_skips),0) AS time_skipped_count,
        jsonb_array_length(jsonb_path_query_array(coalesce(j.time_skips,'[]'::jsonb),'$[*] ? (@.kind == "table")')) AS time_skipped_tables,j.listed_count,j.profiled_count,j.inaccessible_count,j.created_at,j.updated_at,
        count(DISTINCT a.asset_id)::int AS dataset_count,count(DISTINCT f.asset_id)::int AS field_count
       FROM profiler.jobs j LEFT JOIN graph.assets a ON a.tenant_id=j.tenant_id AND a.source_id=j.connection_id AND a.asset_type='dataset'
       LEFT JOIN graph.assets f ON f.tenant_id=j.tenant_id AND f.source_id=j.connection_id AND f.asset_type='field'
       WHERE j.tenant_id=$1 AND j.connection_id=$2 GROUP BY j.tenant_id,j.job_id ORDER BY j.created_at DESC LIMIT 1`;

/** listIdEntities before 2 Dec 2026, verbatim (packages/graph/src/id-trace.ts at 44f1caf). */
async function listIdEntitiesBefore(pool: Pool, tenantId: string): Promise<IdEntity[]> {
  return withTenant(pool, tenantId, async (client) => {
    const fields = await client.query<{ asset_id: string; field_name: string; source_id: string; source_name: string; connector_type: string; format_pattern: string; confidence: string; distinct: string }>(
      `SELECT i.asset_id,i.field_name,a.source_id,coalesce(nullif(c.display_name,''),c.connector_type) AS source_name,c.connector_type,i.format_pattern,i.confidence::text,
         (SELECT count(*) FROM graph.id_fingerprints f WHERE f.tenant_id=i.tenant_id AND f.asset_id=i.asset_id)::text AS distinct
       FROM graph.id_fields i JOIN graph.assets a ON a.tenant_id=i.tenant_id AND a.asset_id=i.asset_id AND a.active
       JOIN registry.connections c ON c.tenant_id=a.tenant_id AND c.connection_id=a.source_id AND c.status='active'
       WHERE i.tenant_id=$1 AND i.active ORDER BY i.field_name`, [tenantId]);
    const fieldById = new Map(fields.rows.map(field => [field.asset_id, field]));
    const ids = [...fieldById.keys()];
    const links = await client.query<{ from_id: string; to_id: string; relationship_type: string; method: string; explanation: string | null; confidence: string | null }>(
      `SELECT r.from_asset_id AS from_id,r.to_asset_id AS to_id,r.relationship_type,a.evidence_method AS method,a.explanation,a.confidence_score::text AS confidence
       FROM graph.relationships r JOIN graph.assertions a ON a.tenant_id=r.tenant_id AND a.relationship_id=r.relationship_id AND a.valid_to IS NULL AND a.review_status NOT IN ('rejected','stale')
       WHERE r.tenant_id=$1 AND r.relationship_type IN ('REFERENCES','SAME_AS') AND r.from_asset_id=ANY($2::uuid[]) AND r.to_asset_id=ANY($2::uuid[])
         AND (r.relationship_type='SAME_AS' OR a.evidence_method='declared' OR a.confidence_score>=0.98)`, [tenantId, ids]);
    const parent = new Map(ids.map((id) => [id, id]));
    const find = (id: string): string => { const up = parent.get(id)!; if (up === id) return id; const root = find(up); parent.set(id, root); return root; };
    for (const link of links.rows) parent.set(find(link.from_id), find(link.to_id));
    const groups = new Map<string, typeof fields.rows>();
    for (const row of fields.rows) groups.set(find(row.asset_id), [...(groups.get(find(row.asset_id)) ?? []), row]);
    const entities: IdEntity[] = [];
    for (const members of groups.values()) {
      if (!members.some((row) => Number(row.confidence) === 1)) continue; // only groups that hold a tagged identifier
      const inbound = (id: string) => links.rows.filter((link) => link.relationship_type === 'REFERENCES' && link.to_id === id).length;
      // The origin is the field holding the most values (the system of record); ties go to the key most fields
      // reference, then the name.
      const home = [...members].sort((a, b) => Number(b.distinct) - Number(a.distinct) || inbound(b.asset_id) - inbound(a.asset_id) || a.field_name.localeCompare(b.field_name))[0]!;
      const homeColumn = home.field_name.slice(home.field_name.lastIndexOf('.') + 1);
      const shared = await client.query<{ asset_id: string; shared: string }>(
        // Each home fingerprint probes (tenant_id, fingerprint); OFFSET 0 keeps it a per-row index lookup. Freshly written
        // fingerprints are invisible to statistics, and a reordered join scanned the home field once per member value (K4).
        `SELECT f.asset_id,count(*)::text AS shared FROM graph.id_fingerprints h
         CROSS JOIN LATERAL (SELECT m.asset_id FROM graph.id_fingerprints m WHERE m.tenant_id=$1 AND m.fingerprint=h.fingerprint AND m.asset_id=ANY($3::uuid[]) OFFSET 0) f
         WHERE h.tenant_id=$1 AND h.asset_id=$2 GROUP BY f.asset_id`, [tenantId, home.asset_id, members.map((row) => row.asset_id)]);
      const sharedBy = new Map(shared.rows.map((row) => [row.asset_id, Number(row.shared)]));
      entities.push({ entityId: home.asset_id, home: home.field_name, label: `${homeColumn} · ${home.field_name.slice(0, home.field_name.lastIndexOf('.'))}`,
        fields: members.map((row) => {
          const column = row.field_name.slice(row.field_name.lastIndexOf('.') + 1);
          const evidence = links.rows.filter((link) => link.from_id === row.asset_id || link.to_id === row.asset_id);
          return { assetId: row.asset_id, field: row.field_name, sourceId: row.source_id, sourceName: row.source_name, connectorType: row.connector_type, distinct: Number(row.distinct),
            tagged: Number(row.confidence) === 1, format: row.format_pattern,
            role: (row.asset_id === home.asset_id ? 'created' : column === homeColumn ? 'kept' : 'key changed') as IdRole,
            // Inside a source fields are joined by trusted references; reaching another source always crosses a probable match.
            probable: row.source_id !== home.source_id,
            sharedWithHome: row.format_pattern === 'too_many_values' ? null : sharedBy.get(row.asset_id) ?? 0,
            evidence: evidence.map(link => {
              const other = fieldById.get(link.from_id === row.asset_id ? link.to_id : link.from_id)!;
              const target = `${other.source_name} · ${other.field_name}`;
              const method = link.relationship_type === 'SAME_AS' ? `${link.method} SAME_AS` : `${link.method} reference`;
              const explanation = link.relationship_type === 'SAME_AS'
                ? `Possible ID match with ${target}.`
                : link.from_id === row.asset_id ? `References ${target}.` : `Referenced by ${target}.`;
              return {method, explanation, confidence: link.confidence === null ? null : Number(link.confidence)};
            }) };
        }).sort((a, b) => Number(b.role === 'created') - Number(a.role === 'created') || a.sourceName.localeCompare(b.sourceName) || a.field.localeCompare(b.field)) });
    }
    return entities.sort((a, b) => b.fields.length - a.fields.length || a.label.localeCompare(b.label));
  });
}

async function tenantWithConnections(count: number) {
  const tenantId = `slow-load-${randomUUID()}`;
  const userId = await withTenant(migrate, tenantId, async (client) => {
    await client.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
    return (await client.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id", [tenantId, `${tenantId}@synthetic.example`])).rows[0]!.user_id;
  });
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push((await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId);
  return { tenantId, ids };
}

describe('faster Profile and ID trace queries return the same rows in the same order', () => {
  it('profile_job_query_matches_the_previous_query', async () => {
    const { tenantId, ids: [busy, empty, never] } = await tenantWithConnections(3);
    await withTenant(migrate, tenantId, async (client) => {
      for (const [type, state, hoursAgo] of [['discovery', 'COMPLETED', 50], ['nightly', 'FAILED', 26], ['nightly', 'COMPLETED', 2]] as const)
        await client.query(`INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state,phase,listed_count,profiled_count,planned_count,time_skips,created_at,updated_at)
          VALUES($1,$2,$3,$4,'done',4,3,4,$5::jsonb,now()-make_interval(hours=>$6),now()-make_interval(hours=>$6)+interval '9 minutes')`,
          [tenantId, busy, type, state, JSON.stringify(state === 'FAILED' ? [] : [{ kind: 'table', name: 't' }, { kind: 'field', name: 'f' }]), hoursAgo]);
      await client.query("INSERT INTO profiler.jobs(tenant_id,connection_id,job_type,state) VALUES($1,$2,'discovery','RUNNING')", [tenantId, empty]);
      for (let t = 0; t < 4; t++) {
        await client.query("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint,active) VALUES($1,$2,'dataset',$3::text,sha256(convert_to($3::text,'UTF8')),$4)", [tenantId, busy, `public.t${t}`, t !== 3]);
        for (let f = 0; f < 3; f++) await client.query("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'field',$3::text,sha256(convert_to($3::text,'UTF8')))", [tenantId, busy, `public.t${t}.c${f}`]);
      }
    });
    for (const connection of [busy, empty, never]) {
      const [before, after] = await withTenant(app, tenantId, async (client) => [
        (await client.query(PROFILE_JOB_SQL_BEFORE, [tenantId, connection])).rows, (await client.query(PROFILE_JOB_SQL, [tenantId, connection])).rows]);
      expect(after).toEqual(before);
    }
    const busyRow = await withTenant(app, tenantId, async (client) => (await client.query(PROFILE_JOB_SQL, [tenantId, busy])).rows[0]);
    expect(busyRow).toMatchObject({ job_type: 'nightly', state: 'COMPLETED', dataset_count: 4, field_count: 12, time_skipped_count: 2, time_skipped_tables: 1 });
  });

  it('id_entities_match_the_previous_function', async () => {
    const { tenantId, ids: [keystone, harbor] } = await tenantWithConnections(2);
    const field = async (client: import('pg').PoolClient, source: string, name: string, confidence: number, fingerprints: string[], format = 'numeric') => {
      const asset = (await client.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'field',$3::text,sha256(convert_to($3::text,'UTF8'))) RETURNING asset_id", [tenantId, source, name])).rows[0]!.asset_id;
      await client.query("INSERT INTO graph.id_fields(tenant_id,asset_id,field_name,format_pattern,detection,confidence) VALUES($1,$2,$3,$4,'inferred',$5)", [tenantId, asset, name, format, confidence]);
      for (const value of fingerprints) await client.query('INSERT INTO graph.id_fingerprints(tenant_id,asset_id,field_name,fingerprint,key_version) VALUES($1,$2,$3,$4,1)', [tenantId, asset, name, createHash('sha256').update(value).digest()]);
      return asset;
    };
    const link = async (client: import('pg').PoolClient, type: 'REFERENCES' | 'SAME_AS', from: string, to: string, method: string, confidence: number) => {
      const relationship = (await client.query<{ relationship_id: string }>("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural',$2,$3,$4,'field') RETURNING relationship_id", [tenantId, type, from, to])).rows[0]!.relationship_id;
      await client.query("INSERT INTO graph.assertions(tenant_id,relationship_id,evidence_method,evidence_ids,collector_version,confidence_score,explanation) VALUES($1,$2,$3,ARRAY[gen_random_uuid()],'test',$4,'seeded')", [tenantId, relationship, method, confidence]);
    };
    await withTenant(migrate, tenantId, async (client) => {
      // An entity across two sources: the tagged home, a referencing column, and a probable match with another name.
      const patient = await field(client, keystone, 'public.patients.patient_id', 1, ['p1', 'p2', 'p3', 'p4', 'p5']);
      const encounterPatient = await field(client, keystone, 'public.encounters.patient_id', 0.9, ['p1', 'p2', 'p3']);
      const person = await field(client, harbor, 'dbo.people.person_ref', 0.9, ['p2', 'p3', 'x9', 'x8']);
      await link(client, 'REFERENCES', encounterPatient, patient, 'declared', 1); await link(client, 'SAME_AS', person, patient, 'inferred', 0.7);
      // An entity whose untagged member holds more values than the tagged one, so the home is chosen by the counts.
      const account = await field(client, keystone, 'public.accounts.account_id', 1, ['a1', 'a2']);
      const ledger = await field(client, harbor, 'dbo.ledger.account_no', 0.8, ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
      await link(client, 'SAME_AS', ledger, account, 'inferred', 0.8);
      // A tagged field too large to compare, and groups with no tagged field, which never become entities.
      await field(client, harbor, 'dbo.events.event_id', 1, ['e1', 'e2', 'e3'], 'too_many_values');
      const orderNo = await field(client, keystone, 'public.orders.order_no', 0.8, ['o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7']);
      const lineOrder = await field(client, keystone, 'public.lines.order_no', 0.7, ['o1', 'o2']);
      await link(client, 'REFERENCES', lineOrder, orderNo, 'declared', 1);
      await field(client, harbor, 'dbo.codes.code', 0.6, ['c1']);
    });
    const before = await listIdEntitiesBefore(app as never, tenantId); const after = await listIdEntities(app as never, tenantId);
    expect(after).toEqual(before);
    expect(after.map((entity) => entity.home)).toEqual(['public.patients.patient_id', 'dbo.ledger.account_no', 'dbo.events.event_id']);
    expect(after[0]!.fields.map((row) => [row.field, row.distinct, row.sharedWithHome])).toEqual([
      ['public.patients.patient_id', 5, 5], ['dbo.people.person_ref', 4, 2], ['public.encounters.patient_id', 3, 3]]);
  });
});

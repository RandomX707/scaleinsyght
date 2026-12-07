import { afterAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool, type PoolClient } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { fingerprintSetDigest, matchTenantIdentifiers, replaceFieldFingerprints } from '@scaleinsyght/profiler';
import { listIdEntities } from '@scaleinsyght/graph';
import { inIdSample } from '@scaleinsyght/connectors';

// Decision 84 (3): a profile replaces only the fingerprints whose values changed. The field must end with exactly the
// rows the previous delete-and-insert left, unchanged rows must not be rewritten (no dead rows), and ID matching and the
// ID trace must give the same results. The previous write is kept here verbatim as the reference.
config({ path: '.env' });
const testUrl = (key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') => { const value = process.env[key]; if (!value) throw new Error(`${key} is required; these tests need real PostgreSQL`); const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString(); };
const app = new Pool({ connectionString: testUrl('DATABASE_URL') }); const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE') });
afterAll(async () => { await app.end(); await migrate.end(); });

/** The write before decision 84 (3), verbatim (packages/profiler/src/id-agent.ts at 20f9e19). */
async function replaceBefore(client: PoolClient, tenantId: string, assetId: string, fieldName: string, fingerprints: Buffer[] | null, inSample: boolean[] | null) {
  await client.query('DELETE FROM graph.id_fingerprints WHERE tenant_id=$1 AND asset_id=$2 AND field_name=$3', [tenantId, assetId, fieldName]);
  if (fingerprints?.length) {
    for (let start = 0; start < fingerprints.length; start += 5_000) {
      await client.query(`INSERT INTO graph.id_fingerprints(tenant_id,asset_id,field_name,fingerprint,in_sample,key_version) SELECT $1,$2,$3,f,s,1 FROM unnest($4::bytea[],$5::boolean[]) AS u(f,s) ON CONFLICT DO NOTHING`,
        [tenantId, assetId, fieldName, fingerprints.slice(start, start + 5_000), inSample!.slice(start, start + 5_000)]);
    }
  }
}
const print = (tenantId: string, value: string) => createHash('sha256').update(`${tenantId}:${value}`).digest();
// Identifier-like values, not an unbroken run of whole numbers (decision 80 needs more evidence for those).
const values = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => `P${((from + index) * 7919 % 99991).toString(36).toUpperCase().padStart(4, '0')}`);

describe('decision 84 (3) fingerprints are replaced only where values changed', () => {
  it('fingerprints_end_identical_to_delete_and_insert_unchanged_rows_are_not_rewritten_and_id_results_match', async () => {
    const tenantId = `fp-${randomUUID()}`;
    const userId = await withTenant(migrate, tenantId, async (db) => { await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id", [tenantId, `${tenantId}@synthetic.example`])).rows[0]!.user_id; });
    const sources = [(await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId, (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId];
    // Three ID fields: patients.patient_id and its twin written the old way (source 1), and visits.patient_ref (source 2).
    const fields = await withTenant(migrate, tenantId, async (db) => {
      const make = async (source: string, table: string, column: string, tagged: boolean) => {
        const name = `${table}.${column}`;
        const dataset = (await db.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'dataset',$3,$4) RETURNING asset_id", [tenantId, source, table, print(tenantId, `d:${source}:${table}`)])).rows[0]!.asset_id;
        const field = (await db.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'field',$3,$4) RETURNING asset_id", [tenantId, source, name, print(tenantId, `f:${source}:${name}`)])).rows[0]!.asset_id;
        await db.query("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural','CONTAINS',$2,$3,'dataset')", [tenantId, dataset, field]);
        await db.query("INSERT INTO graph.id_fields(tenant_id,asset_id,field_name,format_pattern,detection,confidence) VALUES($1,$2,$3,'alphanumeric','inferred',$4)", [tenantId, field, name, tagged ? 1 : 0.9]);
        return { id: field, name };
      };
      return { home: await make(sources[0]!, 'public.patients', 'patient_id', true), twin: await make(sources[0]!, 'public.patients_copy', 'patient_id', true), ref: await make(sources[1]!, 'dbo.visits', 'patient_ref', false) };
    });
    const write = (field: { id: string; name: string }, set: string[], how: 'new' | 'before') => withTenant(app, tenantId, async (db) => {
      const prints = set.map((value) => print(tenantId, value)); const sample = set.map((value) => inIdSample(value));
      await (how === 'new' ? replaceFieldFingerprints : replaceBefore)(db, tenantId, field.id, field.name, prints, sample);
    });
    const rows = (field: { id: string }) => withTenant(app, tenantId, async (db) => (await db.query<{ ctid: string; fingerprint: string; in_sample: boolean; key_version: number }>(
      "SELECT ctid::text,encode(fingerprint,'hex') AS fingerprint,in_sample,key_version FROM graph.id_fingerprints WHERE tenant_id=$1 AND asset_id=$2 ORDER BY fingerprint", [tenantId, field.id])).rows);
    const content = (list: Array<{ fingerprint: string; in_sample: boolean; key_version: number }>) => list.map(({ fingerprint, in_sample, key_version }) => ({ fingerprint, in_sample, key_version }));

    // Night 1: both ways give the same rows.
    await write(fields.home, values(1, 400), 'new'); await write(fields.twin, values(1, 400), 'before'); await write(fields.ref, values(21, 600), 'new');
    expect(content(await rows(fields.home))).toEqual(content(await rows(fields.twin)));
    // Night 2, nothing changed: no row of the field is rewritten.
    const night1 = await rows(fields.home);
    await write(fields.home, values(1, 400), 'new');
    expect(await rows(fields.home)).toEqual(night1);
    // Night 3, values changed (1-20 gone, 401-430 new): the same rows as delete-and-insert; untouched rows keep their place.
    await write(fields.home, values(21, 430), 'new'); await write(fields.twin, values(21, 430), 'before');
    const night3 = await rows(fields.home);
    expect(content(night3)).toEqual(content(await rows(fields.twin)));
    const kept = new Map(night1.map((row) => [row.fingerprint, row.ctid]));
    const unchanged = night3.filter((row) => kept.has(row.fingerprint));
    expect(unchanged).toHaveLength(380);
    expect(unchanged.every((row) => kept.get(row.fingerprint) === row.ctid)).toBe(true);
    // An empty or unreadable value set still leaves no fingerprints, as before.
    await write(fields.twin, [], 'new'); expect(await rows(fields.twin)).toEqual([]);
    await write(fields.twin, values(21, 430), 'new');

    // ID matching and the ID trace give the same results whichever way the same fingerprints were written.
    const matchedNew = await matchTenantIdentifiers(app, tenantId); const entitiesNew = await listIdEntities(app, tenantId);
    for (const field of [fields.home, fields.twin]) await write(field, values(21, 430), 'before');
    await write(fields.ref, values(21, 600), 'before');
    const matchedBefore = await matchTenantIdentifiers(app, tenantId); const entitiesBefore = await listIdEntities(app, tenantId);
    expect(matchedNew.matches).toBeGreaterThan(0);
    expect(matchedNew).toEqual(matchedBefore);
    expect(entitiesNew).toEqual(entitiesBefore);
    expect(entitiesNew.flatMap((entity) => entity.fields.map((field) => field.field)).sort()).toEqual(expect.arrayContaining(['public.patients.patient_id']));
  });

  it('d86_an_unchanged_value_set_is_not_staged_or_replaced_and_id_results_are_unchanged', async () => {
    // Decision 86 (2): each field keeps a digest of its fingerprint set; the same set again (in any order, with
    // duplicates) is neither staged nor replaced, and its changed-at time is kept. One changed sample flag or value is
    // a different set and is written as before.
    const tenantId = `fpd-${randomUUID()}`;
    const userId = await withTenant(migrate, tenantId, async (db) => { await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1)', [tenantId]);
      return (await db.query<{ user_id: string }>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id", [tenantId, `${tenantId}@synthetic.example`])).rows[0]!.user_id; });
    const sources = [(await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId, (await activateConnection(app, { tenantId, principalId: userId, connectorType: 'postgres' })).connectionId];
    const fields = await withTenant(migrate, tenantId, async (db) => {
      const make = async (source: string, table: string, column: string) => {
        const name = `${table}.${column}`;
        const dataset = (await db.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'dataset',$3,$4) RETURNING asset_id", [tenantId, source, table, print(tenantId, `d:${source}:${table}`)])).rows[0]!.asset_id;
        const field = (await db.query<{ asset_id: string }>("INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'field',$3,$4) RETURNING asset_id", [tenantId, source, name, print(tenantId, `f:${source}:${name}`)])).rows[0]!.asset_id;
        await db.query("INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural','CONTAINS',$2,$3,'dataset')", [tenantId, dataset, field]);
        await db.query("INSERT INTO graph.id_fields(tenant_id,asset_id,field_name,format_pattern,detection,confidence) VALUES($1,$2,$3,'alphanumeric','inferred',1)", [tenantId, field, name]);
        return { id: field, name };
      };
      return { home: await make(sources[0]!, 'public.patients', 'patient_id'), ref: await make(sources[1]!, 'dbo.visits', 'patient_ref') };
    });
    const write = (field: { id: string; name: string }, set: string[], flip?: string) => withTenant(app, tenantId, async (db) =>
      replaceFieldFingerprints(db, tenantId, field.id, field.name, set.map((value) => print(tenantId, value)), set.map((value) => value === flip ? !inIdSample(value) : inIdSample(value))));
    const state = (field: { id: string }) => withTenant(app, tenantId, async (db) => ({
      rows: (await db.query<{ ctid: string; fingerprint: string; in_sample: boolean }>("SELECT ctid::text,encode(fingerprint,'hex') AS fingerprint,in_sample FROM graph.id_fingerprints WHERE tenant_id=$1 AND asset_id=$2 ORDER BY fingerprint", [tenantId, field.id])).rows,
      field: (await db.query<{ changed: string | null; digest: string | null }>("SELECT fingerprints_changed_at::text AS changed,encode(fingerprint_digest,'hex') AS digest FROM graph.id_fields WHERE tenant_id=$1 AND asset_id=$2", [tenantId, field.id])).rows[0]!,
    }));
    expect(await write(fields.home, values(1, 400))).toBe('replaced'); expect(await write(fields.ref, values(21, 600))).toBe('replaced');
    const first = await state(fields.home);
    expect(first.field.digest).toBe(fingerprintSetDigest(values(1, 400).map((value) => print(tenantId, value)), values(1, 400).map(inIdSample)).toString('hex'));
    const matched = await matchTenantIdentifiers(app, tenantId); const entities = await listIdEntities(app, tenantId);
    // The same set, reversed and with a duplicate: unchanged; no row rewritten, digest and changed-at time kept.
    const again = [...values(1, 400)].reverse(); again.push(again[0]!);
    expect(await write(fields.home, again)).toBe('unchanged');
    expect(await state(fields.home)).toEqual(first);
    expect(await listIdEntities(app, tenantId)).toEqual(entities);
    expect((await matchTenantIdentifiers(app, tenantId)).matches).toBe(matched.matches);
    // One sample flag different: a different set, written.
    const flipped = values(1, 400)[7]!;
    expect(await write(fields.home, values(1, 400), flipped)).toBe('replaced');
    const after = await state(fields.home);
    expect(after.field.digest).not.toBe(first.field.digest);
    expect(after.rows.find((row) => row.fingerprint === print(tenantId, flipped).toString('hex'))!.in_sample).toBe(!inIdSample(flipped));
    // One value different: written, and only that value's rows change.
    expect(await write(fields.home, [...values(1, 399), 'PZZZZ'])).toBe('replaced');
    expect((await state(fields.home)).rows.map((row) => row.fingerprint)).toContain(print(tenantId, 'PZZZZ').toString('hex'));
    // An empty set clears the digest, so the next set is written in full.
    expect(await write(fields.home, [])).toBe('replaced'); expect((await state(fields.home)).field.digest).toBeNull();
    expect(await write(fields.home, values(1, 400))).toBe('replaced'); expect((await state(fields.home)).rows).toHaveLength(400);
  });
});

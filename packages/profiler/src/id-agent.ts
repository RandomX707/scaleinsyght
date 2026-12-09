import { createHash } from 'node:crypto';
import { columnScope, ID_SAMPLE_MINIMUM_DISTINCT, ID_SAMPLE_MODULUS, inIdSample, type ConnectorScope } from '@scaleinsyght/connectors';
import type { Pool, PoolClient } from 'pg';
import type { ReadOnlyConnector } from '@scaleinsyght/connectors';
import { withTenant } from '@scaleinsyght/db';
import { recordAgentRun, tenantAgent } from '@scaleinsyght/registry';
import { fingerprintIdentifier } from '@scaleinsyght/graph';
import { isObjectError, sourceErrorCode } from './source-errors.js';

/** Fields with more distinct values than this are listed as identifier fields but not fingerprinted. */
export const ID_FINGERPRINT_LIMIT = 1_000_000;
/** A cross-source match needs this many shared values, and this share of the smaller set matched. */
const MIN_SHARED = 20;
const MIN_CONTAINMENT = 0.98;
const COLLECTOR = 'id-agent-v1';

/** Decision 80: whether distinct values are every whole number from their smallest to their largest (1, 2, 3 … n). */
export function unbrokenRun(values: string[]): boolean {
  if (!values.length || values.some((value) => !/^-?\d+$/.test(value.trim()))) return false;
  const numbers = [...new Set(values.map((value) => BigInt(value.trim())))];
  let min = numbers[0]!; let max = numbers[0]!;
  for (const number of numbers) { if (number < min) min = number; if (number > max) max = number; }
  return max - min + 1n === BigInt(numbers.length);
}

/** Each field's home: the field it references, or its own asset id when it is only referenced. A field referencing
 * several fields gets the same one whatever order the database returns them in (9 Dec 2026: every discovery rewrites
 * its REFERENCES rows, so the order changed from run to run). In order: a field of this source, a declared reference,
 * the highest confidence, then the referenced field's qualified name and id. */
export function chooseHomes(references: ReadonlyArray<{ from: string; to: string; toName: string; declared: boolean; confidence: number }>, known: (assetId: string) => boolean): Map<string, string> {
  const rank = (row: (typeof references)[number]) => [known(row.to) ? 0 : 1, row.declared ? 0 : 1, -row.confidence] as const;
  const better = (a: (typeof references)[number], b: (typeof references)[number]) => {
    const [x, y] = [rank(a), rank(b)];
    for (let index = 0; index < x.length; index++) if (x[index] !== y[index]) return x[index]! < y[index]!;
    return a.toName !== b.toName ? a.toName < b.toName : a.to < b.to;
  };
  const best = new Map<string, (typeof references)[number]>();
  for (const row of references) { const current = best.get(row.from); if (!current || better(row, current)) best.set(row.from, row); }
  const homeOf = new Map([...best].map(([from, row]) => [from, row.to]));
  for (const row of references) if (!homeOf.has(row.to)) homeOf.set(row.to, row.to);
  return homeOf;
}

type Candidate = { assetId: string; name: string; table: string; column: string; tagged: boolean; declared: boolean; home: string | null };

/** Values are sorted into a coarse format so only like-shaped identifiers are compared. Computed in memory. */
export function formatPattern(values: string[]): string {
  if (!values.length) return 'empty';
  const all = (test: (value: string) => boolean) => values.every(test);
  if (all((value) => /^-?\d+$/.test(value))) return 'integer';
  if (all((value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))) return 'uuid';
  if (all((value) => /^[A-Za-z]{1,6}[-_]?\d{3,}$/.test(value))) return 'letters_digits_code';
  return 'text';
}

/** The ID agent (CLAUDE.md section 7). For one connection: finds identifier fields (columns tagged identifier and the
 * key columns joined to them), stores each distinct value only as a keyed fingerprint (HMAC with a per-tenant key,
 * non-negotiable 6), and proposes probable SAME_AS matches with other connections' identifier fields from fingerprint
 * overlap. Raw values are read, fingerprinted and dropped in this process; none is stored, logged or sent to a model. */
/** The ID agent's candidate fields of one connection, with their table and latest sensitivity tags. K39 (2 Dec 2026): planned from statistics that have not seen the tenant, the plain joins became a cross product of the tenant's assets (a single statement ran for minutes). Each step is now a per-row index lookup (LATERAL ... OFFSET 0, as in K4 and K31), so no estimate can reorder it; CONTAINS joins also name family='structural' so the structural indexes apply. */
export const ID_AGENT_FIELDS_SQL = `SELECT f.asset_id,f.qualified_name,d.qualified_name AS table_name,p.sensitivity_tags AS tags,p.sensitivity_evidence AS evidence FROM graph.assets f
       CROSS JOIN LATERAL(SELECT c.from_asset_id FROM graph.relationships c WHERE c.tenant_id=f.tenant_id AND c.family='structural' AND c.to_asset_id=f.asset_id AND c.relationship_type='CONTAINS' OFFSET 0) c
       CROSS JOIN LATERAL(SELECT d.qualified_name FROM graph.assets d WHERE d.tenant_id=f.tenant_id AND d.asset_id=c.from_asset_id AND d.active OFFSET 0) d
       LEFT JOIN LATERAL(SELECT sensitivity_tags,sensitivity_evidence FROM profiler.field_profiles WHERE tenant_id=f.tenant_id AND asset_id=f.asset_id ORDER BY profile_version DESC LIMIT 1)p ON true
       WHERE f.tenant_id=$1 AND f.source_id=$2 AND f.asset_type='field' AND f.active`;

/**
 * Sets a field's fingerprints to its current value set. Decision 84 (3), 2 Dec 2026: the nightly profile deleted and
 * re-inserted every fingerprint of every field (500,696 dead rows on 4284 after one night), though most values had not
 * changed. Now the new set is staged in a transaction-scoped temporary table, and only rows no longer in it are deleted
 * and only new ones inserted. The field ends with exactly the rows the delete-and-insert left (same fingerprint, sample
 * flag and key version), so every ID match and ID trace reads the same data. Fingerprints keep no history: they were
 * always the current set.
 */
/** Decision 86 (2): a digest of a field's fingerprint set, over its sorted (fingerprint, sample flag) pairs and key
 * version. It reveals nothing a fingerprint does not; equal digests mean the stored rows are already exactly this set. */
export function fingerprintSetDigest(fingerprints: Buffer[], inSample: boolean[]): Buffer {
  const pairs = [...new Set(fingerprints.map((fingerprint, index) => `${fingerprint.toString('hex')}:${inSample[index] ? 1 : 0}`))].sort();
  return createHash('sha256').update(`v1|${pairs.join(',')}`).digest();
}

export async function replaceFieldFingerprints(client: PoolClient, tenantId: string, assetId: string, fieldName: string, fingerprints: Buffer[] | null, inSample: boolean[] | null): Promise<'unchanged' | 'replaced'> {
  // When the set actually changed, the field says so: matching across connections is skipped when nothing it reads
  // changed since the last match (7 Dec 2026).
  const changed = () => client.query('UPDATE graph.id_fields SET fingerprints_changed_at=clock_timestamp() WHERE tenant_id=$1 AND asset_id=$2 AND field_name=$3', [tenantId, assetId, fieldName]);
  const digest = (value: Buffer | null) => client.query('UPDATE graph.id_fields SET fingerprint_digest=$4 WHERE tenant_id=$1 AND asset_id=$2 AND field_name=$3', [tenantId, assetId, fieldName, value]);
  if (!fingerprints?.length) {
    const removed = await client.query('DELETE FROM graph.id_fingerprints WHERE tenant_id=$1 AND asset_id=$2 AND field_name=$3', [tenantId, assetId, fieldName]);
    if (removed.rowCount) await changed();
    await digest(null);
    return 'replaced';
  }
  // Decision 86 (2): the same set as stored is not staged or replaced; matching and the ID trace read the same rows.
  const next = fingerprintSetDigest(fingerprints, inSample!);
  const stored = await client.query<{ fingerprint_digest: Buffer | null }>('SELECT fingerprint_digest FROM graph.id_fields WHERE tenant_id=$1 AND asset_id=$2 AND field_name=$3', [tenantId, assetId, fieldName]);
  if (stored.rows[0]?.fingerprint_digest?.equals(next)) return 'unchanged';
  await client.query('CREATE TEMPORARY TABLE IF NOT EXISTS id_fingerprints_current(fingerprint bytea NOT NULL, in_sample boolean NOT NULL, PRIMARY KEY (fingerprint, in_sample)) ON COMMIT DROP');
  await client.query('TRUNCATE pg_temp.id_fingerprints_current');
  for (let start = 0; start < fingerprints.length; start += 5_000) {
    await client.query('INSERT INTO pg_temp.id_fingerprints_current(fingerprint,in_sample) SELECT f,s FROM unnest($1::bytea[],$2::boolean[]) AS u(f,s) ON CONFLICT DO NOTHING',
      [fingerprints.slice(start, start + 5_000), inSample!.slice(start, start + 5_000)]);
  }
  const deleted = await client.query(`DELETE FROM graph.id_fingerprints g WHERE g.tenant_id=$1 AND g.asset_id=$2 AND g.field_name=$3
      AND NOT (g.key_version=1 AND EXISTS (SELECT 1 FROM pg_temp.id_fingerprints_current c WHERE c.fingerprint=g.fingerprint AND c.in_sample=g.in_sample))`, [tenantId, assetId, fieldName]);
  const inserted = await client.query(`INSERT INTO graph.id_fingerprints(tenant_id,asset_id,field_name,fingerprint,in_sample,key_version)
      SELECT $1,$2,$3,c.fingerprint,c.in_sample,1 FROM pg_temp.id_fingerprints_current c ON CONFLICT DO NOTHING`, [tenantId, assetId, fieldName]);
  if ((deleted.rowCount ?? 0) + (inserted.rowCount ?? 0) > 0) await changed();
  await digest(next);
  return 'replaced';
}

const withoutEmpty = (values: string[] | null): string[] | null => values && values.filter((value) => value.length > 0);

export async function runIdAgent(pool: Pool, input: { tenantId: string; connectionId: string; connector: ReadOnlyConnector; masterKey?: Uint8Array; scope?:ConnectorScope;
  /** K13: called after each step (a field fingerprinted, then a field matched), so a long run shows progress. */
  onTimeout?: (field: string) => Promise<void>;
  onProgress?: (done: number, planned: number) => Promise<void>;
  /** K11: tables the nightly run found unchanged; their identifier fields keep the fingerprints stored last time. */
  unchangedTables?: ReadonlySet<string> }): Promise<{ fields: number; fingerprinted: number; reused: number; skipped: number; matches: number } | undefined> {
  if (!input.masterKey || input.masterKey.byteLength < 32 || !input.connector.distinctValues) return undefined;
  const candidates = await withTenant(pool, input.tenantId, async (client) => {
    const fields = await client.query<{ asset_id: string; qualified_name: string; table_name: string; tags: string[] | null; evidence: Array<{ tag: string; detection: string }> | null}>(
      ID_AGENT_FIELDS_SQL, [input.tenantId, input.connectionId]);
    const references = await client.query<{ from_id: string; to_id: string; to_name: string; declared: boolean; confidence: number }>(
      `SELECT r.from_asset_id AS from_id,r.to_asset_id AS to_id,t.qualified_name AS to_name,q.declared,q.confidence FROM graph.relationships r
         JOIN graph.assets f ON f.tenant_id=r.tenant_id AND f.asset_id=r.from_asset_id JOIN graph.assets t ON t.tenant_id=r.tenant_id AND t.asset_id=r.to_asset_id
         CROSS JOIN LATERAL (SELECT bool_or(a.evidence_method='declared') AS declared,max(a.confidence_score)::float8 AS confidence FROM graph.assertions a WHERE a.tenant_id=r.tenant_id AND a.relationship_id=r.relationship_id
           AND a.valid_to IS NULL AND a.review_status NOT IN ('rejected','stale') AND (a.evidence_method='declared' OR a.confidence_score>=0.98)) q
       WHERE r.tenant_id=$1 AND f.source_id=$2 AND r.relationship_type='REFERENCES' AND q.declared IS NOT NULL ORDER BY r.from_asset_id,r.to_asset_id`, [input.tenantId, input.connectionId]);
    const byId = new Map(fields.rows.map((row) => [row.asset_id, row]));
    const keyed = new Set(references.rows.flatMap((row) => [row.from_id, row.to_id]));
    const homeOf = chooseHomes(references.rows.map((row) => ({ from: row.from_id, to: row.to_id, toName: row.to_name, declared: row.declared, confidence: row.confidence })), (id) => byId.has(id));
    return fields.rows.filter((row) => (row.tags ?? []).includes('identifier') || keyed.has(row.asset_id)).map((row): Candidate => {
      const split = row.qualified_name.lastIndexOf('.');
      const home = homeOf.get(row.asset_id); const homeTable = home ? byId.get(home)?.table_name ?? null : null;
      return { assetId: row.asset_id, name: row.qualified_name, table: row.table_name, column: row.qualified_name.slice(split + 1), tagged: (row.tags ?? []).includes('identifier'),
        declared: (row.evidence ?? []).some((item) => item.tag === 'identifier' && item.detection === 'declared'), home: homeTable };
    });
  });
  // K13: each field is read, fingerprinted and written in its own transaction, as that field's complete current value
  // set (replaced atomically, never mixed across runs); matching then runs field by field. Nothing waits for one long
  // transaction at the end, and progress is reported after every step.
  const fields = candidates.filter((candidate) => !columnScope(input.scope, candidate.table, candidate.column));
  // One progress step per field fingerprinted; matching across connections is its own step (matchTenantIdentifiers).
  const planned = fields.length; let done = 0; let fingerprinted = 0; let skipped = 0; let reused = 0; let unchanged = 0;
  // Decision 86 (1): where the time goes, summed over fields (milliseconds only, never values).
  const spent = { read: 0, hash: 0, store: 0 }; const started = performance.now();
  const timed = async <T>(part: keyof typeof spent, work: () => Promise<T>): Promise<T> => { const at = performance.now(); try { return await work(); } finally { spent[part] += performance.now() - at; } };
  // K11: a field of an unchanged table that already has its value set stored is not read again; its fingerprints are
  // the same values' fingerprints (same tenant key), so reading them would only repeat the work.
  const stored = input.unchangedTables?.size ? new Set(await withTenant(pool, input.tenantId, async (client) => (await client.query<{ key: string }>(
    `SELECT i.asset_id||'|'||i.field_name AS key FROM graph.id_fields i WHERE i.tenant_id=$1 AND i.active AND i.asset_id=ANY($2::uuid[])`,
    [input.tenantId, fields.filter((candidate) => input.unchangedTables!.has(candidate.table)).map((candidate) => candidate.assetId)])).rows.map((row) => row.key))) : new Set<string>();
  const step = async () => { done++; await input.onProgress?.(done, planned); };
  await input.onProgress?.(0, planned);
  for (const candidate of fields) {
    if (input.unchangedTables?.has(candidate.table) && stored.has(`${candidate.assetId}|${candidate.name}`)) {
      // What the field is (hint, detection, confidence) can change with a review even when its values did not.
      await withTenant(pool, input.tenantId, (client) => client.query(
        'UPDATE graph.id_fields SET entity_hint=$4,detection=$5,confidence=$6,active=true WHERE tenant_id=$1 AND asset_id=$2 AND field_name=$3',
        [input.tenantId, candidate.assetId, candidate.name, candidate.home ?? candidate.table, candidate.declared ? 'declared' : 'inferred', candidate.tagged ? 1 : 0.9]));
      reused++; await step(); continue;
    }
    // A field whose values cannot be read in time (a very large table) is skipped and counted, never fatal (decision
    // 58): its earlier fingerprints stay as they were, because its current values are unknown. A connection-level
    // failure still stops the step.
    // Decision 61, as measured on test_emr (445 ID columns): reading every distinct value took 197 s, while applying the
    // rule in SQL took 410 s (a DISTINCT scan reads every row either way, and per-row hashing costs more than it saves).
    // The hour went into fingerprinting, storing and matching 17.3 million values. So a column is read once and the
    // consistent rule applied here: up to ID_SAMPLE_MINIMUM_DISTINCT distinct values are kept whole, larger columns keep
    // the rule's sample. Only a column too large to read whole (over ID_FINGERPRINT_LIMIT) is sampled in SQL.
    let values: string[] | null; let sampled = false;
    try {
      // K47: an empty value is not an identifier, as NULL is not. It is never fingerprinted (fingerprintIdentifier
      // refuses it) or counted; before this, one '' in a column kept whole stopped the whole profile.
      values = withoutEmpty(await timed('read', () => input.connector.distinctValues!(candidate.table, candidate.column, ID_FINGERPRINT_LIMIT)));
      if (values && values.length > ID_SAMPLE_MINIMUM_DISTINCT) { values = values.filter(inIdSample); sampled = true; }
      else if (!values) { values = withoutEmpty(await timed('read', () => input.connector.distinctValues!(candidate.table, candidate.column, ID_FINGERPRINT_LIMIT, { sample: true }))); sampled = Boolean(values); }
    }
    catch (error) {
      const reason = sourceErrorCode(error);
      if (!isObjectError(reason)) throw error;
      if (reason === 'source_query_timeout') await input.onTimeout?.(candidate.name);
      skipped++;
      await step();
      continue;
    }
    const hashing = performance.now();
    const format = values ? formatPattern(values) : 'too_many_values';
    const fingerprints = values ? values.map((value) => Buffer.from(fingerprintIdentifier(input.masterKey!, input.tenantId, value), 'hex')) : null;
    // Whether each value passes the sampling rule, so a whole column can be compared with a sampled one on the same values.
    const inSample = values ? values.map((value) => inIdSample(value)) : null;
    // Decision 80: only whether the whole value set is an unbroken run of whole numbers; never a value or range.
    const run = values && !sampled ? unbrokenRun(values) : false;
    spent.hash += performance.now() - hashing;
    await timed('store', () => withTenant(pool, input.tenantId, async (client) => {
      await client.query(
        `INSERT INTO graph.id_fields(tenant_id,asset_id,field_name,entity_hint,format_pattern,detection,confidence,active,sampled,unbroken_run) VALUES($1,$2,$3,$4,$5,$6,$7,true,$8,$9)
         ON CONFLICT(tenant_id,asset_id,field_name) DO UPDATE SET entity_hint=EXCLUDED.entity_hint,format_pattern=EXCLUDED.format_pattern,detection=EXCLUDED.detection,confidence=EXCLUDED.confidence,active=true,sampled=EXCLUDED.sampled,unbroken_run=EXCLUDED.unbroken_run,detected_at=clock_timestamp()`,
        [input.tenantId, candidate.assetId, candidate.name, candidate.home ?? candidate.table, format, candidate.declared ? 'declared' : 'inferred', candidate.tagged ? 1 : 0.9, sampled, run]);
      // Fingerprints are the field's current value set, never mixed across runs (decision 84 (3): only changed ones are replaced).
      if (await replaceFieldFingerprints(client, input.tenantId, candidate.assetId, candidate.name, fingerprints, inSample) === 'unchanged') unchanged++;
      if (fingerprints?.length) fingerprinted++;
    }));
    await step();
  }
  return withTenant(pool, input.tenantId, async (client) => {
    await client.query(`UPDATE graph.id_fields i SET active=false FROM graph.assets a WHERE i.tenant_id=$1 AND a.tenant_id=i.tenant_id AND a.asset_id=i.asset_id AND a.source_id=$2 AND NOT (i.asset_id=ANY($3::uuid[]))`,
      [input.tenantId, input.connectionId, candidates.map((candidate) => candidate.assetId)]);
    // Logged against the tenant's ID agent (decision 52): counts only, never identifier values. Matching across
    // connections runs separately, once no profile of the tenant is still running (matchTenantIdentifiers).
    await recordAgentRun(client, { tenantId: input.tenantId, agentId: await tenantAgent(client, input.tenantId, 'id'), connectionId: input.connectionId, payload: { action: 'detect', fields: candidates.length, fingerprinted, unchanged, reused, skipped,
      read_ms: Math.round(spent.read), hash_ms: Math.round(spent.hash), store_ms: Math.round(spent.store), total_ms: Math.round(performance.now() - started) } });
    return { fields: candidates.length, fingerprinted, reused, skipped, matches: 0 };
  });
}

type Overlap = { here: string; there: string; there_source: string; shared: string; here_count: string; there_count: string; here_format: string; there_format: string; shared_rule: string; here_rule: string; there_rule: string; sampled: boolean };

/**
 * Probable SAME_AS matches across every pair of the tenant's connections, from shared fingerprints only. Deterministic:
 * the same identifier fields and values always give the same list, whatever order the profiles finished in (K21).
 *   - It runs once no profile of the tenant is queued or running (whenProfilesFinished), over every connection at once,
 *     so no connection is matched against another that is still half profiled.
 *   - Each field keeps its best match in each other connection, chosen from both sides (a pair is kept when it is the
 *     best for either field), and ties are broken by the other field's name, never by a random id.
 *   - Each pair is stored in one canonical direction: from the field whose qualified name sorts first.
 * Under a per-tenant lock; a match no longer supported is closed, never deleted (contract 6).
 */
export async function matchTenantIdentifiers(pool: Pool, tenantId: string): Promise<{ matches: number }> {
  return withTenant(pool, tenantId, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('id-match:'||$1,0))", [tenantId]);
    const fields = (await client.query<{ asset_id: string; source_id: string; name: string; entity_hint: string | null; unbroken_run: boolean | null }>(
      `SELECT i.asset_id,a.source_id,a.qualified_name AS name,i.entity_hint,i.unbroken_run FROM graph.id_fields i JOIN graph.assets a ON a.tenant_id=i.tenant_id AND a.asset_id=i.asset_id AND a.active
       JOIN registry.connections c ON c.tenant_id=a.tenant_id AND c.connection_id=a.source_id AND c.status='active'
       WHERE i.tenant_id=$1 AND i.active ORDER BY a.qualified_name, a.source_id`, [tenantId])).rows;
    const nameOf = new Map(fields.map((field) => [field.asset_id, field.name]));
    // A field's entity: its source and home table (the table it references, or its own).
    const entityOf = new Map(fields.map((field) => [field.asset_id, `${field.source_id}|${field.entity_hint ?? field.name.slice(0, field.name.lastIndexOf('.'))}`]));
    // Decision 80 (amended): a pair with an unbroken run of whole numbers on either side shares values whatever it
    // identifies, so such a pair needs the same
    // column name, or keys to the same entity: each field is a key of, or references, a table of the same name in its own
    // source (declared, or inferred at 0.98 or more).
    const keyed = new Set((await client.query<{ asset_id: string }>(
      `SELECT x.asset_id FROM graph.relationships r CROSS JOIN LATERAL (VALUES (r.from_asset_id),(r.to_asset_id)) x(asset_id)
       WHERE r.tenant_id=$1 AND r.relationship_type='REFERENCES' AND EXISTS(SELECT 1 FROM graph.assertions a WHERE a.tenant_id=r.tenant_id AND a.relationship_id=r.relationship_id
         AND a.valid_to IS NULL AND a.review_status NOT IN ('rejected','stale') AND (a.evidence_method='declared' OR a.confidence_score>=0.98))`, [tenantId])).rows.map((row) => row.asset_id));
    // Skipped when nothing it reads changed since the last full match (approved 7 Dec 2026): the identifier fields of
    // active connections (with when each field's fingerprints last changed), the keyed fields, and the rules below.
    // The same inputs always give the same matches (K21), so the stored result stands.
    const signature = (await client.query<{ s: string }>(
      `SELECT md5(concat_ws('#',$2::text,$3::text,(SELECT coalesce(string_agg(concat_ws('|',i.asset_id,a.source_id,a.qualified_name,i.entity_hint,i.format_pattern,i.sampled,i.unbroken_run,i.fingerprints_changed_at),',' ORDER BY i.asset_id),'')
         FROM graph.id_fields i JOIN graph.assets a ON a.tenant_id=i.tenant_id AND a.asset_id=i.asset_id AND a.active
         JOIN registry.connections c ON c.tenant_id=a.tenant_id AND c.connection_id=a.source_id AND c.status='active' WHERE i.tenant_id=$1 AND i.active))) AS s`,
      [tenantId, `${COLLECTOR}|${MIN_SHARED}|${MIN_CONTAINMENT}|${ID_SAMPLE_MODULUS}`, [...keyed].sort().join(',')])).rows[0]!.s;
    const previous = (await client.query<{ signature: string; matches: number }>('SELECT signature,matches FROM graph.id_match_state WHERE tenant_id=$1', [tenantId])).rows[0];
    if (previous?.signature === signature) {
      await recordAgentRun(client, { tenantId, agentId: await tenantAgent(client, tenantId, 'id'), payload: { action: 'match_skipped', fields: fields.length, matches: previous.matches } });
      return { matches: previous.matches };
    }
    const byAsset = new Map(fields.map((field) => [field.asset_id, field]));
    const bare = (name: string) => name.slice(name.lastIndexOf('.') + 1);
    const runsNeedMore = (here: string, there: string) => {
      const a = byAsset.get(here); const b = byAsset.get(there);
      // Any set of whole numbers inside an unbroken run's range is contained in it, so one run on either side is enough to
      // make shared values meaningless (formats are already equal, so the other side is whole numbers too).
      if (!a || !b || !(a.unbroken_run || b.unbroken_run)) return false;
      if (bare(a.name) === bare(b.name)) return false;
      const home = (field: typeof a) => bare(field.entity_hint ?? field.name.slice(0, field.name.lastIndexOf('.')));
      return !(keyed.has(here) && keyed.has(there) && home(a) === home(b));
    };
    const overlaps: Overlap[] = [];
    for (const field of fields) {
      const others = fields.filter((other) => other.source_id !== field.source_id).map((other) => other.asset_id);
      if (!others.length) continue;
      overlaps.push(...(await client.query<Overlap>(
      `WITH fields AS(SELECT i.asset_id,a.source_id,i.format_pattern,i.sampled FROM graph.id_fields i JOIN graph.assets a ON a.tenant_id=i.tenant_id AND a.asset_id=i.asset_id AND a.active WHERE i.tenant_id=$1 AND i.active),
         sizes AS(SELECT f.asset_id,count(*) AS n,count(*) FILTER (WHERE f.in_sample) AS r FROM graph.id_fingerprints f JOIN fields USING(asset_id) WHERE f.tenant_id=$1 GROUP BY f.asset_id),
         -- OFFSET 0 keeps the lookup a per-row index probe instead of a join the planner may reorder (K4).
         shared AS(SELECT h.asset_id AS here,tf.asset_id AS there,count(*) AS n,count(*) FILTER (WHERE hf.in_sample AND tf.in_sample) AS r
           FROM fields h
           JOIN graph.id_fingerprints hf ON hf.tenant_id=$1 AND hf.asset_id=h.asset_id
           CROSS JOIN LATERAL (SELECT t.asset_id,t.in_sample FROM graph.id_fingerprints t WHERE t.tenant_id=$1 AND t.fingerprint=hf.fingerprint AND t.asset_id=ANY($3::uuid[]) OFFSET 0) tf
           WHERE h.source_id=$2 AND h.asset_id=$4
           GROUP BY h.asset_id,tf.asset_id)
       SELECT s.here,s.there,t.source_id AS there_source,s.n::text AS shared,hs.n::text AS here_count,ts.n::text AS there_count,h.format_pattern AS here_format,t.format_pattern AS there_format,
         s.r::text AS shared_rule,hs.r::text AS here_rule,ts.r::text AS there_rule,(h.sampled OR t.sampled) AS sampled
       FROM shared s JOIN fields h ON h.asset_id=s.here JOIN fields t ON t.asset_id=s.there JOIN sizes hs ON hs.asset_id=s.here JOIN sizes ts ON ts.asset_id=s.there`,
      [tenantId, field.source_id, others, field.asset_id])).rows);
    }
    // K20, in two steps, both under the same fingerprint rules (same format, enough shared values, almost all of the
    // smaller set matched), identifier fields only:
    // 1. Each field's best match in each other connection (closest set size, then the other field's name), from both
    //    sides. This is how a renamed table matches (pat_enc.enc_id with encounters.encounter_id).
    // 2. Any other qualifying pair whose two fields belong to entities already linked in step 1, so
    //    dbo.orders.encounter_id (entity: encounters) also matches public.encounters.encounter_id. Keeping every
    //    qualifying pair without this linked two unrelated keys whose values happen to overlap (patient and encounter
    //    numbers) and merged their identifiers.
    // Each pair is stored from the field whose name sorts first; the list depends only on the fields and their values.
    type Match = { here: string; there: string; shared: number; hereCount: number; thereCount: number; containment: number; jaccard: number; sampled: boolean };
    const qualifying: Match[] = [];
    for (const row of overlaps) {
      // When either field was sampled, both are compared on the values the consistent rule keeps (decision 61).
      const sampled = row.sampled;
      const shared = Number(sampled ? row.shared_rule : row.shared); const hereCount = Number(sampled ? row.here_rule : row.here_count); const thereCount = Number(sampled ? row.there_rule : row.there_count);
      if (!hereCount || !thereCount) continue;
      const containment = shared / Math.min(hereCount, thereCount); const jaccard = shared / (hereCount + thereCount - shared);
      if (row.here_format !== row.there_format || shared < MIN_SHARED || containment < MIN_CONTAINMENT) continue;
      if (runsNeedMore(row.here, row.there)) continue;
      qualifying.push({ here: row.here, there: row.there, shared, hereCount, thereCount, containment, jaccard, sampled });
    }
    const best = new Map<string, Match>();
    for (const match of qualifying) {
      const key = `${match.here}\0${fields.find((field) => field.asset_id === match.there)?.source_id}`; const current = best.get(key);
      if (!current || match.jaccard > current.jaccard || (match.jaccard === current.jaccard && (nameOf.get(match.there) ?? '') < (nameOf.get(current.there) ?? ''))) best.set(key, match);
    }
    const linked = new Set([...best.values()].flatMap((match) => [`${entityOf.get(match.here)}~${entityOf.get(match.there)}`, `${entityOf.get(match.there)}~${entityOf.get(match.here)}`]));
    const pairs = new Map<string, Match>();
    for (const match of [...best.values(), ...qualifying.filter((item) => linked.has(`${entityOf.get(item.here)}~${entityOf.get(item.there)}`))]) {
      const [from, to] = (nameOf.get(match.here) ?? '') <= (nameOf.get(match.there) ?? '') ? [match.here, match.there] : [match.there, match.here];
      if (!pairs.has(`${from}|${to}`)) pairs.set(`${from}|${to}`, match);
    }
    const kept = new Set<string>();
    for (const [key, match] of [...pairs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const [from, to] = key.split('|') as [string, string];
      const relationship = await client.query<{ relationship_id: string }>(
        `INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'structural','SAME_AS',$2,$3,'field')
         ON CONFLICT(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) DO UPDATE SET relationship_type=EXCLUDED.relationship_type RETURNING relationship_id`, [tenantId, from, to]);
      const relationshipId = relationship.rows[0]!.relationship_id; kept.add(relationshipId);
      const counts = { shared: match.shared, here_count: match.hereCount, there_count: match.thereCount, ...(match.sampled ? { sampled: true, sample_rule: `consistent 1 in ${ID_SAMPLE_MODULUS}` } : {}) };
      const current = await client.query<{ assertion_id: string; matched: Record<string, number> | null }>(
        `SELECT a.assertion_id,e.safe_metadata AS matched FROM graph.assertions a JOIN graph.evidence e ON e.tenant_id=a.tenant_id AND e.evidence_id=a.evidence_ids[1]
         WHERE a.tenant_id=$1 AND a.relationship_id=$2 AND a.collector_version=$3 AND a.valid_to IS NULL`, [tenantId, relationshipId, COLLECTOR]);
      const same = current.rows[0] && current.rows[0].matched?.shared === match.shared && Math.min(current.rows[0].matched.here_count ?? 0, current.rows[0].matched.there_count ?? 0) === Math.min(match.hereCount, match.thereCount);
      if (same) continue;
      if (current.rows[0]) await client.query('UPDATE graph.assertions SET valid_to=clock_timestamp() WHERE tenant_id=$1 AND assertion_id=$2', [tenantId, current.rows[0].assertion_id]);
      const evidence = await client.query<{ evidence_id: string }>(`INSERT INTO graph.evidence(tenant_id,evidence_type,safe_metadata) VALUES($1,'fingerprint_overlap',$2::jsonb) RETURNING evidence_id`,
        [tenantId, JSON.stringify({ collector: COLLECTOR, ...counts })]);
      await client.query(`INSERT INTO graph.assertions(tenant_id,relationship_id,evidence_method,evidence_ids,confidence_score,explanation,collector_version) VALUES($1,$2,'inferred',$3,$4,$5,$6)`,
        [tenantId, relationshipId, [evidence.rows[0]!.evidence_id], Number(match.containment.toFixed(4)),
          match.sampled ? `Matched on a consistent sample of ${Math.min(match.hereCount, match.thereCount).toLocaleString('en-US')} values: ${match.shared.toLocaleString('en-US')} of them match by keyed fingerprint`
            : `${match.shared.toLocaleString('en-US')} of ${Math.min(match.hereCount, match.thereCount).toLocaleString('en-US')} values in the smaller field match by keyed fingerprint`, COLLECTOR]);
    }
    // Matches no longer supported by any connection are closed, never deleted (contract 6).
    await client.query(
      `UPDATE graph.assertions a SET valid_to=clock_timestamp() FROM graph.relationships r
       WHERE a.tenant_id=$1 AND r.tenant_id=a.tenant_id AND r.relationship_id=a.relationship_id AND r.relationship_type='SAME_AS' AND a.collector_version=$2 AND a.valid_to IS NULL
         AND NOT (r.relationship_id=ANY($3::uuid[]))`, [tenantId, COLLECTOR, [...kept]]);
    await recordAgentRun(client, { tenantId, agentId: await tenantAgent(client, tenantId, 'id'), payload: { action: 'match', fields: fields.length, matches: pairs.size } });
    await client.query(`INSERT INTO graph.id_match_state(tenant_id,signature,matches) VALUES($1,$2,$3)
      ON CONFLICT (tenant_id) DO UPDATE SET signature=EXCLUDED.signature,matches=EXCLUDED.matches,matched_at=clock_timestamp()`, [tenantId, signature, pairs.size]);
    return { matches: pairs.size };
  });
}

/** Runs tenant-wide ID matching once no profile of the tenant is queued or running (other than `exceptJob`). */
export async function whenProfilesFinished(pool: Pool, tenantId: string, exceptJob?: string): Promise<{ matches: number } | null> {
  const open = await withTenant(pool, tenantId, async (client) => Number((await client.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM profiler.jobs WHERE tenant_id=$1 AND state IN ('QUEUED','RUNNING') AND ($2::uuid IS NULL OR job_id<>$2::uuid)", [tenantId, exceptJob ?? null])).rows[0]!.n));
  return open ? null : matchTenantIdentifiers(pool, tenantId);
}

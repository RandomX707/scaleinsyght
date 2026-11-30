import type { PoolClient } from 'pg';

/**
 * Decision 76: probable copies across connections. Two base tables in different active connections are a probable copy
 * when their names match (ignoring case and schema), their column names are the same set (ignoring case), every column
 * type is compatible, and their stored row counts agree within a small tolerance. Each copy is recorded as an inferred,
 * unverified data-flow link per table and per column, shown at once in Lineage, and offered as an optional Approval
 * matrix finding. Only what profiling already stored is read: no source is queried.
 */
export const COLLECTOR = 'probable-copy-v1';
export const OPERATIONAL = ['postgres', 'sql_server'] as const;
export const WAREHOUSE = ['snowflake', 'databricks'] as const;
const DATABASES = [...OPERATIONAL, ...WAREHOUSE] as string[];
/** Sources whose catalog creation order is a time (seconds since 1970), comparable across sources. PostgreSQL's is an object id. */
const TIMED = new Set(['sql_server', 'snowflake', 'databricks']);

export type CopyDirection = 'operational_to_warehouse' | 'older_first' | 'unknown' | 'set_by_person';
export type CopyTable = {
  assetId: string; sourceId: string; sourceName: string; connectorType: string; connectionCreated: number;
  qualifiedName: string; columns: Array<{ name: string; dataType: string }>; rowCount: number | null; rowCountEstimated: boolean; createdOrder: number | null;
};

/** The type family a column belongs to, for "compatible types". Unknown types keep their own name (must match exactly). */
export function typeFamily(dataType: string): string {
  const type = dataType.toLowerCase().replace(/\(.*$/, '').trim();
  if (/^(tiny|small|medium|big)?int(eger)?\d*$|^(numeric|decimal|number|real|float\d*|double( precision)?|money|smallmoney|serial|bigserial|smallserial|long|short|byte)$/.test(type)) return 'number';
  if (/^(n?var)?char(acter)?( varying)?$|^n?text$|^string$|^citext$|^uuid$|^uniqueidentifier$|^user-defined$|^bpchar$|^name$|^sysname$/.test(type)) return 'text';
  if (/^bool(ean)?$|^bit$/.test(type)) return 'boolean';
  if (/^date$/.test(type)) return 'date';
  if (/^(timestamp|datetime)/.test(type) || /^smalldatetime$|^datetimeoffset$/.test(type)) return 'timestamp';
  if (/^time( with(out)? time zone)?$|^timetz$/.test(type)) return 'time';
  if (/^(bytea|binary|varbinary|image|blob)$/.test(type)) return 'binary';
  if (/^(json|jsonb|variant|object|array|xml|map|struct)/.test(type)) return 'semi';
  return `other:${type}`;
}

/** Row counts agree within max(1 row, 0.5%), or 5% when either count is a catalog estimate (decision 76). */
export function rowCountsAgree(a: CopyTable, b: CopyTable): boolean {
  if (a.rowCount === null || b.rowCount === null) return false;
  const share = a.rowCountEstimated || b.rowCountEstimated ? 0.05 : 0.005;
  return Math.abs(a.rowCount - b.rowCount) <= Math.max(1, share * Math.max(a.rowCount, b.rowCount));
}

const shortName = (qualifiedName: string) => qualifiedName.slice(qualifiedName.lastIndexOf('.') + 1).toLowerCase();
const schemaName = (qualifiedName: string) => qualifiedName.includes('.') ? qualifiedName.slice(0, qualifiedName.lastIndexOf('.')).toLowerCase() : '';

/** Same column names (ignoring case) and a compatible type for every column. */
export function columnsMatch(a: CopyTable, b: CopyTable): boolean {
  if (!a.columns.length || a.columns.length !== b.columns.length) return false;
  const other = new Map(b.columns.map((column) => [column.name.toLowerCase(), typeFamily(column.dataType)]));
  if (other.size !== b.columns.length) return false;
  return a.columns.every((column) => other.get(column.name.toLowerCase()) === typeFamily(column.dataType));
}

/** Which way the copy runs: operational to warehouse, else the older table first when both sources record a time. */
export function copyDirection(a: CopyTable, b: CopyTable): { from: CopyTable; to: CopyTable; direction: CopyDirection } {
  const operational = (table: CopyTable) => (OPERATIONAL as readonly string[]).includes(table.connectorType);
  if (operational(a) !== operational(b)) return operational(a) ? { from: a, to: b, direction: 'operational_to_warehouse' } : { from: b, to: a, direction: 'operational_to_warehouse' };
  if (TIMED.has(a.connectorType) && TIMED.has(b.connectorType) && a.createdOrder !== null && b.createdOrder !== null && a.createdOrder !== b.createdOrder)
    return a.createdOrder < b.createdOrder ? { from: a, to: b, direction: 'older_first' } : { from: b, to: a, direction: 'older_first' };
  // Unknown: drawn from the older connection's table, without an arrowhead.
  const [from, to] = a.connectionCreated <= b.connectionCreated ? [a, b] : [b, a];
  return { from, to, direction: 'unknown' };
}

/** The probable copies between one connection's tables and every other connection's tables. */
export function findProbableCopies(tables: CopyTable[], connectionId: string): Array<{ a: CopyTable; b: CopyTable }> {
  const mine = tables.filter((table) => table.sourceId === connectionId);
  const byName = new Map<string, CopyTable[]>();
  for (const table of tables) if (table.sourceId !== connectionId) byName.set(shortName(table.qualifiedName), [...(byName.get(shortName(table.qualifiedName)) ?? []), table]);
  const pairs: Array<{ a: CopyTable; b: CopyTable }> = [];
  const mineByName = new Map<string, CopyTable[]>();
  for (const table of mine) mineByName.set(shortName(table.qualifiedName), [...(mineByName.get(shortName(table.qualifiedName)) ?? []), table]);
  for (const table of mine) {
    const candidates = (byName.get(shortName(table.qualifiedName)) ?? []).filter((other) => columnsMatch(table, other) && rowCountsAgree(table, other));
    // One candidate per other connection; among several in one connection (or several of mine), the same schema wins.
    for (const sourceId of new Set(candidates.map((other) => other.sourceId))) {
      const inSource = candidates.filter((other) => other.sourceId === sourceId);
      const rivals = (mineByName.get(shortName(table.qualifiedName)) ?? []).filter((own) => inSource.some((other) => columnsMatch(own, other) && rowCountsAgree(own, other)));
      const sameSchema = inSource.filter((other) => schemaName(other.qualifiedName) === schemaName(table.qualifiedName));
      // Unique on both sides: that one. Otherwise only a single same-schema candidate; anything else is ambiguous.
      const pick = sameSchema.length === 1 ? sameSchema[0] : inSource.length === 1 && rivals.length === 1 ? inSource[0] : undefined;
      if (pick) pairs.push({ a: table, b: pick });
    }
  }
  return pairs;
}

/** Every base table of the tenant's active database connections, as profiling last stored it. */
export async function loadCopyTables(client: PoolClient, tenantId: string): Promise<CopyTable[]> {
  const rows = await client.query<{ asset_id: string; source_id: string; source_name: string; connector_type: string; connection_created: Date; qualified_name: string;
    structural: { columns?: Array<{ name: string; data_type: string }> }; statistics: { row_count?: number | null; row_count_estimated?: boolean }; created_order: string | null }>(
    `SELECT d.asset_id,d.source_id,coalesce(nullif(c.display_name,''),c.connector_type) AS source_name,c.connector_type,c.created_at AS connection_created,d.qualified_name,
       v.structural_attributes AS structural,v.statistics,o.created_order::text AS created_order
     FROM graph.assets d JOIN registry.connections c ON c.tenant_id=d.tenant_id AND c.connection_id=d.source_id AND c.status='active' AND c.connector_type=ANY($2::text[])
     JOIN LATERAL(SELECT structural_attributes,statistics FROM graph.asset_versions WHERE tenant_id=d.tenant_id AND asset_id=d.asset_id ORDER BY version DESC LIMIT 1)v ON true
     LEFT JOIN graph.object_origins o ON o.tenant_id=d.tenant_id AND o.source_id=d.source_id AND o.qualified_name=d.qualified_name
     WHERE d.tenant_id=$1 AND d.asset_type='dataset' AND d.active AND v.structural_attributes->>'object_type'='table'`, [tenantId, DATABASES]);
  return rows.rows.map((row) => ({
    assetId: row.asset_id, sourceId: row.source_id, sourceName: row.source_name, connectorType: row.connector_type, connectionCreated: row.connection_created.getTime(),
    qualifiedName: row.qualified_name, columns: (row.structural.columns ?? []).map((column) => ({ name: column.name, dataType: column.data_type })),
    rowCount: row.statistics.row_count ?? null, rowCountEstimated: row.statistics.row_count_estimated === true,
    createdOrder: row.created_order === null ? null : Number(row.created_order),
  }));
}

type Measured = { tags: string[]; nullRate: number | null; distinctCount: number | null; exactDistinct: boolean; averageLength: number | null };
export type CopyDifference = { column: string; measure: 'null rate' | 'distinct values' | 'average length'; from: string; to: string };

/** Each column's latest stored profile statistics (no source is read), keyed by lower-case column name. */
async function measuredColumns(client: PoolClient, tenantId: string, datasetId: string): Promise<Map<string, Measured>> {
  const rows = await client.query<{ name: string; tags: string[] | null; null_rate: string | null; distinct_count: string | null; estimated: boolean | null; sampled: boolean | null; average_length: string | null }>(
    `SELECT f.qualified_name AS name,p.sensitivity_tags AS tags,p.null_rate::text,p.distinct_count::text,p.statistics_estimated AS estimated,p.distinct_from_sample AS sampled,p.average_length::text
     FROM graph.relationships c JOIN graph.assets f ON f.tenant_id=c.tenant_id AND f.asset_id=c.to_asset_id
     JOIN LATERAL(SELECT sensitivity_tags,null_rate,distinct_count,statistics_estimated,distinct_from_sample,average_length FROM profiler.field_profiles WHERE tenant_id=f.tenant_id AND asset_id=f.asset_id ORDER BY profile_version DESC LIMIT 1)p ON true
     WHERE c.tenant_id=$1 AND c.from_asset_id=$2 AND c.family='structural' AND c.relationship_type='CONTAINS'`, [tenantId, datasetId]);
  const number = (value: string | null) => (value === null ? null : Number(value));
  return new Map(rows.rows.map((row) => [row.name.slice(row.name.lastIndexOf('.') + 1).toLowerCase(), {
    tags: row.tags ?? [], nullRate: number(row.null_rate), distinctCount: number(row.distinct_count), exactDistinct: !row.estimated && !row.sampled, averageLength: number(row.average_length) }]));
}

const percent = (value: number) => `${(value * 100).toLocaleString('en-US', { maximumFractionDigits: 1 })}%`;
/**
 * Measurable differences between two copies' columns, from statistics both profiles already stored (decision 76):
 * null rate (0.5 percentage points or more apart), exact distinct counts, and average text length (half a character or
 * more). A column tagged sensitive on either side has no statistics (contract 7) and is listed as not compared.
 */
export function copyDifferences(columns: string[], from: Map<string, Measured>, to: Map<string, Measured>): { differences: CopyDifference[]; notCompared: string[] } {
  const differences: CopyDifference[] = []; const notCompared: string[] = [];
  for (const column of columns) {
    const a = from.get(column.toLowerCase()); const b = to.get(column.toLowerCase());
    if (!a || !b) continue;
    if (a.tags.length || b.tags.length) { notCompared.push(column); continue; }
    if (a.nullRate !== null && b.nullRate !== null && Math.abs(a.nullRate - b.nullRate) >= 0.005) differences.push({ column, measure: 'null rate', from: percent(a.nullRate), to: percent(b.nullRate) });
    if (a.exactDistinct && b.exactDistinct && a.distinctCount !== null && b.distinctCount !== null && a.distinctCount !== b.distinctCount)
      differences.push({ column, measure: 'distinct values', from: a.distinctCount.toLocaleString('en-US'), to: b.distinctCount.toLocaleString('en-US') });
    if (a.averageLength !== null && b.averageLength !== null && Math.abs(a.averageLength - b.averageLength) >= 0.5)
      differences.push({ column, measure: 'average length', from: a.averageLength.toLocaleString('en-US', { maximumFractionDigits: 1 }), to: b.averageLength.toLocaleString('en-US', { maximumFractionDigits: 1 }) });
  }
  return { differences, notCompared };
}

/** The sentence on a probable copy: the same tables and row counts, then what differs, then what could not be compared. */
export function copyExplanation(columns: number, rows: { from: string; to: string; fromSource: string; toSource: string }, compared: { differences: CopyDifference[]; notCompared: string[] }, direction: CopyDirection): string {
  const head = `Probable copy${direction === 'unknown' ? ' (same data in both; direction unknown)' : ''}: same table name, the same ${columns} columns with compatible types, and row counts that agree (${rows.from} in ${rows.fromSource}, ${rows.to} in ${rows.toSource}).`;
  const differ = compared.differences.length
    ? ` These columns differ: ${compared.differences.map((item) => `${item.column} ${item.measure} ${item.from} vs ${item.to}`).join('; ')}.`
    : ' No measured difference in the columns both profiles measure.';
  const skipped = compared.notCompared.length ? ` Not compared (tagged sensitive, so no statistics are collected): ${compared.notCompared.join(', ')}.` : '';
  return head + differ + skipped;
}

async function relationship(client: PoolClient, tenantId: string, from: string, to: string, granularity: 'dataset' | 'field'): Promise<string> {
  const inserted = await client.query<{ relationship_id: string }>(
    `INSERT INTO graph.relationships(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,'data_flow','MAPS_TO',$2,$3,$4)
     ON CONFLICT(tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) DO UPDATE SET granularity=EXCLUDED.granularity RETURNING relationship_id`,
    [tenantId, from, to, granularity]);
  return inserted.rows[0]!.relationship_id;
}

/** The fields of each dataset, keyed by lower-case column name. */
async function fieldsOf(client: PoolClient, tenantId: string, datasetIds: string[]): Promise<Map<string, Map<string, string>>> {
  const rows = await client.query<{ dataset_id: string; dataset_name: string; asset_id: string; qualified_name: string }>(
    `SELECT d.asset_id AS dataset_id,d.qualified_name AS dataset_name,f.asset_id,f.qualified_name FROM graph.assets d
     JOIN graph.relationships r ON r.tenant_id=d.tenant_id AND r.from_asset_id=d.asset_id AND r.relationship_type='CONTAINS'
     JOIN graph.assets f ON f.tenant_id=r.tenant_id AND f.asset_id=r.to_asset_id AND f.asset_type='field' AND f.active
     WHERE d.tenant_id=$1 AND d.asset_id=ANY($2::uuid[])`, [tenantId, datasetIds]);
  const fields = new Map<string, Map<string, string>>();
  for (const row of rows.rows) {
    const column = row.qualified_name.startsWith(`${row.dataset_name}.`) ? row.qualified_name.slice(row.dataset_name.length + 1) : row.qualified_name.slice(row.qualified_name.lastIndexOf('.') + 1);
    fields.set(row.dataset_id, (fields.get(row.dataset_id) ?? new Map()).set(column.toLowerCase(), row.asset_id));
  }
  return fields;
}

/** Records one copy's table and column assertions (one evidence item); returns the table assertion and the column ones. */
export async function assertCopy(client: PoolClient, tenantId: string, copy: { from: CopyTable; to: CopyTable; direction: CopyDirection; setBy?: string }, evidenceId?: string): Promise<{ tableAssertionId: string; columnAssertionIds: string[] }> {
  const { from, to, direction } = copy;
  const compared = copyDifferences(from.columns.map((column) => column.name), await measuredColumns(client, tenantId, from.assetId), await measuredColumns(client, tenantId, to.assetId));
  const evidence = evidenceId ?? (await client.query<{ evidence_id: string }>(
    `INSERT INTO graph.evidence(tenant_id,evidence_type,safe_metadata) VALUES($1,'probable_copy',$2::jsonb) RETURNING evidence_id`,
    [tenantId, JSON.stringify({ from_source: from.sourceName, from_table: from.qualifiedName, from_row_count: from.rowCount, to_source: to.sourceName, to_table: to.qualifiedName,
      to_row_count: to.rowCount, columns: from.columns.length, differences: compared.differences, not_compared: compared.notCompared, tolerance: from.rowCountEstimated || to.rowCountEstimated ? 'max(1 row, 5%) (a count is a catalog estimate)' : 'max(1 row, 0.5%)' })])).rows[0]!.evidence_id;
  const transformation = JSON.stringify({ kind: 'probable_copy', direction, ...(copy.setBy ? { set_by: copy.setBy } : {}) });
  const count = (value: number | null) => value === null ? 'unknown' : value.toLocaleString('en-US');
  const explanation = copyExplanation(from.columns.length, { from: count(from.rowCount), to: count(to.rowCount), fromSource: from.sourceName, toSource: to.sourceName }, compared, direction);
  const insert = (relationshipId: string, text: string) => client.query<{ assertion_id: string }>(
    `INSERT INTO graph.assertions(tenant_id,relationship_id,evidence_method,review_status,verification,evidence_ids,confidence_score,explanation,transformation,collector_version,valid_from)
     VALUES($1,$2,'inferred','unreviewed','unverified',ARRAY[$3::uuid],0.8,$4,$5::jsonb,$6,clock_timestamp()) RETURNING assertion_id`,
    [tenantId, relationshipId, evidence, text, transformation, COLLECTOR]).then((result) => result.rows[0]!.assertion_id);
  const tableAssertionId = await insert(await relationship(client, tenantId, from.assetId, to.assetId, 'dataset'), explanation);
  const fields = await fieldsOf(client, tenantId, [from.assetId, to.assetId]);
  const columnAssertionIds: string[] = [];
  for (const column of from.columns) {
    const a = fields.get(from.assetId)?.get(column.name.toLowerCase()); const b = fields.get(to.assetId)?.get(column.name.toLowerCase());
    if (!a || !b) continue;
    const own = compared.differences.filter((item) => item.column === column.name);
    const text = own.length ? `Probable copy of the column of the same name; it differs: ${own.map((item) => `${item.measure} ${item.from} vs ${item.to}`).join('; ')}.`
      : compared.notCompared.includes(column.name) ? 'Probable copy of the column of the same name; not compared (tagged sensitive, so no statistics are collected).'
      : 'Probable copy of the column of the same name.';
    columnAssertionIds.push(await insert(await relationship(client, tenantId, a, b, 'field'), text));
  }
  return { tableAssertionId, columnAssertionIds };
}

/** Pairs of datasets that already have a probable-copy link in either direction, in any state (never re-created). */
async function knownPairs(client: PoolClient, tenantId: string): Promise<Set<string>> {
  const rows = await client.query<{ from_asset_id: string; to_asset_id: string }>(
    `SELECT DISTINCT r.from_asset_id,r.to_asset_id FROM graph.relationships r JOIN graph.assertions a ON a.tenant_id=r.tenant_id AND a.relationship_id=r.relationship_id
     WHERE r.tenant_id=$1 AND r.family='data_flow' AND r.granularity='dataset' AND a.collector_version=$2`, [tenantId, COLLECTOR]);
  return new Set(rows.rows.flatMap((row) => [`${row.from_asset_id}|${row.to_asset_id}`, `${row.to_asset_id}|${row.from_asset_id}`]));
}

/**
 * Infers the probable copies of one connection's tables (decision 76), records each new one and its Approval matrix
 * finding (under `jobId`). Pairs already linked in either direction, whatever their status, are left alone.
 */
export async function inferProbableCopies(client: PoolClient, input: { tenantId: string; connectionId: string; jobId: string }): Promise<{ tables: number; columns: number }> {
  const known = await knownPairs(client, input.tenantId);
  let tables = 0; let columns = 0;
  for (const { a, b } of findProbableCopies(await loadCopyTables(client, input.tenantId), input.connectionId)) {
    if (known.has(`${a.assetId}|${b.assetId}`)) continue;
    const copy = copyDirection(a, b);
    const recorded = await assertCopy(client, input.tenantId, copy);
    known.add(`${a.assetId}|${b.assetId}`); known.add(`${b.assetId}|${a.assetId}`);
    await client.query(
      `INSERT INTO profiler.findings(tenant_id,connection_id,job_id,kind,subject,detail,asset_id,assertion_id) VALUES($1,$2,$3,'probable_copy',$4,$5::jsonb,$6,$7)
       ON CONFLICT DO NOTHING`,
      [input.tenantId, input.connectionId, input.jobId, `${copy.from.qualifiedName} → ${copy.to.qualifiedName}`.slice(0, 500),
        JSON.stringify({ fromSource: copy.from.sourceName, fromTable: copy.from.qualifiedName, toSource: copy.to.sourceName, toTable: copy.to.qualifiedName, direction: copy.direction,
          columns: copy.from.columns.length, columnAssertionIds: recorded.columnAssertionIds }), copy.to.assetId, recorded.tableAssertionId]);
    tables += 1; columns += recorded.columnAssertionIds.length;
  }
  return { tables, columns };
}

/** The current probable-copy table link of a relationship (table or column level), with its column assertions. */
async function currentCopy(client: PoolClient, tenantId: string, relationshipId: string) {
  const datasets = await client.query<{ from_dataset: string; to_dataset: string }>(
    `SELECT CASE WHEN r.granularity='dataset' THEN r.from_asset_id ELSE fc.from_asset_id END AS from_dataset,
            CASE WHEN r.granularity='dataset' THEN r.to_asset_id ELSE tc.from_asset_id END AS to_dataset
     FROM graph.relationships r
     LEFT JOIN graph.relationships fc ON fc.tenant_id=r.tenant_id AND fc.to_asset_id=r.from_asset_id AND fc.relationship_type='CONTAINS'
     LEFT JOIN graph.relationships tc ON tc.tenant_id=r.tenant_id AND tc.to_asset_id=r.to_asset_id AND tc.relationship_type='CONTAINS'
     WHERE r.tenant_id=$1 AND r.relationship_id=$2 AND r.family='data_flow'`, [tenantId, relationshipId]);
  const pair = datasets.rows[0]; if (!pair) return null;
  const table = await client.query<{ assertion_id: string; evidence_id: string; transformation: { direction?: CopyDirection } }>(
    `SELECT a.assertion_id,a.evidence_ids[1] AS evidence_id,a.transformation FROM graph.relationships r JOIN graph.assertions a ON a.tenant_id=r.tenant_id AND a.relationship_id=r.relationship_id
     WHERE r.tenant_id=$1 AND r.granularity='dataset' AND r.from_asset_id=$2 AND r.to_asset_id=$3 AND a.collector_version=$4 AND a.valid_to IS NULL AND a.review_status NOT IN ('rejected','stale')
     ORDER BY a.captured_at DESC LIMIT 1 FOR UPDATE OF a`, [tenantId, pair.from_dataset, pair.to_dataset, COLLECTOR]);
  const found = table.rows[0]; if (!found) return null;
  const columnAssertions = await client.query<{ assertion_id: string }>(
    `SELECT a.assertion_id FROM graph.relationships r
     JOIN graph.relationships fc ON fc.tenant_id=r.tenant_id AND fc.to_asset_id=r.from_asset_id AND fc.relationship_type='CONTAINS' AND fc.from_asset_id=$2
     JOIN graph.relationships tc ON tc.tenant_id=r.tenant_id AND tc.to_asset_id=r.to_asset_id AND tc.relationship_type='CONTAINS' AND tc.from_asset_id=$3
     JOIN graph.assertions a ON a.tenant_id=r.tenant_id AND a.relationship_id=r.relationship_id AND a.collector_version=$4 AND a.valid_to IS NULL AND a.review_status NOT IN ('rejected','stale')
     WHERE r.tenant_id=$1 AND r.granularity='field' AND r.family='data_flow'`, [tenantId, pair.from_dataset, pair.to_dataset, COLLECTOR]);
  return { fromDataset: pair.from_dataset, toDataset: pair.to_dataset, tableAssertionId: found.assertion_id, evidenceId: found.evidence_id,
    columnAssertionIds: columnAssertions.rows.map((row) => row.assertion_id) };
}

/** Sets the review status of a probable copy's table and column assertions; never its verification (contract 6). */
export async function reviewCopyAssertions(client: PoolClient, tenantId: string, assertionIds: string[], status: 'accepted' | 'rejected', principalId: string): Promise<void> {
  await client.query(`UPDATE graph.assertions SET review_status=$3,reviewer_id=$4,reviewed_at=clock_timestamp() WHERE tenant_id=$1 AND assertion_id=ANY($2::uuid[]) AND collector_version='${COLLECTOR}'`,
    [tenantId, assertionIds, status, principalId]);
}

/** Rejects a probable copy from its Lineage detail panel; its open finding is closed as rejected. */
export async function rejectProbableCopy(client: PoolClient, input: { tenantId: string; principalId: string; relationshipId: string }): Promise<boolean> {
  const copy = await currentCopy(client, input.tenantId, input.relationshipId); if (!copy) return false;
  await reviewCopyAssertions(client, input.tenantId, [copy.tableAssertionId, ...copy.columnAssertionIds], 'rejected', input.principalId);
  await client.query(`UPDATE profiler.findings SET status='rejected',decided_by=$3,decided_at=clock_timestamp() WHERE tenant_id=$1 AND assertion_id=$2 AND status='open'`,
    [input.tenantId, copy.tableAssertionId, input.principalId]);
  return true;
}

/**
 * Flips a probable copy's direction from its Lineage detail panel: the current table and column assertions end
 * (valid_to, kept for past dates) and the reverse is asserted, still inferred and unverified, marked as set by a person.
 * An open finding moves to the new table assertion.
 */
export async function flipProbableCopy(client: PoolClient, input: { tenantId: string; principalId: string; relationshipId: string }): Promise<{ relationshipId: string } | null> {
  const copy = await currentCopy(client, input.tenantId, input.relationshipId); if (!copy) return null;
  await client.query(`UPDATE graph.assertions SET valid_to=clock_timestamp() WHERE tenant_id=$1 AND assertion_id=ANY($2::uuid[])`, [input.tenantId, [copy.tableAssertionId, ...copy.columnAssertionIds]]);
  const tables = new Map((await loadCopyTables(client, input.tenantId)).map((table) => [table.assetId, table]));
  const from = tables.get(copy.toDataset); const to = tables.get(copy.fromDataset);
  if (!from || !to) throw new Error('probable_copy_tables_missing');
  const recorded = await assertCopy(client, input.tenantId, { from, to, direction: 'set_by_person', setBy: input.principalId }, copy.evidenceId);
  await client.query(`UPDATE profiler.findings SET assertion_id=$3,asset_id=$4,subject=$5,detail=detail||$6::jsonb WHERE tenant_id=$1 AND assertion_id=$2`,
    [input.tenantId, copy.tableAssertionId, recorded.tableAssertionId, to.assetId, `${from.qualifiedName} → ${to.qualifiedName}`.slice(0, 500),
      JSON.stringify({ fromSource: from.sourceName, fromTable: from.qualifiedName, toSource: to.sourceName, toTable: to.qualifiedName, direction: 'set_by_person', columnAssertionIds: recorded.columnAssertionIds })]);
  const relationship = await client.query<{ relationship_id: string }>('SELECT relationship_id FROM graph.assertions WHERE tenant_id=$1 AND assertion_id=$2', [input.tenantId, recorded.tableAssertionId]);
  return { relationshipId: relationship.rows[0]!.relationship_id };
}

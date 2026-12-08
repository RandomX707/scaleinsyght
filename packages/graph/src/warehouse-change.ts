import { createHash } from 'node:crypto';
import type { PoolClient } from '@scaleinsyght/db';
import { relinkDbtWarehouseSources } from './dbt-artifacts.js';

/**
 * Decision 89 (7 Dec 2026, second PR): a dbt or Tableau connection's warehouse can be changed in Manage. Inside one write
 * transaction, this connection's lineage against the old warehouse becomes inactive: each current assertion from the
 * connection's own collectors whose edge touches an asset of the old warehouse gets valid_to. Nothing is deleted, and
 * it stays queryable for past dates (contract 6).
 *   - dbt: the import's and the relink's assertions. An assertion is this project's when its evidence names the
 *     connection (from 7 Dec 2026) or, for older evidence, names one of this project's models as its target.
 *   - Tableau: the workbook's assertions, whose evidence has always named the connection.
 * Returns the assertions it retired.
 */
const COLLECTORS: Record<'dbt' | 'tableau', string[]> = { dbt: ['dbt-artifacts-v1', 'dbt-source-relink-v1'], tableau: ['tableau-twb-v1'] };

export async function retireWarehouseLineage(client: PoolClient, input: { tenantId: string; connectionId: string; connectorType: 'dbt' | 'tableau'; oldWarehouseId: string }): Promise<string[]> {
  const models = input.connectorType === 'dbt' ? (await client.query<{ models: string[] }>(
    `SELECT coalesce(array_agg(o->>'name'),'{}') AS models FROM registry.connections c, jsonb_array_elements(coalesce(c.dbt_import->'objects','[]'::jsonb)) o
     WHERE c.tenant_id=$1 AND c.connection_id=$2 AND o->>'type'='model'`, [input.tenantId, input.connectionId])).rows[0]!.models : [];
  const retired = await client.query<{ assertion_id: string }>(
    `UPDATE graph.assertions a SET valid_to=clock_timestamp()
     FROM graph.relationships r
     WHERE a.tenant_id=$1 AND r.tenant_id=a.tenant_id AND r.relationship_id=a.relationship_id AND a.valid_to IS NULL AND a.collector_version=ANY($3::text[])
       AND EXISTS (SELECT 1 FROM graph.assets x WHERE x.tenant_id=r.tenant_id AND x.asset_id IN (r.from_asset_id,r.to_asset_id) AND x.source_id=$4)
       AND EXISTS (SELECT 1 FROM graph.evidence e WHERE e.tenant_id=a.tenant_id AND e.evidence_id=ANY(a.evidence_ids) AND (
         e.safe_metadata->>'connection_id'=$2::text OR e.safe_metadata->>'project_id'=$2::text
         OR (e.evidence_type='dbt_manifest' AND NOT e.safe_metadata ? 'connection_id' AND e.safe_metadata->>'target'=ANY($5::text[]))))
     RETURNING a.assertion_id`,
    [input.tenantId, input.connectionId, COLLECTORS[input.connectorType], input.oldWarehouseId, models]);
  return retired.rows.map((row) => row.assertion_id);
}

/** The reason on a model whose column lineage, or whose steps from other models, came from a manifest built for the
 * previous warehouse: the stored import keeps neither the compiled SQL nor model-to-model dependencies. */
export const dbtColumnLineageGapReason = (previous: string, next: string) =>
  `Column lineage and steps from other models were read from a manifest built for ${previous}; upload a manifest built for ${next} to trace them`;

/**
 * Decision 89 as approved (Yashaswi, 8 Dec 2026): a dbt project moves to another warehouse from its stored import, with
 * no new upload. After this connection's lineage against the old warehouse is retired (above), each declared
 * source-to-model dependency in the stored import gets its source gap against the model as the new warehouse holds it
 * (or the project's own asset when the warehouse does not), and the existing relink step closes every gap whose source
 * the new warehouse exposes. A source the new warehouse does not expose stays an open gap: it is never shown as linked.
 * What the stored import cannot rebuild (column lineage and model-to-model steps, both read from compiled SQL) is not
 * guessed: each model that had them gets an open gap asking for a manifest built for the new warehouse.
 */
export async function relinkDbtProjectToWarehouse(client: PoolClient, input: { tenantId: string; connectionId: string; oldWarehouseId: string; newWarehouseId: string; previousName: string; nextName: string }):
  Promise<{ retired: number; dependencies: number; modelsNeedingManifest: string[] }> {
  const stored = (await client.query<{ dbt_import: { objects?: Array<{ type: string; name: string }>; sourceDependencies?: Array<{ source: string; model: string }> } | null }>(
    'SELECT dbt_import FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2', [input.tenantId, input.connectionId])).rows[0]?.dbt_import;
  // Imports made before source dependencies were stored cannot be relinked; nothing is changed for them.
  if (!stored || !Array.isArray(stored.sourceDependencies)) throw new Error('dbt_import_has_no_dependencies');
  const models = new Set((stored.objects ?? []).filter((object) => object.type === 'model').map((object) => object.name));
  const sources = new Set((stored.objects ?? []).filter((object) => object.type === 'source').map((object) => object.name));
  const retired = await retireWarehouseLineage(client, { tenantId: input.tenantId, connectionId: input.connectionId, connectorType: 'dbt', oldWarehouseId: input.oldWarehouseId });
  // Models whose retired lineage included column edges or a step from another model: the stored import cannot rebuild these.
  const lost = await client.query<{ model: string }>(
    `SELECT DISTINCT coalesce(parent.qualified_name,t.qualified_name) AS model
     FROM graph.assertions a JOIN graph.relationships r ON r.tenant_id=a.tenant_id AND r.relationship_id=a.relationship_id
     JOIN graph.assets t ON t.tenant_id=r.tenant_id AND t.asset_id=r.to_asset_id
     JOIN graph.assets f ON f.tenant_id=r.tenant_id AND f.asset_id=r.from_asset_id
     LEFT JOIN graph.relationships c ON r.granularity='field' AND c.tenant_id=r.tenant_id AND c.family='structural' AND c.relationship_type='CONTAINS' AND c.to_asset_id=r.to_asset_id
     LEFT JOIN graph.assets parent ON parent.tenant_id=c.tenant_id AND parent.asset_id=c.from_asset_id
     WHERE a.tenant_id=$1 AND a.assertion_id=ANY($2::uuid[]) AND a.collector_version='dbt-artifacts-v1'
       AND (r.granularity='field' OR NOT f.qualified_name=ANY($3::text[]))`,
    [input.tenantId, retired, [...sources]]);
  const needing = lost.rows.map((row) => row.model).filter((model) => models.has(model)).sort();
  // The model as the new warehouse holds it, or the project's own asset for a model the warehouse does not expose.
  const target = async (model: string) => {
    const found = await client.query<{ asset_id: string }>(
      "SELECT asset_id FROM graph.assets WHERE tenant_id=$1 AND source_id=$2 AND qualified_name=$3 AND asset_type='dataset' AND active", [input.tenantId, input.newWarehouseId, model]);
    if (found.rows[0]) return found.rows[0].asset_id;
    return (await client.query<{ asset_id: string }>(
      `INSERT INTO graph.assets(tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,'dataset',$3,$4)
       ON CONFLICT(tenant_id,source_id,qualified_name) DO UPDATE SET active=true,last_seen_at=clock_timestamp() RETURNING asset_id`,
      [input.tenantId, input.connectionId, model, createHash('sha256').update(`${input.connectionId}\0${model}`).digest()])).rows[0]!.asset_id;
  };
  // A gap row is unique on its assets and reason, closed or not: one that already exists is left as it is, and the relink
  // step treats a gap whose closing assertion is no longer current as open (dbt-artifacts.ts).
  const gap = (assetId: string, reason: string) => client.query(
    'INSERT INTO graph.gaps(tenant_id,between_asset_ids,reason) VALUES($1,$2,$3) ON CONFLICT(tenant_id,between_asset_ids,reason) DO NOTHING', [input.tenantId, [assetId], reason]);
  for (const dependency of stored.sourceDependencies) await gap(await target(dependency.model), `dbt reads ${dependency.source}, which no connected source exposes`);
  for (const model of needing) await gap(await target(model), dbtColumnLineageGapReason(input.previousName, input.nextName));
  await relinkDbtWarehouseSources(client, input.tenantId, input.newWarehouseId);
  // The connector card reads these until the next manifest upload replaces the stored import.
  await client.query(
    `UPDATE registry.connections SET dbt_import=dbt_import||jsonb_build_object('warehouseChangedAt',clock_timestamp(),'modelsNeedingManifest',$3::integer)
     WHERE tenant_id=$1 AND connection_id=$2`, [input.tenantId, input.connectionId, needing.length]);
  return { retired: retired.length, dependencies: stored.sourceDependencies.length, modelsNeedingManifest: needing };
}

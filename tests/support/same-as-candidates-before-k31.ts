// The SAME_AS candidate query as it was before the K31 rewrite (commit 924260b), kept only to prove the rewrite returns
// exactly the same candidates in the same order (tests/contracts/c3_same_as_candidates_plan_stable.test.ts and
// tests/testbed/c6_testbed_id_trace.test.ts). $1 is the tenant, $2 the selected source ids in order.
export const SAME_AS_CANDIDATES_BEFORE_K31 = `SELECT a.assertion_id, 'SAME_AS' AS relationship_type, a.review_status,a.verification,a.confidence_score::float8 AS confidence,
          -- Overlap of the two value sets (shared / union) from the fingerprint evidence; 1 means the same set (exact).
          (SELECT CASE WHEN (e.safe_metadata->>'shared') IS NULL THEN NULL ELSE (e.safe_metadata->>'shared')::float8/NULLIF((e.safe_metadata->>'here_count')::float8+(e.safe_metadata->>'there_count')::float8-(e.safe_metadata->>'shared')::float8,0) END
             FROM graph.evidence e WHERE e.tenant_id=a.tenant_id AND e.evidence_id=a.evidence_ids[1]) AS overlap,
          true AS current,
          jsonb_build_object('source_index',array_position($2::uuid[],l.source_id)-1,'source_id',l.source_id,'field_id',l.asset_id,'column',l.qualified_name) AS "left",
          jsonb_build_object('source_index',array_position($2::uuid[],rr.source_id)-1,'source_id',rr.source_id,'field_id',rr.asset_id,'column',rr.qualified_name) AS "right",
          'text' AS key_type
       FROM graph.assertions a JOIN graph.relationships r USING(tenant_id,relationship_id)
       JOIN graph.assets l ON l.tenant_id=r.tenant_id AND l.asset_id=r.from_asset_id
       JOIN graph.assets rr ON rr.tenant_id=r.tenant_id AND rr.asset_id=r.to_asset_id
       -- Identifier fields only (the ID agent's active fields on both sides).
       JOIN graph.id_fields il ON il.tenant_id=l.tenant_id AND il.asset_id=l.asset_id AND il.active
       JOIN graph.id_fields ir ON ir.tenant_id=rr.tenant_id AND ir.asset_id=rr.asset_id AND ir.active
       WHERE a.tenant_id=$1 AND a.valid_to IS NULL AND a.review_status IN ('accepted','unreviewed')
         AND l.active AND rr.active AND l.asset_type='field' AND rr.asset_type='field' AND r.relationship_type='SAME_AS'
         AND l.source_id=ANY($2::uuid[]) AND rr.source_id=ANY($2::uuid[]) AND l.source_id<>rr.source_id
       -- Ties are broken by the two columns' names, which are stable; assertion ids are random per tenant, so ordering by
       -- them gave each run a different candidate order (and request), which could never replay.
       ORDER BY LEAST(l.qualified_name,rr.qualified_name), GREATEST(l.qualified_name,rr.qualified_name), a.assertion_id LIMIT 500`;

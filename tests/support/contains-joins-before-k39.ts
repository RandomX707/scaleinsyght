// The four CONTAINS-join statements as they were before K39 (main at 44f1caf), verbatim, kept so tests can show the fixed
// statements return the same rows (tests/contracts/c3_contains_joins_plan_stable.test.ts, tests/testbed/c6_testbed_id_trace.test.ts).
export const PLANNER_CATALOG_BEFORE_K39 = `SELECT c.connection_id AS source_id,coalesce(jsonb_agg(jsonb_build_object('qualified_name',d.qualified_name,'columns',coalesce(fields.columns,'[]'::jsonb)) ORDER BY d.qualified_name) FILTER(WHERE d.asset_id IS NOT NULL),'[]'::jsonb) AS assets
    FROM registry.connections c LEFT JOIN graph.assets d ON d.tenant_id=c.tenant_id AND d.source_id=c.connection_id AND d.asset_type='dataset' AND d.active
    LEFT JOIN LATERAL(SELECT jsonb_agg(jsonb_build_object('name',substr(f.qualified_name,length(d.qualified_name)+2),'data_type',p.data_type,'label',p.display_name,'sensitivity_tags',p.sensitivity_tags) ORDER BY f.qualified_name) AS columns FROM graph.relationships r JOIN graph.assets f ON f.tenant_id=r.tenant_id AND f.asset_id=r.to_asset_id LEFT JOIN LATERAL(SELECT data_type,sensitivity_tags,display_name FROM profiler.field_profiles WHERE tenant_id=f.tenant_id AND asset_id=f.asset_id ORDER BY profile_version DESC LIMIT 1)p ON true WHERE r.tenant_id=c.tenant_id AND r.from_asset_id=d.asset_id AND r.relationship_type='CONTAINS') fields ON true
    WHERE c.tenant_id=$1 AND c.connection_id=ANY($2::uuid[]) GROUP BY c.connection_id`;
export const PLANNER_PROFILED_BEFORE_K39 = `SELECT d.source_id,d.qualified_name AS table_name,v.statistics->>'row_count' AS row_count,p.field_name AS column_name,p.distinct_count::text,p.null_rate::text,p.average_length
    FROM graph.assets d LEFT JOIN LATERAL(SELECT statistics FROM graph.asset_versions WHERE tenant_id=d.tenant_id AND asset_id=d.asset_id ORDER BY version DESC LIMIT 1)v ON true
    LEFT JOIN graph.relationships r ON r.tenant_id=d.tenant_id AND r.from_asset_id=d.asset_id AND r.relationship_type='CONTAINS' LEFT JOIN graph.assets f ON f.tenant_id=r.tenant_id AND f.asset_id=r.to_asset_id
    LEFT JOIN LATERAL(SELECT field_name,CASE WHEN distinct_from_sample THEN NULL ELSE distinct_count END AS distinct_count,null_rate,average_length FROM profiler.field_profiles WHERE tenant_id=f.tenant_id AND asset_id=f.asset_id ORDER BY profile_version DESC LIMIT 1)p ON true
    WHERE d.tenant_id=$1 AND d.source_id=ANY($2::uuid[]) AND d.asset_type='dataset' AND d.active`;
export const ID_AGENT_FIELDS_BEFORE_K39 = `SELECT f.asset_id,f.qualified_name,d.qualified_name AS table_name,p.sensitivity_tags AS tags,p.sensitivity_evidence AS evidence FROM graph.assets f
       JOIN graph.relationships c ON c.tenant_id=f.tenant_id AND c.to_asset_id=f.asset_id AND c.relationship_type='CONTAINS'
       JOIN graph.assets d ON d.tenant_id=c.tenant_id AND d.asset_id=c.from_asset_id AND d.active
       LEFT JOIN LATERAL(SELECT sensitivity_tags,sensitivity_evidence FROM profiler.field_profiles WHERE tenant_id=f.tenant_id AND asset_id=f.asset_id ORDER BY profile_version DESC LIMIT 1)p ON true
       WHERE f.tenant_id=$1 AND f.source_id=$2 AND f.asset_type='field' AND f.active`;
export const UNCHANGED_FIELDS_BEFORE_K39 = `SELECT f.qualified_name,f.asset_id FROM graph.assets d
         JOIN graph.relationships r ON r.tenant_id=d.tenant_id AND r.from_asset_id=d.asset_id AND r.relationship_type='CONTAINS'
         JOIN graph.assets f ON f.tenant_id=r.tenant_id AND f.asset_id=r.to_asset_id AND f.active
         WHERE d.tenant_id=$1 AND d.source_id=$2 AND d.active AND d.qualified_name=ANY($3::text[])`;

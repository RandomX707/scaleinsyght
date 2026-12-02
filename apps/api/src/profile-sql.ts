/**
 * The Profile page's job row: the connection's latest profile job with its dataset and field counts.
 *
 * Slow-load fix (2 Dec 2026, 4284): the counts were taken by joining every dataset asset to every field asset of the
 * connection and grouping each job (count DISTINCT over datasets × fields × jobs): 62.6 s for test_emr (273 tables,
 * 6,899 fields, 22 jobs) and 6.4 s for terst_emr_snowflake. The latest job is now taken first and each count is one
 * index scan on (tenant_id, source_id). Same row, same values: tests/integration/profile-page-queries.test.ts.
 */
export const PROFILE_JOB_SQL = `SELECT j.job_id,j.job_type,j.state,j.phase,j.planned_count,j.failure_code,j.limited_count,j.failed_count,j.id_steps_planned,j.id_steps_done,j.id_fields_skipped,coalesce(jsonb_array_length(j.time_skips),0) AS time_skipped_count,
    jsonb_array_length(jsonb_path_query_array(coalesce(j.time_skips,'[]'::jsonb),'$[*] ? (@.kind == "table")')) AS time_skipped_tables,j.listed_count,j.profiled_count,j.inaccessible_count,j.created_at,j.updated_at,
    (SELECT count(*)::int FROM graph.assets a WHERE a.tenant_id=j.tenant_id AND a.source_id=j.connection_id AND a.asset_type='dataset') AS dataset_count,
    (SELECT count(*)::int FROM graph.assets f WHERE f.tenant_id=j.tenant_id AND f.source_id=j.connection_id AND f.asset_type='field') AS field_count
  FROM (SELECT * FROM profiler.jobs WHERE tenant_id=$1 AND connection_id=$2 ORDER BY created_at DESC LIMIT 1) j`;

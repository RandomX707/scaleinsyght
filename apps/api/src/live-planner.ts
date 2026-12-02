import type { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { OpenAIModelGateway } from '@scaleinsyght/model-gateway';
import { describeCrossSourceJoin, selectCrossCandidates, type CrossSourceCandidate } from './cross-source-planner.js';
import type { CrossSourceJoin, QueryIntent } from '@scaleinsyght/contracts';
import { selectSources,type CandidateSource } from './source-selection.js';
import { CATALOG_TABLE_LIMIT, PROVIDER_ENUM_LIMIT, SCHEMA_ENUM_BUDGET, countEnumValues, namedTables, narrowToEnumBudget, questionTables, selectCatalogTables } from './catalog-selection.js';
import { isColumnDeclarationError,decodePlannerOutput,describeLineage,describePlan,normalizeCatalogMentions,plannerSchema,verificationSchema,type DisplayLabel,type LineageRequest,type PlannerFacts } from './structured-planner.js';

export type PlanningSource = {source_id:string;agent_id:string;group_id:string;group_version:number;display_name:string;connector_type:string};

/** The question's sources are too wide for one planner request, even narrowed to five tables each (K22). */
export class PlannerSchemaTooLargeError extends Error { readonly code='planner_schema_too_large'; constructor(){super('planner_schema_too_large');} }

/** The SAME_AS candidates offered to the planner, for the selected sources ($1 tenant, $2 source ids in order). */
/** The planner's catalogue of the selected sources: tables and their columns. K39 (2 Dec 2026): planned from statistics that have not seen the tenant, the plain joins became a cross product of the tenant's assets (a single statement ran for minutes). Each step is now a per-row index lookup (LATERAL ... OFFSET 0, as in K4 and K31), so no estimate can reorder it; CONTAINS joins also name family='structural' so the structural indexes apply. */
export const PLANNER_CATALOG_SQL = `SELECT c.connection_id AS source_id,coalesce(jsonb_agg(jsonb_build_object('qualified_name',d.qualified_name,'columns',coalesce(fields.columns,'[]'::jsonb)) ORDER BY d.qualified_name) FILTER(WHERE d.asset_id IS NOT NULL),'[]'::jsonb) AS assets
    FROM registry.connections c LEFT JOIN graph.assets d ON d.tenant_id=c.tenant_id AND d.source_id=c.connection_id AND d.asset_type='dataset' AND d.active
    LEFT JOIN LATERAL(SELECT jsonb_agg(jsonb_build_object('name',substr(f.qualified_name,length(d.qualified_name)+2),'data_type',p.data_type,'label',p.display_name,'sensitivity_tags',p.sensitivity_tags) ORDER BY f.qualified_name) AS columns FROM graph.relationships r CROSS JOIN LATERAL(SELECT f.tenant_id,f.asset_id,f.qualified_name FROM graph.assets f WHERE f.tenant_id=r.tenant_id AND f.asset_id=r.to_asset_id OFFSET 0) f LEFT JOIN LATERAL(SELECT data_type,sensitivity_tags,display_name FROM profiler.field_profiles WHERE tenant_id=f.tenant_id AND asset_id=f.asset_id ORDER BY profile_version DESC LIMIT 1)p ON true WHERE r.tenant_id=c.tenant_id AND r.family='structural' AND r.from_asset_id=d.asset_id AND r.relationship_type='CONTAINS') fields ON true
    WHERE c.tenant_id=$1 AND c.connection_id=ANY($2::uuid[]) GROUP BY c.connection_id`;

/** Profile facts of the selected sources for code-side plan checks. K39 (2 Dec 2026): planned from statistics that have not seen the tenant, the plain joins became a cross product of the tenant's assets (a single statement ran for minutes). Each step is now a per-row index lookup (LATERAL ... OFFSET 0, as in K4 and K31), so no estimate can reorder it; CONTAINS joins also name family='structural' so the structural indexes apply. */
export const PLANNER_PROFILED_SQL = `SELECT d.source_id,d.qualified_name AS table_name,v.statistics->>'row_count' AS row_count,p.field_name AS column_name,p.distinct_count::text,p.null_rate::text,p.average_length
    FROM graph.assets d LEFT JOIN LATERAL(SELECT statistics FROM graph.asset_versions WHERE tenant_id=d.tenant_id AND asset_id=d.asset_id ORDER BY version DESC LIMIT 1)v ON true
    LEFT JOIN LATERAL(SELECT r.to_asset_id FROM graph.relationships r WHERE r.tenant_id=d.tenant_id AND r.family='structural' AND r.from_asset_id=d.asset_id AND r.relationship_type='CONTAINS' OFFSET 0) r ON true
    LEFT JOIN LATERAL(SELECT f.tenant_id,f.asset_id FROM graph.assets f WHERE f.tenant_id=d.tenant_id AND f.asset_id=r.to_asset_id OFFSET 0) f ON true
    LEFT JOIN LATERAL(SELECT field_name,CASE WHEN distinct_from_sample THEN NULL ELSE distinct_count END AS distinct_count,null_rate,average_length FROM profiler.field_profiles WHERE tenant_id=f.tenant_id AND asset_id=f.asset_id ORDER BY profile_version DESC LIMIT 1)p ON true
    WHERE d.tenant_id=$1 AND d.source_id=ANY($2::uuid[]) AND d.asset_type='dataset' AND d.active`;

export const SAME_AS_CANDIDATES_SQL = `-- K31 test stall (1 Dec 2026): planned from row estimates for a tenant the table statistics had not seen yet (its rows
       -- bulk-written after the last ANALYZE), PostgreSQL estimated one asset and cross-joined the tenant's assets with each
       -- other (89-113 s for 5,898 fields). The tenant's live SAME_AS assertions come first (a small, materialized set), and
       -- each side's asset is then fetched by primary key, one row at a time (OFFSET 0, as in K4), so no estimate can turn it
       -- into a cross join. Same filters and order as before (tests/contracts/c3_same_as_candidates_plan_stable.test.ts).
       WITH pairs AS MATERIALIZED (
         SELECT a.assertion_id,a.review_status,a.verification,a.confidence_score,a.evidence_ids,a.tenant_id,r.from_asset_id,r.to_asset_id
         FROM graph.relationships r JOIN graph.assertions a ON a.tenant_id=r.tenant_id AND a.relationship_id=r.relationship_id
         WHERE r.tenant_id=$1 AND a.tenant_id=$1 AND r.relationship_type='SAME_AS' AND a.valid_to IS NULL AND a.review_status IN ('accepted','unreviewed'))
       SELECT p.assertion_id, 'SAME_AS' AS relationship_type, p.review_status,p.verification,p.confidence_score::float8 AS confidence,
          -- Overlap of the two value sets (shared / union) from the fingerprint evidence; 1 means the same set (exact).
          (SELECT CASE WHEN (e.safe_metadata->>'shared') IS NULL THEN NULL ELSE (e.safe_metadata->>'shared')::float8/NULLIF((e.safe_metadata->>'here_count')::float8+(e.safe_metadata->>'there_count')::float8-(e.safe_metadata->>'shared')::float8,0) END
             FROM graph.evidence e WHERE e.tenant_id=p.tenant_id AND e.evidence_id=p.evidence_ids[1]) AS overlap,
          true AS current,
          jsonb_build_object('source_index',array_position($2::uuid[],l.source_id)-1,'source_id',l.source_id,'field_id',l.asset_id,'column',l.qualified_name) AS "left",
          jsonb_build_object('source_index',array_position($2::uuid[],rr.source_id)-1,'source_id',rr.source_id,'field_id',rr.asset_id,'column',rr.qualified_name) AS "right",
          'text' AS key_type
       FROM pairs p
       CROSS JOIN LATERAL (SELECT f.asset_id,f.source_id,f.qualified_name FROM graph.assets f WHERE f.tenant_id=$1 AND f.asset_id=p.from_asset_id
         AND f.active AND f.asset_type='field' AND f.source_id=ANY($2::uuid[])
         -- Identifier fields only (the ID agent's active fields on both sides).
         AND EXISTS(SELECT 1 FROM graph.id_fields i WHERE i.tenant_id=$1 AND i.asset_id=f.asset_id AND i.active) OFFSET 0) l
       CROSS JOIN LATERAL (SELECT f.asset_id,f.source_id,f.qualified_name FROM graph.assets f WHERE f.tenant_id=$1 AND f.asset_id=p.to_asset_id
         AND f.active AND f.asset_type='field' AND f.source_id=ANY($2::uuid[])
         AND EXISTS(SELECT 1 FROM graph.id_fields i WHERE i.tenant_id=$1 AND i.asset_id=f.asset_id AND i.active) OFFSET 0) rr
       WHERE l.source_id<>rr.source_id
       -- Ties are broken by the two columns' names, which are stable; assertion ids are random per tenant, so ordering by
       -- them gave each run a different candidate order (and request), which could never replay.
       ORDER BY LEAST(l.qualified_name,rr.qualified_name), GREATEST(l.qualified_name,rr.qualified_name), p.assertion_id LIMIT 500`;

export async function planLiveQuestion(pool:Pool, tenantId:string, question:string, candidates:PlanningSource[], priorTurns:Array<{role:'user'|'assistant';content:string}>, principalId?:string) {
  let selected=candidates;
  let intents:QueryIntent[]|undefined;
  let displays:Array<DisplayLabel|null>=[];
  let plannerProvenance:{model:string;inputTokens:number;outputTokens:number}|undefined;
  const catalogue=await withTenant(pool,tenantId,client=>client.query<{source_id:string;assets:Array<{qualified_name:string;columns:Array<{name:string;label?:string;data_type:string;sensitivity_tags:string[]}>}>}>(PLANNER_CATALOG_SQL,[tenantId,candidates.map(row=>row.source_id)]));
  const catalogById=new Map(catalogue.rows.map(row=>[row.source_id,row.assets]));
  const relationships=await withTenant(pool,tenantId,client=>client.query<{source_index:number;from_name:string;to_name:string;evidence_method:string;confidence_score:number}>(`SELECT array_position($2::uuid[],sourceField.source_id)::integer-1 AS source_index,sourceField.qualified_name AS from_name,targetField.qualified_name AS to_name,a.evidence_method,a.confidence_score FROM graph.assets sourceField JOIN graph.relationships r ON r.tenant_id=sourceField.tenant_id AND r.from_asset_id=sourceField.asset_id AND r.relationship_type='REFERENCES' JOIN graph.assets targetField ON targetField.tenant_id=r.tenant_id AND targetField.asset_id=r.to_asset_id JOIN graph.assertions a ON a.tenant_id=r.tenant_id AND a.relationship_id=r.relationship_id WHERE r.tenant_id=$1 AND sourceField.source_id=ANY($2::uuid[]) AND targetField.source_id=sourceField.source_id AND (a.evidence_method='declared' OR (a.evidence_method='inferred' AND a.confidence_score>=0.98)) ORDER BY 1,2,3`,[tenantId,candidates.map(row=>row.source_id)]));
  // A large catalog is narrowed in code to the tables the question points at and their joins; small ones are unchanged.
  const tableOf=(field:string)=>field.slice(0,field.lastIndexOf('.'));
  // Narrowed catalogs are shrunk further until the typed response schema fits the provider's enum limit.
  const narrow=(limit:number,joinAllowance:number)=>new Map(candidates.map((row,index)=>[row.source_id,selectCatalogTables({question,context:priorTurns.map(turn=>turn.content).join('\n'),
    assets:catalogById.get(row.source_id)??[],joins:relationships.rows.filter(join=>join.source_index===index),limit,joinAllowance}).assets]));
  const joinsWithin=(chosen:Map<string,typeof catalogue.rows[number]['assets']>)=>relationships.rows.filter(join=>{const kept=new Set((chosen.get(candidates[join.source_index]?.source_id??'')??[]).map(asset=>asset.qualified_name));return kept.has(tableOf(join.from_name))&&kept.has(tableOf(join.to_name));});
  // dbt projects linked to a selected warehouse add their model names to lineage requests on that source (decision 46).
  const linked=await withTenant(pool,tenantId,client=>client.query<{source_ref:string;qualified_name:string}>(`SELECT c.source_ref,a.qualified_name FROM registry.connections c JOIN graph.assets a ON a.tenant_id=c.tenant_id AND a.source_id=c.connection_id AND a.active AND a.asset_type IN ('dataset','field')
    WHERE c.tenant_id=$1 AND c.connector_type='dbt' AND c.status='active' AND c.source_ref=ANY($2::text[]) ORDER BY 2`,[tenantId,candidates.map(row=>`warehouse:${row.source_id}`)]));
  const lineageExtras=candidates.map(row=>linked.rows.filter(item=>item.source_ref===`warehouse:${row.source_id}`).map(item=>item.qualified_name));
  const sameAs: CrossSourceCandidate[] | undefined = process.env.CROSS_SOURCE_JOIN_ENABLED!=='false' && candidates.length>1
    ? await withTenant(pool,tenantId,async(client)=>(await client.query<CrossSourceCandidate>(
      SAME_AS_CANDIDATES_SQL,
      [tenantId,candidates.filter(source=>['postgres','sql_server'].includes(source.connector_type)).map(source=>source.source_id).length===candidates.length
        ? candidates.map(source=>source.source_id) : []])).rows)
    : undefined;
  // K21, K23: the pairs offered are those touching the tables this question points at, oriented by the question's source
  // order, sorted by their columns and only then capped; pairs over the cap are counted and said, never dropped silently.
  let crossCap=8;
  const chooseCross=(chosen:Map<string,typeof catalogue.rows[number]['assets']>)=>sameAs?selectCrossCandidates({candidates:sameAs,
    questionTables:candidates.map(row=>{const assets=chosen.get(row.source_id)??[];const located=questionTables({question,context:priorTurns.map(turn=>turn.content).join('\n'),assets});return located.size?located:new Set(assets.map(asset=>asset.qualified_name));}),
    catalogTables:candidates.map(row=>new Set((chosen.get(row.source_id)??[]).map(asset=>asset.qualified_name))),
    namedTables:candidates.map(row=>namedTables({question,context:priorTurns.map(turn=>turn.content).join('\n'),assets:chosen.get(row.source_id)??[]})),cap:crossCap}):undefined;
  // K22: the whole response schema (catalog, joins, lineage names and cross-source candidates) must stay within the
  // provider's limit on enum values (1,000), whatever the catalog's table count. Two sources of 12 and
  // 7 tables with 86 columns reached 1,043-1,277 and the provider rejected the request (HTTP 400). Narrow step by step
  // to the tables the question points at; if it still does not fit, fail here, before any request is sent.
  const draftSchema=(chosen:Map<string,typeof catalogue.rows[number]['assets']>)=>plannerSchema(
    candidates.map((row,index)=>({index,name:row.display_name||row.connector_type,type:row.connector_type,assets:chosen.get(row.source_id)??[]})),
    joinsWithin(chosen),lineageExtras,chooseCross(chosen)?.offered);
  // A catalog of more than 30 tables keeps its earlier rule (catalog and joins within SCHEMA_ENUM_BUDGET); every
  // question's whole schema must also be within the provider's limit.
  const isNarrowed=candidates.some(row=>(catalogById.get(row.source_id)??[]).length>CATALOG_TABLE_LIMIT);
  const catalogOnly=(chosen:Map<string,typeof catalogue.rows[number]['assets']>)=>countEnumValues(plannerSchema(
    candidates.map((row,index)=>({index,name:row.display_name||row.connector_type,type:row.connector_type,assets:chosen.get(row.source_id)??[]})),joinsWithin(chosen),[]));
  const fullCount=(chosen:Map<string,typeof catalogue.rows[number]['assets']>)=>countEnumValues(draftSchema(chosen));
  let fitted=narrowToEnumBudget(narrow,chosen=>(isNarrowed&&catalogOnly(chosen)>SCHEMA_ENUM_BUDGET)||fullCount(chosen)>PROVIDER_ENUM_LIMIT,fullCount);
  // K31: still over at five tables per source (wide tables, or SAME_AS candidates repeating their columns), so count only
  // the tables each selected source's question names by table name, with up to two join neighbours; a selected source
  // whose tables the question does not name contributes none. Then offer fewer SAME_AS candidates before giving up.
  if(!fitted){
    const context=priorTurns.map(turn=>turn.content).join('\n');
    const namedOnly=new Map(candidates.map((row,index)=>{
      const assets=catalogById.get(row.source_id)??[];const named=namedTables({question,context,assets});
      const neighbours=new Set(relationships.rows.filter(join=>join.source_index===index).flatMap(join=>{const from=tableOf(join.from_name);const to=tableOf(join.to_name);
        return named.has(from)&&!named.has(to)?[to]:named.has(to)&&!named.has(from)?[from]:[];}));
      const kept=new Set([...named,...[...neighbours].sort().slice(0,2)]);
      return [row.source_id,assets.filter(asset=>kept.has(asset.qualified_name))];
    }));
    for(const cap of [8,4,2]){crossCap=cap;if(fullCount(namedOnly)<=PROVIDER_ENUM_LIMIT){fitted=namedOnly;break;}}
  }
  if(!fitted)throw new PlannerSchemaTooLargeError();
  const plannerCatalogById=fitted;
  const plannerJoins=joinsWithin(plannerCatalogById);
  const glossary=await withTenant(pool,tenantId,client=>client.query<{term:string;description:string}>(`SELECT array_position($2::uuid[],source_id)::text||'.'||table_name||'.'||column_name AS term,left(description,400) AS description
    FROM graph.dictionary_descriptions WHERE tenant_id=$1 AND source_id=ANY($2::uuid[]) ORDER BY term LIMIT 60`,[tenantId,candidates.map(row=>row.source_id)]));
  // Profile facts for code-side plan checks and the display-label rule (decision 45). They never enter the model input.
  const profiled=await withTenant(pool,tenantId,client=>client.query<{source_id:string;table_name:string;row_count:string|null;column_name:string|null;distinct_count:string|null;null_rate:string|null;average_length:number|null}>(PLANNER_PROFILED_SQL,[tenantId,candidates.map(row=>row.source_id)]));
  const facts:PlannerFacts=candidates.map(()=>({}));
  const number=(value:string|number|null)=>value===null?null:Number(value);
  for(const row of profiled.rows){const index=candidates.findIndex(candidate=>candidate.source_id===row.source_id);const table=(facts[index]![row.table_name]??={rowCount:number(row.row_count),columns:{}});if(row.column_name)table.columns[row.column_name]={distinctCount:number(row.distinct_count),nullRate:number(row.null_rate),averageLength:number(row.average_length)};}
  const metadata={classification:'METADATA_DESCRIPTIVE' as const,structural:{sources:candidates.map((row,index)=>({index,name:row.display_name||row.connector_type,type:row.connector_type,assets:plannerCatalogById.get(row.source_id)??[]})),relationships:plannerJoins},descriptive:Object.fromEntries(glossary.rows.map(row=>[row.term,row.description])),statistical:{},sensitivityTags:[]};
  const catalog=metadata.structural.sources;
  const crossChoice=chooseCross(plannerCatalogById);
  const crossCandidates=crossChoice?.offered;
  const schema=plannerSchema(catalog,plannerJoins,lineageExtras,crossCandidates);
  const normalize = (text:string) => normalizeCatalogMentions(text,catalog,catalog.flatMap(source=>[source.name,...(source.type==='sql_server'?['SQL Server']:[])]));
  const joinPrompt=crossCandidates?.length ? '\nFor a cross-source row join choose a SAME_AS assertion (each names the key columns it links in left_key and right_key), put both keys in read_columns but never in exposed_columns, list every grouped or summed column in read_columns too, and leave intents empty. Copy into join_requirements every declaration condition that only says which rows match across sources, including one that counts rows with no match; the join kind and metric apply them (inner: only rows with a match; left with unmatched_left: rows with none). Value conditions stay ordinary conditions. Retain an independent left count only when explicitly requested. Use historical for an as-of snapshot and current for current data. Otherwise set cross_source_join to null.'+(crossChoice?.omitted?` ${crossChoice.omitted} more SAME_AS ${crossChoice.omitted===1?'assertion touches':'assertions touch'} these tables and ${crossChoice.omitted===1?'is':'are'} not listed; if the join this question needs is not listed, say so as a condition.`:'') : '';
  const prompt=`Plan the exact question using the catalog and the typed response schema. First fill the declaration: what the question counts or measures (subject), the dimension it is broken down by (grouping: a short label and the catalog column it uses, or null for a single value), each condition, whether it asks for values from two or more sources (comparison), and whether the catalog has a table for the subject (answerable). If it is not answerable, return an empty intents array; a loosely related object is insufficient. Then plan each source step and fill its declared fields to match: subject_table, measure, measure_column, grouping_column (null unless the answer is broken down) and filter_columns. Use the source and subject from earlier turns only when resolving a follow-up. A qualifier in the question that is not a column name is usually a category value: filter the text column most likely to hold it, in the subject table or in a table reachable through a catalog join. Never refuse only because category values are not shown to you. Count records for quantities, order totals, volume or "how many". Sum a numeric column only for a requested amount. Use the exact display header to resolve workbook columns. For a date range use gte and upperExclusive with the next calendar boundary. Ranked groups use value sort and a limit. For join operations select a catalog join and its left table. Use null for unused fields. When the question asks where a table or column comes from, its lineage, or what depends on it or would break if it changed, set lineage to that source, table or column, and direction (upstream for where it comes from, downstream for what depends on it), declare it answerable, and leave intents empty; otherwise lineage is null.${joinPrompt}
Question: ${normalize(question)}
Prior turns: ${priorTurns.map(turn=>`${turn.role}: ${normalize(turn.content)}`).join('\n').slice(-900)}`;
  const attempts:Array<{model:string;inputTokens:number;outputTokens:number;purpose?:'plan'|'verify';error?:string}>=[];
  const gateway=new OpenAIModelGateway(pool);
  const call=(purpose:'plan'|'verify',text:string,responseSchema:Record<string,unknown>,maxOutputTokens:number)=>gateway.complete({
    tenantId,...(principalId?{principalId}:{}),alias:'planning',purpose,question:text,metadata,responseSchema,maxOutputTokens,
  });
  let repair='';let verificationRejected=false;let lineage:LineageRequest|undefined;let crossSourceJoin:CrossSourceJoin|undefined;let columnsReasked=false;
  for(let attempt=0;attempt<3;attempt++){
    const completion=await call('plan',prompt+repair,schema,1800);
    const provenance={model:completion.model,inputTokens:completion.inputTokens,outputTokens:completion.outputTokens};
    attempts.push({...provenance,purpose:'plan'});
    let decoded;
    try {
      decoded=decodePlannerOutput(completion.text,catalog,plannerJoins,facts,lineageExtras,crossCandidates);
    } catch(error) {
      const reason=error instanceof SyntaxError?'invalid_json':error instanceof Error?error.message:'invalid_intent';
      attempts.at(-1)!.error=reason;
      if(reason==='cross_source_historical_snapshot_unsupported'||reason==='cross_source_filter_unsupported'||reason==='cross_source_filter_column_not_allowed')return {kind:'rejected' as const,reason,attempts};
      if(reason.startsWith('grouping_by_a_sensitive_column_is_not_allowed:')) return {kind:'rejected' as const,reason:'analytic_sensitive_column',attempts};
      // Declared columns that are missing, unknown or do not cover the plan: re-asked once with the error, then the
      // question ends as one that cannot be answered yet (decision 65). Nothing runs on an incomplete declaration.
      if(isColumnDeclarationError(reason)){if(columnsReasked)return {kind:'rejected' as const,reason:'analytic_query_unsupported',attempts};columnsReasked=true;}
      repair='\nPrevious response failed validation: '+reason;
      continue;
    }
    if(!decoded.steps.length&&!decoded.lineage&&!decoded.crossSourceJoin){verificationRejected=false;break;}
    // A second, small call checks that the accepted plan answers the question (decision 44).
    const plan=decoded.crossSourceJoin?describeCrossSourceJoin(decoded.crossSourceJoin):decoded.lineage?describeLineage(decoded.lineage,catalog):describePlan(decoded.steps,catalog);
    const verdict=await call('verify',`Question: ${normalize(question)}
Prior turns: ${priorTurns.map(turn=>`${turn.role}: ${normalize(turn.content)}`).join('\n').slice(-900)}
Plan: ${plan}
Does this plan answer this question? A plan over a loosely related object, a single total where a breakdown is asked for, or a missing condition does not. Counting the rows of a table counts its distinct records.`,verificationSchema,800);
    attempts.push({model:verdict.model,inputTokens:verdict.inputTokens,outputTokens:verdict.outputTokens,purpose:'verify'});
    let answers=false;let reason='no reason given';
    try{const parsed=JSON.parse(verdict.text) as {answers_question?:unknown;reason?:unknown};answers=parsed.answers_question===true;if(typeof parsed.reason==='string')reason=parsed.reason.slice(0,300);}catch{reason='invalid verification response';}
    if(answers&&decoded.crossSourceJoin){crossSourceJoin=decoded.crossSourceJoin;plannerProvenance=provenance;break;}
    if(answers&&decoded.lineage){lineage=decoded.lineage;plannerProvenance=provenance;break;}
    if(answers){
      selected=decoded.steps.map(item=>candidates[item.index]!);
      intents=decoded.steps.map(item=>item.intent);
      displays=decoded.steps.map(item=>item.display??null);
      plannerProvenance=provenance;
      break;
    }
    verificationRejected=true;
    attempts.at(-1)!.error='verification_failed: '+reason.slice(0,200);
    repair=`\nThe previous plan was checked and does not answer the question: ${reason} Previous plan: ${plan}`;
  }
  if(crossSourceJoin){
    const left=candidates.find(source=>source.source_id===crossSourceJoin!.left.source_id)!;
    const right=candidates.find(source=>source.source_id===crossSourceJoin!.right.source_id)!;
    return {kind:'cross_source' as const,join:crossSourceJoin,sources:[left,right] as const,
      provenance:{...plannerProvenance!,typedPlan:{attempts,cross_source_join:crossSourceJoin,cross_source_candidates:{offered:crossChoice?.offered.length??0,omitted:crossChoice?.omitted??0}}}};
  }
  if(lineage){
    const source=candidates[lineage.index]!;
    return {kind:'lineage' as const,source,asset:lineage.asset,direction:lineage.direction,provenance:{...plannerProvenance!,typedPlan:{attempts,lineage:{source_index:lineage.index,source_name:source.display_name,asset:lineage.asset,direction:lineage.direction}}}};
  }
  if(!intents)return {kind:'rejected' as const,reason:verificationRejected||!attempts.at(-1)?.error?'analytic_query_unsupported':'analytic_query_intent_invalid',attempts};
  const candidateSources:CandidateSource[]=candidates.map(row=>({sourceId:row.source_id,name:row.display_name||row.connector_type,connectorType:row.connector_type,tables:new Map((catalogById.get(row.source_id)??[]).map(asset=>[(asset.qualified_name.split('.').at(-1)??asset.qualified_name).toLowerCase(),new Set(asset.columns.map(column=>column.name.toLowerCase()))]))}));
  const choice=selectSources({question,context:priorTurns.map(turn=>turn.content).join('\n'),candidates:candidateSources,selected:selected.map(row=>candidateSources.find(source=>source.sourceId===row.source_id)!),intents:intents as unknown as Array<Record<string,unknown>>});
  if(choice.kind==='ask')return {kind:'choice' as const,options:choice.options,attempts};
  return {kind:'planned' as const,selected,intents,provenance:{...plannerProvenance!,typedPlan:{attempts,intents:intents.map((intent,index)=>({source_index:candidates.indexOf(selected[index]!),source_name:selected[index]!.display_name,intent,...(displays[index]?{display_label:displays[index]}:{})})),source_selection:{used:choice.used,unused:choice.unused}}}};
}

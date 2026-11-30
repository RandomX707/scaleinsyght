import { CrossSourceJoinSchema, type CrossSourceJoin } from '@scaleinsyght/contracts';
import type { PlannerCatalog, PlanDeclaration } from './structured-planner.js';

type Endpoint = CrossSourceJoin['left'] & { source_index: number };
export type CrossSourceCandidate = {
  left: Endpoint;
  right: Endpoint;
  assertion_id: string;
  relationship_type: 'SAME_AS';
  review_status: 'accepted' | 'unreviewed' | 'rejected' | 'disputed' | 'stale';
  verification: 'unverified' | 'run_verified' | 'reconciled';
  confidence: number | null;
  key_type: CrossSourceJoin['key_type'];
  current: boolean;
};

type Schema = Record<string, unknown>;
const sameTable = (path: string, key: string) => path.slice(0,path.lastIndexOf('.'))===key.slice(0,key.lastIndexOf('.'));
const findColumn = (catalog: PlannerCatalog, endpoint: Endpoint, path: string) =>
  catalog[endpoint.source_index]?.assets.flatMap(asset => asset.columns.map(column => ({
    ...column,path:`${asset.qualified_name}.${column.name}`,
  }))).find(column => column.path===path && sameTable(path,endpoint.column));

function eligible(catalog: PlannerCatalog, candidates: readonly CrossSourceCandidate[]) {
  return candidates.filter(candidate =>
    candidate.current && candidate.relationship_type==='SAME_AS' && ['accepted','unreviewed'].includes(candidate.review_status)
    && candidate.left.source_index!==candidate.right.source_index && candidate.left.source_id!==candidate.right.source_id
    && findColumn(catalog,candidate.left,candidate.left.column) && findColumn(catalog,candidate.right,candidate.right.column));
}

export function crossSourceResponseSchema(catalog: PlannerCatalog, candidates: readonly CrossSourceCandidate[]): Schema {
  const choices = eligible(catalog,candidates);
  if (!choices.length) return {type:'null'};
  const literal=(values:string[])=>({type:'string',enum:values});
  const fields = (endpoint:Endpoint) => (catalog[endpoint.source_index]?.assets ?? []).flatMap(asset=>
    asset.columns.flatMap(column=>{
      const path=asset.qualified_name+'.'+column.name;
      return path!==endpoint.column && sameTable(path,endpoint.column) && !column.sensitivity_tags?.length ? [path] : [];
    }));
  const nullable=(values:string[])=>values.length ? {anyOf:[literal(values),{type:'null'}]} : {type:'null'};
  return {anyOf:[{type:'null'},...choices.map(candidate=>{
    const properties={
      assertion_id:literal([candidate.assertion_id]),
      kind:literal(['inner','left']),
      metric:literal(['right_totals','matched_left_keys','unmatched_left']),
      snapshot:literal(['current','historical']),retain_left_count:{type:'boolean'},
      left_group:nullable(fields(candidate.left)),right_group:nullable(fields(candidate.right)),right_amount:nullable(fields(candidate.right)),
    };
    return {type:'object',additionalProperties:false,properties,required:Object.keys(properties)};
  })]};
}

const limits: CrossSourceJoin['limits'] = {
  input_rows:250000,input_bytes:48*1024*1024,groups:250000,intermediate_rows:500000,cells:1000,memory_mib:768,attempt_ms:25000,
};

export function decodeCrossSourceJoin(raw: unknown, declaration: PlanDeclaration, catalog: PlannerCatalog, candidates: readonly CrossSourceCandidate[]): CrossSourceJoin {
  if (typeof raw!=='object'||raw===null||Array.isArray(raw)) throw new Error('cross_source_invalid_plan');
  const request=raw as Record<string,unknown>;
  const fields=['assertion_id','kind','metric','snapshot','left_group','right_group','right_amount'];
  if (Object.keys(request).some(field=>!fields.includes(field)&&field!=='retain_left_count') ||
      fields.some(field=>!Object.hasOwn(request,field)) ||
      (request.retain_left_count!==undefined && typeof request.retain_left_count!=='boolean')) throw new Error('cross_source_invalid_plan');
  if (request.snapshot==='historical') throw new Error('cross_source_historical_snapshot_unsupported');
  if (declaration.conditions.length) throw new Error('cross_source_filters_unsupported');
  if (request.snapshot!=='current') throw new Error('cross_source_invalid_plan');
  const matching=eligible(catalog,candidates).filter(item=>item.assertion_id===request.assertion_id);
  if (matching.length!==1) throw new Error('cross_source_join_unasserted');
  const candidate=matching[0]!;
  const link = ({source_id,field_id,column}:Endpoint) => ({source_id,field_id,column});
  const exposed=new Set(declaration.exposed_columns);
  const read=new Set(declaration.read_columns);
  for (const endpoint of [candidate.left,candidate.right]) {
    if (!read.has(endpoint.column) || exposed.has(endpoint.column)) throw new Error('cross_source_join_key_read_only');
  }
  const projected = new Set<string>();
  for (const [field, endpoint, show] of [
    ['left_group',candidate.left,true],['right_group',candidate.right,true],['right_amount',candidate.right,false],
  ] as const) {
    const path=request[field];
    if (path===null) continue;
    if (typeof path!=='string'||!read.has(path)||(show&&!exposed.has(path))) throw new Error('cross_source_projection_undeclared');
    const column=findColumn(catalog,endpoint,path);
    if (!column || column.sensitivity_tags?.length) throw new Error('cross_source_projection_not_allowed');
    if (show) projected.add(path);
  }
  if ([...exposed].some(path=>!projected.has(path))) throw new Error('cross_source_projection_undeclared');
  return CrossSourceJoinSchema.parse({
    version:1,kind:request.kind,metric:request.metric,left:link(candidate.left),right:link(candidate.right),
    key_type:candidate.key_type,assertion_id:candidate.assertion_id,confidence:candidate.confidence,
    probable:candidate.verification==='unverified',left_group:request.left_group,right_group:request.right_group,
    right_amount:request.right_amount,retain_left_count:request.retain_left_count===true,limits,
  });
}

export function describeCrossSourceJoin(join:CrossSourceJoin):string {
  return `${join.metric}${join.retain_left_count?' and an independent left count':''}, ${join.kind} join on ${join.left.column} and ${join.right.column} using ${join.probable?'a probable':'a verified'} SAME_AS assertion ${join.assertion_id}${join.probable&&join.confidence!==null?` (confidence ${join.confidence})`:''}`;
}

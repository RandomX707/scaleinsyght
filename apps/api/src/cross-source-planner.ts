import { CrossSourceFilterSchema, CrossSourceJoinSchema, type CrossSourceJoin } from '@scaleinsyght/contracts';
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
  /** Shared values over the union of both sets, from the fingerprint evidence: 1 is the same set (exact). */
  overlap?: number | null;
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
      // K24: the two key columns this assertion links (table.column), so the plan can name the join keys it cites.
      left_key:literal([candidate.left.column]),right_key:literal([candidate.right.column]),
      kind:literal(['inner','left']),
      // K19: the declaration's conditions that only say which rows match across sources ("only encounters with a
      // charge", "including encounters with none"). The join type applies them; they are never read as value filters.
      join_requirements:{type:'array',items:{type:'string'},description:'Copy here every declaration condition that only says which rows match across the two sources or how the join counts them: only rows with a match (inner), rows with no match (left with unmatched_left), or counting all left rows independently of the join (retain_left_count). Never a condition on a column value.'},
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

const comparisons = new Map([
  ['=','eq'],['is','eq'],['equals','eq'],['!=','neq'],['<>','neq'],['is not','neq'],
  ['>','gt'],['>=','gte'],['<','lt'],['<=','lte'],
]);

function bindsAsFilter(condition:string,read:Set<string>,catalog:PlannerCatalog,candidate:CrossSourceCandidate):boolean {
  const match=/^([\w.]+)\s*(is not null|is null|is not\s+|equals\s+|is\s+|>=|<=|!=|<>|=|>|<)/i.exec(condition);
  if (!match) return false;
  return (['left','right'] as const).some(side=>[...read].some(path=>(path===match[1]||path.split('.').at(-1)===match[1])
    && path!==candidate[side].column && Boolean(findColumn(catalog,candidate[side],path))));
}

function filtersFor(declaration:PlanDeclaration, catalog:PlannerCatalog, candidate:CrossSourceCandidate, request:Record<string,unknown>) {
  const read = new Set(declaration.read_columns);
  const filters: NonNullable<CrossSourceJoin['filters']> = [];
  const clean=(text:string)=>text.trim().replace(/\.$/,'');
  const requirements=new Set((request.join_requirements as string[]).map(clean));
  for (const raw of declaration.conditions) {
    const condition=clean(raw);
    if (requirements.has(condition)) {
      // A join requirement must not hide a value condition: one that binds as a filter on a non-key column is refused.
      if (bindsAsFilter(condition,read,catalog,candidate)) throw new Error('cross_source_join_requirement_is_a_filter');
      continue;
    }

    // Conditions are model-authored prose. Accept a single bound field and scalar comparison, never SQL or a compound expression.
    const match=/^([\w.]+)\s*(is not null|is null|is not\s+|equals\s+|is\s+|>=|<=|!=|<>|=|>|<)\s*(.*)$/i.exec(condition);
    if (!match) throw new Error('cross_source_filter_unsupported');
    const [,column,rawOperator,rawValue]=match;
    const operatorText=rawOperator!.trim().toLowerCase();
    const parts=(['left','right'] as const).flatMap(side=>[...read]
      .filter(path=>path===column || path.split('.').at(-1)===column)
      .flatMap(path=>{
        const field=findColumn(catalog,candidate[side],path);
        return field ? [{side,path,field}] : [];
      }));
    const resolved=parts[0];
    if (parts.length!==1 || !resolved || resolved.field.sensitivity_tags?.length || resolved.path===candidate[resolved.side].column) {
      throw new Error('cross_source_filter_column_not_allowed');
    }
    const text=rawValue!.trim();
    let value:unknown;
    if (text.startsWith('"')) {
      try { value=JSON.parse(text); } catch { throw new Error('cross_source_filter_unsupported'); }
      if (typeof value!=='string') throw new Error('cross_source_filter_unsupported');
    } else if (/^-?\d+(?:\.\d+)?$/.test(text)) value=Number(text);
    else if (/^(?:true|false)$/i.test(text)) value=text.toLowerCase()==='true';
    else if (/^[\w-]+$/.test(text) && !/^null$/i.test(text)) value=text;
    else if (text) throw new Error('cross_source_filter_unsupported');
    const operator=operatorText==='is null'?'is_null':operatorText==='is not null'?'is_not_null':comparisons.get(operatorText);
    const parsed=CrossSourceFilterSchema.safeParse({column:resolved.path,operator,...(value===undefined?{}:{value})});
    if (!parsed.success || filters.length===8) throw new Error('cross_source_filter_unsupported');
    filters.push({...parsed.data,side:resolved.side});
  }
  return filters;
}

export function decodeCrossSourceJoin(raw: unknown, declaration: PlanDeclaration, catalog: PlannerCatalog, candidates: readonly CrossSourceCandidate[]): CrossSourceJoin {
  if (typeof raw!=='object'||raw===null||Array.isArray(raw)) throw new Error('cross_source_invalid_plan');
  const request=raw as Record<string,unknown>;
  const fields=['assertion_id','left_key','right_key','kind','join_requirements','metric','snapshot','left_group','right_group','right_amount'];
  if (Object.keys(request).some(field=>!fields.includes(field)&&field!=='retain_left_count') ||
      fields.some(field=>!Object.hasOwn(request,field)) ||
      (request.retain_left_count!==undefined && typeof request.retain_left_count!=='boolean')) throw new Error('cross_source_invalid_plan');
  if (request.snapshot==='historical') throw new Error('cross_source_historical_snapshot_unsupported');
  if (request.snapshot!=='current') throw new Error('cross_source_invalid_plan');
  const matching=eligible(catalog,candidates).filter(item=>item.assertion_id===request.assertion_id);
  if (matching.length!==1) throw new Error('cross_source_join_unasserted');
  const candidate=matching[0]!;
  if (request.left_key!==candidate.left.column || request.right_key!==candidate.right.column) throw new Error('cross_source_join_key_mismatch');
  const requirements=request.join_requirements;
  if (!Array.isArray(requirements) || requirements.some(item=>typeof item!=='string')) throw new Error('cross_source_invalid_plan');
  const link = ({source_id,field_id,column}:Endpoint) => ({source_id,field_id,column});
  const exposed=new Set(declaration.exposed_columns);
  // K27: the columns the typed join groups or sums by are read by definition; each is still checked below (it exists,
  // is unprotected and sits on its key's table) and a shown one must be exposed. A plan that declared only its keys as
  // read was refused for that alone.
  const read=new Set([...(declaration.read_columns??[]),...[request.left_group,request.right_group,request.right_amount].filter((path):path is string=>typeof path==='string')]);
  for (const endpoint of [candidate.left,candidate.right]) {
    if (!read.has(endpoint.column) || exposed.has(endpoint.column)) throw new Error('cross_source_join_key_read_only');
  }
  const conditions=new Set(declaration.conditions.map(text=>text.trim().replace(/\.$/,'')));
  if ((requirements as string[]).some(item=>!conditions.has(item.trim().replace(/\.$/,'')))) throw new Error('cross_source_join_requirement_undeclared');
  const filters=filtersFor(declaration,catalog,candidate,request);
  const projected = new Set<string>();
  for (const [field, endpoint, show] of [
    ['left_group',candidate.left,true],['right_group',candidate.right,true],['right_amount',candidate.right,false],
  ] as const) {
    const path=request[field];
    if (path===null) continue;
    if (typeof path!=='string'||(show&&(!read.has(path)||!exposed.has(path)))) throw new Error('cross_source_projection_undeclared');
    const column=findColumn(catalog,endpoint,path);
    if (!column || column.sensitivity_tags?.length) throw new Error('cross_source_projection_not_allowed');
    if (show) projected.add(path);
  }
  if ([...exposed].some(path=>!projected.has(path))) throw new Error('cross_source_projection_undeclared');
  return CrossSourceJoinSchema.parse({
    version:1,kind:request.kind,metric:request.metric,left:link(candidate.left),right:link(candidate.right),
    key_type:candidate.key_type,assertion_id:candidate.assertion_id,confidence:candidate.confidence,
    probable:candidate.verification==='unverified',left_group:request.left_group,right_group:request.right_group,
    right_amount:request.right_amount,retain_left_count:request.retain_left_count===true,...(filters.length?{filters}:{}),limits,
  });
}

export function describeCrossSourceJoin(join:CrossSourceJoin):string {
  // The verifier checks this description against the question, so it names the groups and the summed column too.
  const groups=[join.left_group,join.right_group].filter((item):item is string=>typeof item==='string');
  const filters=join.filters?.map(filter=>[filter.column,filter.operator,
    ...(filter.value===undefined?[]:[JSON.stringify(filter.value)])].join(' ')).join(', ');
  return `${join.metric}${join.retain_left_count?' and an independent left count':''}, ${join.kind} join on ${join.left.column} and ${join.right.column} using ${join.probable?'a probable':'a verified'} SAME_AS assertion ${join.assertion_id}${join.probable&&join.confidence!==null?` (confidence ${join.confidence})`:''}${groups.length?`; grouped by ${groups.join(' and ')}`:''}${join.right_amount?`; summing ${join.right_amount}`:''}${filters?'; source filters: '+filters:''}`;
}

/**
 * The SAME_AS candidates offered to the planner (K23): only pairs that touch a table the question points at, with both
 * tables in the question's catalog, each oriented by the question's source order, pairs joining two of the question's tables first,
 * then strongest (exact, containment, overlap; columns break ties), and only then capped. Pairs over the cap are counted, never dropped silently: the count goes into the planner's input and the plan.
 */
export function selectCrossCandidates(input: { candidates: CrossSourceCandidate[]; questionTables: Array<Set<string>>; catalogTables: Array<Set<string>>; namedTables?: Array<Set<string>>; cap?: number }): { offered: CrossSourceCandidate[]; omitted: number } {
  const tableOf = (column: string) => column.slice(0, column.lastIndexOf('.'));
  const inCatalog = (endpoint: CrossSourceCandidate['left']) => input.catalogTables[endpoint.source_index]?.has(tableOf(endpoint.column)) ?? false;
  const located = (endpoint: CrossSourceCandidate['left']) => input.questionTables[endpoint.source_index]?.has(tableOf(endpoint.column)) ?? false;
  // How many different tables the question names (by table name) this pair joins: encounters to orders is 2 when the
  // question names both; a twin (encounters to encounters) is at most 1.
  const named = (endpoint: CrossSourceCandidate['left']) => input.namedTables?.[endpoint.source_index]?.has(tableOf(endpoint.column)) ?? false;
  const bareTable = (endpoint: CrossSourceCandidate['left']) => tableOf(endpoint.column).slice(tableOf(endpoint.column).lastIndexOf('.') + 1);
  const namedEntities = (candidate: CrossSourceCandidate) => new Set([candidate.left, candidate.right].filter(named).map(bareTable)).size;
  const relevant = input.candidates
    .map((candidate) => (candidate.left.source_index <= candidate.right.source_index ? candidate : { ...candidate, left: candidate.right, right: candidate.left }))
    .filter((candidate) => inCatalog(candidate.left) && inCatalog(candidate.right) && (located(candidate.left) || located(candidate.right)))
    // Pairs joining two different tables the question names come first, so other pairs can never push the question's
    // key out of view; then the strongest: exact matches (the same value set), containment (the assertion's confidence), overlap;
    // column names only break ties.
    .sort((a, b) => namedEntities(b) - namedEntities(a)
      || Number((b.overlap ?? 0) >= 0.9999) - Number((a.overlap ?? 0) >= 0.9999) || (b.confidence ?? 0) - (a.confidence ?? 0)
      || (b.overlap ?? 0) - (a.overlap ?? 0) || a.left.column.localeCompare(b.left.column) || a.right.column.localeCompare(b.right.column));
  const cap = input.cap ?? 8;
  return { offered: relevant.slice(0, cap), omitted: Math.max(0, relevant.length - cap) };
}


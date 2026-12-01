import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AnalyticPlanSchema, PlanCombineSchema, hashPlan } from '@scaleinsyght/contracts';
import { decodePlannerOutput, plannerSchema, type PlannerCatalog } from '../../apps/api/src/structured-planner.js';
import { createCrossSourceAnalyticPlan } from '@scaleinsyght/analytic';
import { crossSourceResponseSchema, describeCrossSourceJoin, type CrossSourceCandidate } from '../../apps/api/src/cross-source-planner.js';

const catalog: PlannerCatalog = [
  {assets:[{qualified_name:'public.encounters',columns:[{name:'id',sensitivity_tags:['identifier']},{name:'department'}]}]},
  {assets:[{qualified_name:'dbo.charges',columns:[{name:'visit_id',sensitivity_tags:['identifier']},{name:'amount'}]}]},
];
const assertion: CrossSourceCandidate = {
  left:{source_index:0,source_id:randomUUID(),field_id:randomUUID(),column:'public.encounters.id'},
  right:{source_index:1,source_id:randomUUID(),field_id:randomUUID(),column:'dbo.charges.visit_id'},
  assertion_id:randomUUID(),relationship_type:'SAME_AS',current:true,review_status:'unreviewed',
  verification:'unverified',confidence:0.98,key_type:'integer',
};
const replay = {
  privacy_refusal:null,lineage:null,intents:[],
  declaration:{subject:'charges',grouping:{label:'department',column:'public.encounters.department'},conditions:[],
    comparison:false,answerable:true,every_group:false,exposed_columns:['public.encounters.department'],
    read_columns:['public.encounters.department','public.encounters.id','dbo.charges.visit_id','dbo.charges.amount']},
  cross_source_join:{assertion_id:assertion.assertion_id,left_key:'public.encounters.id',right_key:'dbo.charges.visit_id',
    kind:'inner',join_requirements:[],metric:'right_totals',snapshot:'current',
    left_group:'public.encounters.department',right_group:null,right_amount:'dbo.charges.amount'},
};
const decode = (message:unknown=replay,candidates:CrossSourceCandidate[]=[assertion]) =>
  decodePlannerOutput(JSON.stringify(message),catalog,[],[],[],candidates).crossSourceJoin!;

describe('contract 3 cross-source planner replay', () => {
  it('pins both SAME_AS endpoints and exposes a probable-key disclosure', async () => {
    const join=decode();
    expect(join).toMatchObject({left:{field_id:assertion.left.field_id},right:{field_id:assertion.right.field_id},
      assertion_id:assertion.assertion_id,probable:true,confidence:0.98});
    expect(describeCrossSourceJoin(join)).toContain('probable SAME_AS');
    const combine={level:'cross_group',collating_agent_id:null,inputs:[randomUUID(),randomUUID()],
      join_keys:[{left:join.left.column,right:join.right.column,assertion_id:join.assertion_id}],output_schema:{type:'object'},cross_source_join:join};
    expect(PlanCombineSchema.safeParse(combine).success).toBe(true);
    expect(PlanCombineSchema.safeParse({...combine,join_keys:[{...combine.join_keys[0],assertion_id:randomUUID()}]}).success).toBe(false);
    expect(await hashPlan(combine)).not.toBe(await hashPlan({...combine,cross_source_join:{...join,kind:'left'}}));
  });

  it('builds a canonical plan with two source-bound, fenced projections', async () => {
    const join=decode();
    const plan=await createCrossSourceAnalyticPlan({
      question:'Total linked charges by department',runId:randomUUID(),join,
      sources:[{sourceId:join.left.source_id,agentId:randomUUID(),groupId:'g1',groupVersion:2},
        {sourceId:join.right.source_id,agentId:randomUUID(),groupId:'g2',groupVersion:3}],
    });
    expect(plan.version).toBe(2);
    expect(plan.plan_hash).toBe(await hashPlan({...plan,plan_hash:''}));
    expect(plan.combine[0]).toMatchObject({level:'cross_group',inputs:plan.steps.map(step=>step.step_id),cross_source_join:join});
    const references=plan.combine[0]!.inputs;
    expect(AnalyticPlanSchema.safeParse({...plan,combine:[{...plan.combine[0],inputs:[...references].reverse()}]}).success).toBe(false);
  });

  it('routes explicitly declared predicates to the correct source and refuses undeclared or protected columns', () => {
    const declaration={...replay.declaration,conditions:['public.encounters.department equals "Cardiology"', 'dbo.charges.amount >= 10']};
    expect(decode({...replay,declaration}).filters).toEqual([
      {side:'left',column:'public.encounters.department',operator:'eq',value:'Cardiology'},
      {side:'right',column:'dbo.charges.amount',operator:'gte',value:10},
    ]);
    expect(()=>decode({...replay,declaration:{...declaration,conditions:['public.encounters.id > 7']}}))
      .toThrow('cross_source_filter_column_not_allowed');
    expect(()=>decode({...replay,declaration:{...declaration,conditions:['dbo.charges.amount >= 10 or true']}}))
      .toThrow('cross_source_filter_unsupported');
    expect(()=>decode({...replay,declaration:{...declaration,conditions:['At least one matching completed charge']}}))
      .toThrow('cross_source_filter_unsupported');
  });

  it('rejects stale, forged and ambiguous assertions', () => {
    expect(()=>decode(replay,[{...assertion,current:false}])).toThrow('cross_source_join_unasserted');
    expect(()=>decode(replay,[{...assertion,review_status:'disputed'}])).toThrow('cross_source_join_unasserted');
    expect(()=>decode(replay,[assertion,assertion])).toThrow('cross_source_join_unasserted');
    expect(()=>decode({...replay,cross_source_join:{...replay.cross_source_join,assertion_id:randomUUID()}})).toThrow('cross_source_join_unasserted');
  });

  it('keeps keys read-only and rejects historical cross-source snapshots', () => {
    expect(()=>decode({...replay,declaration:{...replay.declaration,read_columns:['public.encounters.department','dbo.charges.amount']}}))
      .toThrow('cross_source_join_key_read_only');
    expect(()=>decode({...replay,declaration:{...replay.declaration,exposed_columns:['public.encounters.id']}}))
      .toThrow('grouping_by_a_sensitive_column_is_not_allowed');
    expect(()=>decode({...replay,cross_source_join:{...replay.cross_source_join,snapshot:'historical'}}))
      .toThrow('cross_source_historical_snapshot_unsupported');
    expect(plannerSchema(catalog,[])).not.toHaveProperty('properties.cross_source_join');
    expect(plannerSchema(catalog,[],[],[assertion])).toHaveProperty('properties.cross_source_join');
  });

  it('names the join keys each SAME_AS assertion links (K24)', () => {
    const schema=JSON.stringify(crossSourceResponseSchema(catalog,[assertion]));
    expect(schema).toContain('"left_key":{"type":"string","enum":["public.encounters.id"]}');
    expect(schema).toContain('"right_key":{"type":"string","enum":["dbo.charges.visit_id"]}');
    expect(()=>decode({...replay,cross_source_join:{...replay.cross_source_join,right_key:'dbo.charges.amount'}})).toThrow('cross_source_join_key_mismatch');
  });

  it('applies a row-matching requirement through the join type, never as a filter (K19)', () => {
    const requirement='Only encounters that have a charge in every department group';
    const join=decode({...replay,declaration:{...replay.declaration,conditions:[requirement,'dbo.charges.amount >= 10']},
      cross_source_join:{...replay.cross_source_join,join_requirements:[requirement]}});
    expect(join.kind).toBe('inner');
    expect(join.filters).toEqual([{column:'dbo.charges.amount',operator:'gte',value:10,side:'right'}]);
    // Without being named as a join requirement, the same prose is still refused as an unreadable filter.
    expect(()=>decode({...replay,declaration:{...replay.declaration,conditions:[requirement]}})).toThrow('cross_source_filter_unsupported');
    // A value condition cannot be hidden as a join requirement, and a requirement must be one of the declared conditions.
    expect(()=>decode({...replay,declaration:{...replay.declaration,conditions:['dbo.charges.amount >= 10']},
      cross_source_join:{...replay.cross_source_join,join_requirements:['dbo.charges.amount >= 10']}})).toThrow('cross_source_join_requirement_is_a_filter');
    expect(()=>decode({...replay,cross_source_join:{...replay.cross_source_join,join_requirements:['Only matched encounters']}})).toThrow('cross_source_join_requirement_undeclared');
  });

  it('the join_requirements guidance names every kind of row-matching condition, inside SAME_AS candidates only (K27)', () => {
    const schema=crossSourceResponseSchema(catalog,[assertion]) as {anyOf:Array<{properties?:{join_requirements?:{description?:string}}}>};
    const description=schema.anyOf.find(item=>item.properties)!.properties!.join_requirements!.description!;
    for(const phrase of ['only rows with a match','rows with no match','counting all left rows independently'])expect(description).toContain(phrase);
    // A question offered no SAME_AS candidates has no cross-source schema at all, so its request is unchanged.
    expect(JSON.stringify(plannerSchema(catalog,[],[]))).not.toContain('join_requirements');
  });
});

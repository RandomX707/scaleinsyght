import { createHash, randomUUID } from 'node:crypto';
import { CrossSourceProjectionSchema, AnalyticPlanSchema, hashPlan, parseQueryIntent, type AnalyticPlan, type CrossSourceJoin, type QueryIntent } from '@scaleinsyght/contracts';
import { withTenant } from '@scaleinsyght/db';
import type { Pool } from 'pg';

export interface AnalyticSource { sourceId: string; agentId: string; groupId: string; groupVersion: number; }
export interface ValidatedPlan { tenantId: string; principalId: string; plan: AnalyticPlan; }

async function planDigest(plan: AnalyticPlan): Promise<string> {
  return hashPlan({ ...plan, plan_hash: '' });
}

export type LineageRequestInput={asset:string;direction:'upstream'|'downstream'};
/** A lineage step reads the metadata graph for one table or column of its source; it never queries the source. */
export function parseLineageRequest(value:unknown):LineageRequestInput{
  const request=value as {asset?:unknown;direction?:unknown}|null;
  if(!request||typeof request.asset!=='string'||!/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*){1,3}$/.test(request.asset)||!['upstream','downstream'].includes(String(request.direction))||Object.keys(request).length!==2)throw new Error('analytic_plan_invalid');
  return {asset:request.asset,direction:request.direction as LineageRequestInput['direction']};
}

export async function createAnalyticPlan(input: { question: string; runId: string; sources: AnalyticSource[]; queryIntents?:QueryIntent[]; lineageRequests?:LineageRequestInput[] }): Promise<AnalyticPlan> {
  if (!input.question.trim() || input.question.length > 2000 || input.sources.length === 0) throw new Error('analytic_plan_invalid');
  if(input.queryIntents&&input.queryIntents.length!==input.sources.length)throw new Error('analytic_plan_invalid');
  if(input.lineageRequests&&(input.queryIntents||input.lineageRequests.length!==input.sources.length))throw new Error('analytic_plan_invalid');
  const questionHash = createHash('sha256').update(input.question.trim()).digest('hex');
  const groups = new Map<string, string>();
  const steps = input.sources.map((source) => {
    const stepId = randomUUID();
    if (!groups.has(source.groupId)) groups.set(source.groupId, randomUUID());
    return {
      step_id: stepId, capability_id: 'analytic.read', capability_version: 1,
      agent_id: source.agentId, source_id: source.sourceId, via_collating_agent_id: groups.get(source.groupId)!,
      group_version: source.groupVersion, inputs: input.lineageRequests?{lineage_request:parseLineageRequest(input.lineageRequests[input.sources.indexOf(source)])}:input.queryIntents?{query_intent:input.queryIntents[input.sources.indexOf(source)]}:{question_hash: questionHash}, depends_on: [], effect_class: 'READ' as const,
      timeout_s: 120, retry: { max: 1, backoff: 'linear' as const }, idempotency_key: randomUUID(),
    };
  });
  const byGroup = new Map<string, string[]>();
  for (const [index, source] of input.sources.entries()) byGroup.set(source.groupId, [...(byGroup.get(source.groupId) ?? []), steps[index]!.step_id]);
  const base = {
    plan_id: randomUUID(), run_id: input.runId, version: 1, plan_hash: '0'.repeat(64), question: input.question.trim(),
    scope: { source_ids: [...new Set(input.sources.map((source) => source.sourceId))], as_of: new Date().toISOString() },
    steps,
    combine: [
      ...[...byGroup.entries()].map(([groupId, ids]) => ({ level: 'group' as const, collating_agent_id: groups.get(groupId)!, inputs: ids, join_keys: [], output_schema: { type: 'object' } })),
      ...(groups.size > 1 ? [{ level: 'cross_group' as const, collating_agent_id: null, inputs: [...groups.values()], join_keys: [], output_schema: { type: 'object' } }] : []),
    ],
    budgets: { max_parallel: Math.min(32, Math.max(1, input.sources.length)), max_runtime_s: 600, max_tokens: 0, max_source_queries: input.sources.length },
  };
  const parsed = AnalyticPlanSchema.parse(base);
  parsed.plan_hash = await planDigest(parsed);
  return AnalyticPlanSchema.parse(parsed);
}

/** Builds the versioned compute handoff. The ordinary single-source runner must not schedule these ephemeral reads. */
export async function createCrossSourceAnalyticPlan(input: {
  question: string; runId: string; sources: [AnalyticSource,AnalyticSource]; join: CrossSourceJoin;
}): Promise<AnalyticPlan> {
  const base = await createAnalyticPlan(input);
  const [left,right] = base.steps;
  const sameGroup = input.sources[0].groupId === input.sources[1].groupId;
  if (!left || !right || left.source_id !== input.join.left.source_id || right.source_id !== input.join.right.source_id) {
    throw new Error('cross_source_step_binding_mismatch');
  }
  const join = input.join;
  const parsed = AnalyticPlanSchema.parse({
    ...base, version:2,
    steps:[
      {...left,inputs:{cross_source_projection:{side:'left',key:join.left.column,group:join.left_group,amount:null}}},
      {...right,inputs:{cross_source_projection:{side:'right',key:join.right.column,group:join.right_group,amount:join.right_amount}}},
    ],
    combine:[{
      level:sameGroup?'group':'cross_group',collating_agent_id:sameGroup?left.via_collating_agent_id:null,
      inputs:[left.step_id,right.step_id],join_keys:[{left:join.left.column,right:join.right.column,assertion_id:join.assertion_id}],
      cross_source_join:join,output_schema:{type:'object'},
    }],
  });
  parsed.plan_hash = await planDigest(parsed);
  return parsed;
}

export { MINIMUM_ANALYTIC_CELL_SIZE, collateGroupResults, criticCheck, finalizeAnalyticRun, type StructuredAnswer, type StructuredResult } from './executor.js';
export { applyPersonalContext, type PersonalizedAnswer } from './personal-context.js';
export { submitFeedback, type SafeCorrection } from './feedback.js';

function validatePlanGraph(plan: AnalyticPlan): void {
  if (new Set(plan.scope.source_ids).size !== plan.scope.source_ids.length || plan.budgets.max_source_queries < plan.steps.length) throw new Error('analytic_plan_invalid');
  const steps = new Map(plan.steps.map((step) => [step.step_id, step]));
  const visiting = new Set<string>(); const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new Error('analytic_plan_cycle');
    if (visited.has(id)) return;
    const step = steps.get(id); if (!step) throw new Error('analytic_plan_invalid');
    visiting.add(id); for (const dependency of step.depends_on) visit(dependency); visiting.delete(id); visited.add(id);
  };
  for (const id of steps.keys()) visit(id);
  for(const step of plan.steps){
    if(!plan.scope.source_ids.includes(step.source_id)||step.effect_class!=='READ'||Object.keys(step.inputs).length!==1)throw new Error('analytic_plan_invalid');
    if('question_hash'in step.inputs){if(!/^[a-f0-9]{64}$/.test(String(step.inputs.question_hash)))throw new Error('analytic_plan_invalid');}
    else if('query_intent'in step.inputs)parseQueryIntent(step.inputs.query_intent);
    else if('lineage_request'in step.inputs)parseLineageRequest(step.inputs.lineage_request);
    else if('cross_source_projection' in step.inputs)CrossSourceProjectionSchema.parse(step.inputs.cross_source_projection);
    else throw new Error('analytic_plan_invalid');
  }
}

async function validateIntentAssets(client:import('pg').PoolClient,sourceId:string,intent:QueryIntent):Promise<void>{
  const tables=intent.kind==='join_aggregate'||intent.kind==='grouped_join'?[intent.leftTable,intent.rightTable]:[intent.table];
  const found=await client.query<{qualified_name:string}>('SELECT qualified_name FROM graph.assets WHERE tenant_id=$1 AND source_id=$2 AND asset_type=\'dataset\' AND active AND qualified_name=ANY($3::text[])',[await client.query("SELECT current_setting('app.tenant_id') AS tenant_id").then(result=>result.rows[0]!.tenant_id),sourceId,tables]);
  if(found.rowCount!==new Set(tables).size)throw new Error('analytic_query_asset_not_found');
  const requiredColumns:string[]=[];
  if(intent.kind==='filtered_count')requiredColumns.push(`${intent.table}.${intent.column}`);
  if((intent.kind==='filtered_count'||intent.kind==='group_by')&&intent.filters)for(const filter of intent.filters)requiredColumns.push(`${intent.table}.${filter.column}`);
  if(intent.kind==='group_by')requiredColumns.push(`${intent.table}.${intent.groupBy}`);
  if(intent.kind==='group_by'&&intent.aggregate.operation==='sum')requiredColumns.push(`${intent.table}.${intent.aggregate.column}`);
  if(intent.kind==='average_count_by')requiredColumns.push(`${intent.table}.${intent.entityColumn}`,`${intent.table}.${intent.groupBy}`);
  if(intent.kind==='join_aggregate'||intent.kind==='grouped_join'){
    requiredColumns.push(`${intent.leftTable}.${intent.leftColumn}`,`${intent.rightTable}.${intent.rightColumn}`);
    if(intent.kind==='grouped_join')requiredColumns.push(`${intent.groupByTable==='left'?intent.leftTable:intent.rightTable}.${intent.groupBy}`);
    if(intent.aggregate.operation==='sum')requiredColumns.push(`${intent.leftTable}.${intent.aggregate.column}`);
    for(const filter of intent.filters??[])requiredColumns.push(`${filter.table==='left'?intent.leftTable:filter.table==='right'?intent.rightTable:filter.table}.${filter.column}`);
  }
  if(intent.kind==='compare_aggregates'&&intent.aggregate.operation==='sum')requiredColumns.push(`${intent.table}.${intent.aggregate.column}`);
  if(requiredColumns.length){const columns=await client.query<{qualified_name:string}>('SELECT qualified_name FROM graph.assets WHERE tenant_id=current_setting(\'app.tenant_id\') AND source_id=$1 AND asset_type=\'field\' AND active AND qualified_name=ANY($2::text[])',[sourceId,requiredColumns]);if(columns.rowCount!==new Set(requiredColumns).size)throw new Error('analytic_query_column_not_found');}
  if(intent.kind==='join_aggregate'||intent.kind==='grouped_join'){
    const join=await client.query(`SELECT 1 FROM graph.assets sourceField JOIN graph.relationships r ON r.tenant_id=sourceField.tenant_id AND r.from_asset_id=sourceField.asset_id AND r.relationship_type='REFERENCES' JOIN graph.assets targetField ON targetField.tenant_id=r.tenant_id AND targetField.asset_id=r.to_asset_id JOIN graph.assertions a ON a.tenant_id=r.tenant_id AND a.relationship_id=r.relationship_id WHERE sourceField.tenant_id=current_setting('app.tenant_id') AND sourceField.source_id=$1 AND targetField.source_id=$1 AND sourceField.qualified_name=$2 AND targetField.qualified_name=$3 AND (a.evidence_method='declared' OR (a.evidence_method='inferred' AND a.confidence_score>=0.98)) LIMIT 1`,[sourceId,`${intent.leftTable}.${intent.leftColumn}`,`${intent.rightTable}.${intent.rightColumn}`]);
    if(!join.rowCount)throw new Error('analytic_query_join_unasserted');
  }
}

export async function validateAnalyticPlan(pool: Pool, input: { tenantId: string; principalId: string; plan: unknown }): Promise<ValidatedPlan> {
  const parsed = AnalyticPlanSchema.safeParse(input.plan);
  if (!parsed.success) throw new Error('analytic_plan_invalid');
  const plan = parsed.data; validatePlanGraph(plan);
  if (await planDigest(plan) !== plan.plan_hash) throw new Error('analytic_plan_hash_mismatch');
  await withTenant(pool, input.tenantId, async (client) => {
    const sources = await client.query<{ connection_id: string; connector_agent_id: string; source_group_id: string; source_group_version: number }>(
      `SELECT connection_id,connector_agent_id,source_group_id,source_group_version FROM registry.connections
       WHERE tenant_id=$1 AND status='active' AND connection_id=ANY($2::uuid[])`, [input.tenantId, plan.scope.source_ids],
    );
    if (sources.rowCount !== plan.scope.source_ids.length) throw new Error('source_not_active');
    const byId = new Map(sources.rows.map((source) => [source.connection_id, source]));
    for (const step of plan.steps) {
      const source = byId.get(step.source_id);
      if (!source || source.connector_agent_id !== step.agent_id || source.source_group_version !== step.group_version) throw new Error('source_group_version_not_pinned');
    }
    const capability = await client.query<{ active_version: number; effect_class: string; enabled: boolean }>(
      `SELECT active_version,effect_class,enabled FROM registry.capabilities WHERE tenant_id=$1 AND capability_id='analytic.read'`, [input.tenantId],
    );
    if (!capability.rowCount || capability.rows[0]!.active_version !== 1 || capability.rows[0]!.effect_class !== 'READ' || !capability.rows[0]!.enabled) throw new Error('capability_not_available');
    if (plan.steps.some((step) => step.capability_id !== 'analytic.read' || step.capability_version !== capability.rows[0]!.active_version)) throw new Error('analytic_plan_invalid');
    const entitlement = await client.query<{ resource_id: string | null }>(
      `SELECT resource_id FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='analytic.read' AND allowed
       AND (resource_id IS NULL OR resource_id=ANY($3::text[]))`, [input.tenantId, input.principalId, plan.scope.source_ids],
    );
    if (!entitlement.rows.some((row) => row.resource_id === null)
      && plan.scope.source_ids.some((sourceId) => !entitlement.rows.some((row) => row.resource_id === sourceId))) throw new Error('principal_not_entitled');
    const combine = plan.combine.find(item => item.cross_source_join !== undefined);
    const join = combine?.cross_source_join;
    if (join) {
      const left = byId.get(join.left.source_id)!;
      const right = byId.get(join.right.source_id)!;
      if ((left.source_group_id === right.source_group_id) !== (combine.level === 'group')) throw new Error('cross_source_group_mismatch');
      const assertion = await client.query<{ verification: string; confidence_score: string|null }>(
        `SELECT a.verification,a.confidence_score FROM graph.assertions a JOIN graph.relationships r USING(tenant_id,relationship_id)
         JOIN graph.assets l ON l.tenant_id=r.tenant_id AND l.asset_id=r.from_asset_id
         JOIN graph.assets rr ON rr.tenant_id=r.tenant_id AND rr.asset_id=r.to_asset_id
         WHERE a.tenant_id=$1 AND a.assertion_id=$2 AND a.valid_to IS NULL AND a.review_status IN ('accepted','unreviewed')
           AND r.relationship_type='SAME_AS' AND l.active AND rr.active AND l.asset_type='field' AND rr.asset_type='field'
           AND ((l.asset_id=$3 AND l.source_id=$4 AND l.qualified_name=$5 AND rr.asset_id=$6 AND rr.source_id=$7 AND rr.qualified_name=$8)
             OR (rr.asset_id=$3 AND rr.source_id=$4 AND rr.qualified_name=$5 AND l.asset_id=$6 AND l.source_id=$7 AND l.qualified_name=$8))`,
        [input.tenantId,join.assertion_id,join.left.field_id,join.left.source_id,join.left.column,
          join.right.field_id,join.right.source_id,join.right.column]);
      const proof = assertion.rows[0];
      if (!proof || join.probable !== (proof.verification==='unverified') ||
        join.confidence !== (proof.confidence_score===null ? null : Number(proof.confidence_score))) throw new Error('cross_source_join_unasserted');
      for (const [endpoint, paths] of [[join.left,[join.left_group,...(join.filters??[]).filter(filter=>filter.side==='left').map(filter=>filter.column)]],
        [join.right,[join.right_group,join.right_amount,...(join.filters??[]).filter(filter=>filter.side==='right').map(filter=>filter.column)]]] as const) {
        const projections = [...new Set(paths.filter((path):path is string=>path!==null))];
        if (!projections.length) continue;
        const projected = await client.query(
          `SELECT 1 FROM graph.assets f JOIN LATERAL (
            SELECT sensitivity_tags FROM profiler.field_profiles WHERE tenant_id=f.tenant_id AND asset_id=f.asset_id
            ORDER BY profile_version DESC LIMIT 1
           ) p ON true WHERE f.tenant_id=$1 AND f.source_id=$2 AND f.active AND f.asset_type='field'
             AND f.qualified_name=ANY($3::text[]) AND cardinality(p.sensitivity_tags)=0`,
          [input.tenantId,endpoint.source_id,projections]);
        if (projected.rowCount!==projections.length) throw new Error('cross_source_projection_not_allowed');
      }
    }
    for(const step of plan.steps)if('query_intent'in step.inputs)await validateIntentAssets(client,step.source_id,parseQueryIntent(step.inputs.query_intent));
    for(const step of plan.steps)if('lineage_request'in step.inputs){const request=parseLineageRequest(step.inputs.lineage_request);
      const found=await client.query(`SELECT 1 FROM graph.assets WHERE tenant_id=current_setting('app.tenant_id') AND qualified_name=$2 AND active AND asset_type IN ('dataset','field')
        AND (source_id=$1 OR source_id IN (SELECT connection_id FROM registry.connections WHERE tenant_id=current_setting('app.tenant_id') AND connector_type='dbt' AND status='active' AND source_ref='warehouse:'||$1::text))`,[step.source_id,request.asset]);
      if(!found.rowCount)throw new Error('analytic_query_table_not_found');}
  });
  return { tenantId: input.tenantId, principalId: input.principalId, plan };
}

export async function startAnalyticRun(pool: Pool, input: { tenantId: string; principalId: string; plan: unknown; governed?: { governedId: string; version: number }; conversationId?: string; savedReuse?: boolean; planningClaim?: {stepId:string;workerId:string;fencingToken:number}; plannerProvenance?: {model:string;inputTokens:number;outputTokens:number;typedPlan:unknown} }): Promise<{ runId: string }> {
  const validated = await validateAnalyticPlan(pool, input);
  const { plan } = validated; const planHash = plan.plan_hash;
  await withTenant(pool, input.tenantId, async (client) => {
    {
      const stillActive = await client.query<{ connection_id: string; connector_agent_id: string; source_group_version: number }>(
        `SELECT connection_id,connector_agent_id,source_group_version FROM registry.connections
         WHERE tenant_id=$1 AND status='active' AND connection_id=ANY($2::uuid[]) FOR SHARE`,
        [input.tenantId, plan.scope.source_ids],
      );
      const current = new Map(stillActive.rows.map((source) => [source.connection_id, source]));
      if (plan.steps.some((step) => {
        const source = current.get(step.source_id);
        return !source || source.connector_agent_id !== step.agent_id || source.source_group_version !== step.group_version;
      })) throw new Error('source_group_version_not_pinned');
      const capabilityStillActive = await client.query<{ active_version: number; effect_class: string; enabled: boolean }>(
        `SELECT active_version,effect_class,enabled FROM registry.capabilities WHERE tenant_id=$1 AND capability_id='analytic.read' FOR SHARE`, [input.tenantId],
      );
      if (!capabilityStillActive.rowCount || !capabilityStillActive.rows[0]!.enabled || capabilityStillActive.rows[0]!.effect_class !== 'READ'
        || capabilityStillActive.rows[0]!.active_version !== 1) throw new Error('capability_not_available');
      const currentEntitlement = await client.query<{ resource_id: string | null }>(
        `SELECT resource_id FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='analytic.read' AND allowed
         AND (resource_id IS NULL OR resource_id=ANY($3::text[])) FOR SHARE`,
        [input.tenantId, input.principalId, plan.scope.source_ids],
      );
      if (!currentEntitlement.rows.some((row) => row.resource_id === null)
        && plan.scope.source_ids.some((sourceId) => !currentEntitlement.rows.some((row) => row.resource_id === sourceId))) throw new Error('principal_not_entitled');
      if(input.governed){
        const approved=await client.query<{plan:AnalyticPlan}>(
          `SELECT v.plan FROM registry.governed_versions v JOIN registry.governed_approvals a USING(tenant_id,governed_id,version)
           WHERE v.tenant_id=$1 AND v.governed_id=$2 AND v.version=$3 FOR SHARE`,[input.tenantId,input.governed.governedId,input.governed.version]);
        if(!approved.rowCount)throw new Error('governed_version_not_approved');
        const fingerprint=(value:AnalyticPlan)=>hashPlan(Object.fromEntries(Object.entries(value).filter(([key])=>key!=='run_id'&&key!=='plan_hash')));
        if(await fingerprint(approved.rows[0]!.plan)!==await fingerprint(plan))throw new Error('governed_plan_mismatch');
      }
      const runId = plan.run_id;
      if(input.conversationId){
        const thread=await client.query('SELECT 1 FROM runs.conversations WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3 FOR UPDATE',[input.tenantId,input.principalId,input.conversationId]);
        if(!thread.rowCount)throw new Error('conversation_not_found');
        await client.query(`UPDATE runs.conversations SET title=CASE WHEN NOT EXISTS(SELECT 1 FROM runs.runs WHERE tenant_id=$1 AND conversation_id=$3) THEN $4 ELSE title END,updated_at=clock_timestamp() WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3`,[input.tenantId,input.principalId,input.conversationId,plan.question.slice(0,200)]);
      }

      if (input.planningClaim) {
        const claim = input.planningClaim;
        const completed = await client.query(`UPDATE runs.steps SET state='SUCCEEDED',lease_owner=NULL,lease_expires_at=NULL,result_ref='validated-plan'
          WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND fencing_token=$4 AND lease_owner=$5 AND lease_expires_at>clock_timestamp()`,
          [input.tenantId,runId,claim.stepId,claim.fencingToken,claim.workerId]);
        if (!completed.rowCount) throw new Error('stale_worker_claim');
        await client.query(`UPDATE runs.runs SET plan_id=$3 WHERE tenant_id=$1 AND run_id=$2 AND state='PLANNING'`, [input.tenantId,runId,plan.plan_id]);
      } else {
      await client.query(`INSERT INTO runs.runs(tenant_id,run_id,principal_id,state,plan_id,conversation_id,saved_reuse) VALUES($1,$2,$3,'CREATED',$4,$5,$6)`, [input.tenantId, runId, input.principalId, plan.plan_id,input.conversationId??null,input.savedReuse??false]);
      }
      if(input.plannerProvenance){
        const call=input.plannerProvenance;
        await client.query("INSERT INTO runs.model_provenance(tenant_id,run_id,call_purpose,model_name,input_tokens,output_tokens,typed_plan) VALUES($1,$2,'plan',$3,$4,$5,$6::jsonb)",[input.tenantId,runId,call.model,call.inputTokens,call.outputTokens,JSON.stringify(call.typedPlan)]);
      }
      if(input.governed)await client.query('INSERT INTO runs.governed_run_pins(tenant_id,run_id,governed_id,version) VALUES($1,$2,$3,$4)',[input.tenantId,runId,input.governed.governedId,input.governed.version]);
      await client.query('INSERT INTO runs.analytic_plans(tenant_id,run_id,plan,plan_hash) VALUES($1,$2,$3::jsonb,$4)', [input.tenantId, runId, JSON.stringify(plan), planHash]);
      const decision = await client.query<{ decision_id: string }>(
        `INSERT INTO runs.authz_decisions(tenant_id,run_id,principal_id,capability_id,outcome,policy_version,reasons)
         VALUES($1,$2,$3,'analytic.read','allow','phase2-v1','["read_capability_entitled"]') RETURNING decision_id`,
        [input.tenantId, runId, input.principalId],
      );
      let sequence = input.planningClaim
        ? Number((await client.query('SELECT coalesce(max(sequence),0) AS last FROM runs.events WHERE tenant_id=$1 AND run_id=$2',[input.tenantId,runId])).rows[0]!.last)
        : 0;
      const event = async (type: string, payload: Record<string, unknown>) => {
        sequence += 1;
        await client.query('INSERT INTO runs.events(tenant_id,run_id,sequence,event_type,decision_id,safe_payload) VALUES($1,$2,$3,$4,$5,$6::jsonb)', [input.tenantId, runId, sequence, type, decision.rows[0]!.decision_id, JSON.stringify(payload)]);
      };
      if (input.planningClaim) {
        const claim=input.planningClaim;
        await client.query(`INSERT INTO runs.events(tenant_id,run_id,sequence,event_type,step_id,fencing_token,safe_payload)
          VALUES($1,$2,$3,'step_succeeded',$4,$5,$6::jsonb)`,[input.tenantId,runId,++sequence,claim.stepId,claim.fencingToken,
          JSON.stringify({step_id:claim.stepId,result_ref:'validated-plan',fencing_token:claim.fencingToken})]);
      } else await event('run_created', { state: 'CREATED', state_version: 0 });
      const setState = async (state: string) => client.query<{ state_version: number }>(
        'UPDATE runs.runs SET state=$3,state_version=state_version+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND run_id=$2 RETURNING state_version', [input.tenantId, runId, state],
      );
      if (!input.planningClaim) {
        const planning = await setState('PLANNING');
        await event('run_state_changed', { state: 'PLANNING', state_version: planning.rows[0]!.state_version });
      }
      await event('plan_proposed', { count: plan.steps.length });
      const validatedState = await setState('PLAN_VALIDATED');
      await event('plan_validated', { state: 'PLAN_VALIDATED', state_version: validatedState.rows[0]!.state_version, count: plan.steps.length });
      // Two logical source projections share one fenced worker claim and one ephemeral process.
      const scheduledSteps = plan.combine.some(combine => combine.cross_source_join) ? plan.steps.slice(0,1) : plan.steps;
      for (const [index, step] of scheduledSteps.entries()) {
        const group = await client.query<{ source_group_id: string }>('SELECT source_group_id FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2', [input.tenantId, step.source_id]);
        await client.query(`INSERT INTO runs.steps(tenant_id,run_id,step_id,step_order,capability_id,capability_version,agent_id,state,idempotency_key,source_group_id,source_group_version)
          VALUES($1,$2,$3,$4,$5,$6,$7,'PENDING',$8,$9,$10)`, [input.tenantId, runId, step.step_id, index+1, step.capability_id, step.capability_version, step.agent_id, step.idempotency_key, group.rows[0]!.source_group_id, step.group_version]);
      }
      const running = await setState('RUNNING');
      await event('run_state_changed', { state: 'RUNNING', state_version: running.rows[0]!.state_version });
    }
  });
  return { runId: plan.run_id };
}
export { summarizeGroups, roundForModel, type GroupSummary } from './group-summary.js';

export * from './cross-source.js';
export * from './cross-source-limits.js';

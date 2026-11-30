import { createHash, randomUUID } from 'node:crypto';
import { finalizeAnalyticRun, validateAnalyticPlan, type StructuredResult } from '@scaleinsyght/analytic';
import { CrossSourceProjectionSchema, type AnalyticPlan, type CrossSourceFilter, type CrossSourceJoin } from '@scaleinsyght/contracts';
import { withRunTenant, withTenant, type Pool } from '@scaleinsyght/db';
import { checkQueryScope, connectorForConnection } from '@scaleinsyght/profiler';
import { completeStep, failStep, type StepClaim } from '@scaleinsyght/runner';

type Side='left'|'right';
type Row={key:string|null;group:string|null;count:number;amountMinor:bigint};
type Reader={readJoinInput(input:{table:string;keyColumn:string;groupColumn?:string;amountColumn?:string;minorUnitScale?:number;inputRows:number;filters?:CrossSourceFilter[]},
  signal:AbortSignal,scope?:Awaited<ReturnType<typeof checkQueryScope>>):AsyncIterable<Row>};
type Limits={inputRows:number;inputBytes:number;groups:number;intermediateRows:number;cells:number;memoryMiB:number;attemptMs:number};
type Attempt={attempt:number;reads:Partial<Record<Side,string>>};
type Result={attempts:readonly Attempt[];independentEvidence:ReadonlyArray<{source:Side;count:string}>} & (
  {state:'COMPLETED';cells:ReadonlyArray<{leftGroup:string|null;rightGroup:string|null;count:string|null;amountMinor:string|null;suppression:string|null}>}
  | {state:'FAILED'|'PARTIAL'|'CANCELLED';reason:string;missing?:Side|'both'}
);
type Runtime = {
  readCrossSourceLimits?: (pool:Pool,tenantId:string)=>Promise<Limits>;
  runCrossSourceJoin?: (input:{
    tenantId:string;runId:string;key:Uint8Array;keyType:'text'|'integer';kind:'inner'|'left';
    metric:'right_totals'|'matched_left_keys'|'unmatched_left';minimumCellSize:number;limits:Limits;
    left:{read(signal:AbortSignal):AsyncIterable<Row>};right:{read(signal:AbortSignal):AsyncIterable<Row>};
    signal:AbortSignal;retainLeftCount:boolean;previousAttempts:Attempt[];
  })=>Promise<Result>;
};
const split=(column:string)=>[column.slice(0,column.lastIndexOf('.')),column.slice(column.lastIndexOf('.')+1)] as const;

// The planner stays independently buildable on the S2 branch. The deployment
// must contain the compute package before cross-source planning is enabled.
async function computeRuntime(){
  const runtime=await import('@scaleinsyght/analytic') as Runtime;
  if(!runtime.runCrossSourceJoin||!runtime.readCrossSourceLimits)throw new Error('cross_source_compute_unavailable');
  return {runJoin:runtime.runCrossSourceJoin,readLimits:runtime.readCrossSourceLimits};
}

export async function crossSourcePlanLimits(pool:Pool,tenantId:string):Promise<CrossSourceJoin['limits']>{
  const {readLimits}=await computeRuntime();
  const limits=await readLimits(pool,tenantId);
  return {input_rows:limits.inputRows,input_bytes:limits.inputBytes,groups:limits.groups,
    intermediate_rows:limits.intermediateRows,cells:limits.cells,memory_mib:limits.memoryMiB,attempt_ms:limits.attemptMs};
}

export async function executeCrossSourceStep(pool:Pool,claim:StepClaim,plan:AnalyticPlan,principalId:string):Promise<void>{
  const combined=plan.combine.find(item=>item.cross_source_join);
  const join=combined?.cross_source_join;
  if(!join||combined.inputs[0]!==claim.stepId)throw new Error('cross_source_step_binding_mismatch');
  await validateAnalyticPlan(pool,{tenantId:claim.tenantId,principalId,plan});
  const {runJoin,readLimits}=await computeRuntime();
  const [configured,policy]=await Promise.all([
    readLimits(pool,claim.tenantId),
    withTenant(pool,claim.tenantId,async client=>(await client.query<{cross_source_minimum_cell_size:number|null}>(
      'SELECT cross_source_minimum_cell_size FROM core.tenants WHERE tenant_id=$1',[claim.tenantId])).rows[0]),
  ]);
  if(!policy?.cross_source_minimum_cell_size)throw new Error('cross_source_disclosure_required');
  const bounds:Limits={inputRows:join.limits.input_rows,inputBytes:join.limits.input_bytes,groups:join.limits.groups,
    intermediateRows:join.limits.intermediate_rows,cells:join.limits.cells,memoryMiB:join.limits.memory_mib,attemptMs:join.limits.attempt_ms};
  for(const field of Object.keys(bounds) as Array<keyof Limits>) bounds[field]=Math.min(bounds[field],configured[field]);
  const key=Buffer.from(process.env.ARTIFACT_MASTER_KEY??'','base64');
  if(key.length<32)throw new Error('cross_source_key_unavailable');
  const source = (side:Side) => ({
    async *read(signal:AbortSignal){
      const projection=CrossSourceProjectionSchema.parse(plan.steps[side==='left'?0:1]?.inputs.cross_source_projection);
      const endpoint=join[side];
      const [table,keyColumn]=split(projection.key);
      const groupColumn=projection.group?split(projection.group)[1]:undefined;
      const amountColumn=projection.amount?split(projection.amount)[1]:undefined;
      const filters=(join.filters??[]).filter(filter=>filter.side===side).map(({column,operator,value})=>
        ({column:split(column)[1],operator,...(value===undefined?{}:{value})}));
      const scope=await checkQueryScope(pool,claim.tenantId,endpoint.source_id,[table],
        new Set([groupColumn,amountColumn,...filters.map(filter=>filter.column)].filter((field):field is string=>field!==undefined)),new Set([keyColumn]));
      const connector=await connectorForConnection(pool,claim.tenantId,endpoint.source_id,undefined,'analytic');
      try {
        if(!['postgres','sql_server'].includes(connector.type)||!('readJoinInput' in connector))throw new Error('cross_source_connector_unsupported');
        const reader=connector as typeof connector & Reader;
        await connector.discover({mode:'profile',...(scope?{scope}:{})});
        signal.throwIfAborted();
        yield* reader.readJoinInput({table,keyColumn,inputRows:bounds.inputRows,filters,...(groupColumn?{groupColumn}:{}),...(amountColumn?{amountColumn,minorUnitScale:2}:{})},signal,scope);
      } finally { await connector.close?.(); }
    },
  });
  const previousAttempts = await withRunTenant(pool,claim.runId,async client=>{
    const result=await client.query<{ safe_payload:{source_read_times?:Attempt['reads']} }>(
      `SELECT e.safe_payload FROM runs.runs r JOIN runs.events e ON e.run_id=r.parent_run_id AND e.tenant_id=r.tenant_id
       WHERE r.run_id=$1 AND e.event_type='step_failed' AND e.safe_payload ? 'source_read_times' ORDER BY e.sequence`,[claim.runId]);
    return result.rows.map((row,index)=>({attempt:index+1,reads:row.safe_payload.source_read_times??{}}));
  });
  const controller=new AbortController();
  const fence=setInterval(()=>{
    void withRunTenant(pool,claim.runId,client=>client.query(
      `SELECT 1 FROM runs.steps WHERE run_id=$1 AND step_id=$2 AND fencing_token=$3 AND lease_owner=$4
       AND lease_expires_at>clock_timestamp() AND state IN ('CLAIMED','RUNNING')`,
      [claim.runId,claim.stepId,claim.fencingToken,claim.workerId]))
      .then(check=>{if(!check.rowCount)controller.abort();},()=>controller.abort());
  },1000);
  let outcome:Result;
  try{
    outcome=await runJoin({
      tenantId:claim.tenantId,runId:claim.runId,key,keyType:join.key_type,kind:join.kind,metric:join.metric,
      minimumCellSize:policy.cross_source_minimum_cell_size,limits:bounds,left:source('left'),right:source('right'),
      signal:controller.signal,retainLeftCount:join.retain_left_count===true,previousAttempts,
    });
  }finally{clearInterval(fence);key.fill(0);}
  const attempt=outcome.attempts.at(-1);
  if(outcome.state==='FAILED'||outcome.state==='CANCELLED'){
    await failStep(pool,claim,{reasonCode:outcome.reason,sourceReadTimes:attempt?.reads});
    await finalizeAnalyticRun(pool,claim.runId);
    return;
  }
  const evidence=(['left','right'] as const).flatMap(side=>{
    const time=attempt?.reads[side];
    if(!time || (outcome.state==='PARTIAL'&&!outcome.independentEvidence.some(item=>item.source===side)))return [];
    const endpoint=join[side];
    return [{evidence_id:randomUUID(),kind:'run_event' as const,source_id:endpoint.source_id,asset_ids:[endpoint.field_id],
      locator:`Cross-source join · SAME_AS assertion ${join.assertion_id}`,
      content_hash:createHash('sha256').update(JSON.stringify({assertion:join.assertion_id,side,time})).digest('hex'),
      captured_at:new Date().toISOString(),source_time:time,collector_version:'cross-source-v1',
      redacted_summary:`Source read at ${time}. ${join.probable?'Probable SAME_AS key.':'SAME_AS key has verification evidence.'}`}];
  });
  const suppression=outcome.state==='COMPLETED'&&outcome.cells.some(cell=>cell.suppression!==null);
  const statement=`SAME_AS assertion ${join.assertion_id}${join.probable?' is probable':''}. `
    + evidence.map(item=>item.redacted_summary).join(' ')
    + previousAttempts.flatMap(item=>Object.entries(item.reads).map(([side,time])=>
      ` Prior attempt ${item.attempt}, ${side} source read started at ${time}.`)).join('')
    + (suppression?' Some cells were suppressed to protect privacy.':'')
    + (outcome.state==='PARTIAL'?` The ${outcome.missing??'joined'} result is unavailable.`:'');
  const result:StructuredResult={
    sourceId:join.left.source_id,connectorType:'cross_source',groupId:plan.steps[0]!.via_collating_agent_id,metric:'cross_source_join',value:0,
    rows:outcome.state==='COMPLETED'?outcome.cells.map(cell=>({group_value:[cell.leftGroup,cell.rightGroup].filter(value=>value!==null).join(' / '),
      value:cell.suppression?'Suppressed':cell.count,amount_minor:cell.amountMinor})):
      outcome.independentEvidence.map(item=>({group_value:`${item.source} source`,value:item.count})),
    evidence,claims:[{claim_id:randomUUID(),kind:'metric',statement,evidence_ids:evidence.map(item=>item.evidence_id)}],
  };
  if(outcome.state==='PARTIAL'){
    await failStep(pool,claim,{reasonCode:outcome.reason,sourceReadTimes:attempt?.reads,analyticResult:result});
  }else{
    await completeStep(pool,claim,{resultRef:`cross-source:${claim.stepId}`,analyticResult:result});
  }
  await finalizeAnalyticRun(pool,claim.runId);
}

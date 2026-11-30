import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { createCrossSourceAnalyticPlan, startAnalyticRun } from '@scaleinsyght/analytic';
import { encryptConnectionSecret } from '@scaleinsyght/connectors';
import { type AnalyticPlan } from '@scaleinsyght/contracts';
import { withTenant } from '@scaleinsyght/db';
import { activateConnection } from '@scaleinsyght/registry';
import { claimNextStep, eventsAfter, retryPartialRun } from '@scaleinsyght/runner';
import { crossSourcePlanLimits, executeCrossSourceStep } from '../../apps/worker/src/cross-source-step.js';

config({path:'.env'});

it.runIf(process.env.CROSS_SOURCE_JOIN_ENABLED==='true')('c5 mixed connector typed plan executes with durable fenced join evidence', async () => {
  const url = new URL(process.env.DATABASE_URL_MIGRATE!);
  url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`;
  const pool = new Pool({connectionString:url.toString()});
  const workerUrl = new URL(process.env.DATABASE_URL_WORKER!);
  workerUrl.pathname = url.pathname;
  const worker = new Pool({connectionString:workerUrl.toString()});
  const tenantId = `join-worker-${randomUUID()}`;
  try {
    const principalId = await withTenant(pool,tenantId,async db=>{
      await db.query('INSERT INTO core.tenants(tenant_id,name,cross_source_minimum_cell_size) VALUES($1,$1,100000)',[tenantId]);
      await db.query("INSERT INTO registry.capabilities(tenant_id,capability_id,active_version,effect_class,effect_safety,enabled) VALUES($1,'analytic.read',1,'READ','not_applicable',true)",[tenantId]);
      return (await db.query<{user_id:string}>("INSERT INTO core.users(tenant_id,email,password_hash) VALUES($1,$2,'synthetic') RETURNING user_id",[tenantId,`${tenantId}@example.test`])).rows[0]!.user_id;
    });
    const left=await activateConnection(pool,{tenantId,principalId,connectorType:'postgres'});
    const right=await activateConnection(pool,{tenantId,principalId,connectorType:'sql_server'});
    const pg=new URL(process.env.DATABASE_URL_TESTBED!);
    const endpointPairs=[
      {source:left,column:'public.encounters.encounter_id',credentials:{host:pg.hostname,port:Number(pg.port),database:pg.pathname.slice(1),username:decodeURIComponent(pg.username),password:decodeURIComponent(pg.password),sslMode:pg.searchParams.get('sslmode')??'disable'}},
      {source:right,column:'dbo.orders.encounter_id',credentials:{host:process.env.SQLSERVER_TESTBED_HOST,port:Number(process.env.SQLSERVER_TESTBED_PORT),database:process.env.SQLSERVER_TESTBED_DATABASE,username:process.env.SQLSERVER_TESTBED_USERNAME,password:process.env.SQLSERVER_TESTBED_PASSWORD,trustServerCertificate:true}},
    ];
    const assertionId=randomUUID();
    const endpoints=await withTenant(pool,tenantId,async db=>{
      const fields=[];
      for(const {source,column,credentials} of endpointPairs){
        const sealed=encryptConnectionSecret(credentials);
        await db.query('INSERT INTO registry.connection_secrets(tenant_id,connection_id,secret_version,ciphertext,nonce,auth_tag) VALUES($1,$2,1,$3,$4,$5)',
          [tenantId,source.connectionId,Buffer.from(sealed.ciphertext,'base64'),Buffer.from(sealed.nonce,'base64'),Buffer.from(sealed.authTag,'base64')]);
        await db.query("INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,resource_id) VALUES($1,$2,'analytic.read',$3)",[tenantId,principalId,source.connectionId]);
        const fieldId=randomUUID();
        await db.query("INSERT INTO graph.assets(tenant_id,asset_id,source_id,asset_type,qualified_name,fingerprint,sensitivity_tags) VALUES($1,$2,$3,'field',$4,$5,ARRAY['identifier'])",
          [tenantId,fieldId,source.connectionId,column,Buffer.from([1])]);
        fields.push({source_id:source.connectionId,field_id:fieldId,column});
      }
      const relationshipId=randomUUID();
      await db.query("INSERT INTO graph.relationships(tenant_id,relationship_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES($1,$2,'structural','SAME_AS',$3,$4,'field')",
        [tenantId,relationshipId,fields[0]!.field_id,fields[1]!.field_id]);
      const evidenceId=randomUUID();
      await db.query("INSERT INTO graph.evidence(tenant_id,evidence_id,evidence_type) VALUES($1,$2,'synthetic')",[tenantId,evidenceId]);
      await db.query("INSERT INTO graph.assertions(tenant_id,assertion_id,relationship_id,evidence_method,evidence_ids,confidence_score,collector_version) VALUES($1,$2,$3,'inferred',ARRAY[$4::uuid],0.98,'test')",
        [tenantId,assertionId,relationshipId,evidenceId]);
      return fields;
    });
    await withTenant(pool,tenantId,db=>db.query(
      "UPDATE core.tenants SET cross_source_join_limits=jsonb_build_object('inputRows',300000) WHERE tenant_id=$1",[tenantId]));
    const limits=await crossSourcePlanLimits(worker,tenantId);
    expect(limits.input_rows).toBe(300000);
    expect(limits.attempt_ms).toBe(25000);
    const runId=randomUUID();
    const plan=await createCrossSourceAnalyticPlan({
      question:'How many encounters have linked charges?',runId,
      sources:[left,right].map(source=>({sourceId:source.connectionId,agentId:source.agentId,groupId:source.sourceGroupId,groupVersion:1})),
      join:{version:1,kind:'inner',metric:'matched_left_keys',key_type:'integer',left:endpoints[0]!,right:endpoints[1]!,
        assertion_id:assertionId,probable:true,confidence:0.98,left_group:null,right_group:null,right_amount:null,
        limits},
    });
    await startAnalyticRun(pool,{tenantId,principalId,plan});
    const claim=await claimNextStep(worker,'test-join-worker',35000,tenantId);
    expect(claim?.stepId).toBe(plan.steps[0]!.step_id);
    await executeCrossSourceStep(worker,claim!,plan,principalId);
    const events=await eventsAfter(pool,tenantId,runId,0);
    expect(events.find(event=>event.event_type==='step_succeeded')?.fencing_token).toBe(claim!.fencingToken);
    expect(events.at(-1)?.safe_payload).toMatchObject({state:'COMPLETED'});
    const stored=await withTenant(pool,tenantId,async db=>(await db.query('SELECT answer FROM runs.analytic_answers WHERE run_id=$1',[runId])).rows[0]?.answer);
    expect(stored.evidence).toHaveLength(2);
    expect(stored.evidence.every((ref:{source_time:string})=>Number.isFinite(Date.parse(ref.source_time)))).toBe(true);
    expect(stored.claims[0].statement).toContain(assertionId);
    expect(stored.claims[0].statement).toContain('probable');
    expect(stored.claims[0].statement).toContain('suppressed');
    const replaceRightSecret=async (port:number,version:number)=>{
      const sealed=encryptConnectionSecret({...endpointPairs[1]!.credentials,port});
      await withTenant(pool,tenantId,db=>db.query(
        'INSERT INTO registry.connection_secrets(tenant_id,connection_id,secret_version,ciphertext,nonce,auth_tag) VALUES($1,$2,$3,$4,$5,$6)',
        [tenantId,right.connectionId,version,Buffer.from(sealed.ciphertext,'base64'),Buffer.from(sealed.nonce,'base64'),Buffer.from(sealed.authTag,'base64')]));
    };
    await withTenant(pool,tenantId,db=>db.query('UPDATE core.tenants SET cross_source_minimum_cell_size=1 WHERE tenant_id=$1',[tenantId]));
    await replaceRightSecret(1,2);
    const partialPlan=await createCrossSourceAnalyticPlan({
      question:'Count encounters and report how many have linked charges',runId:randomUUID(),
      sources:[left,right].map(source=>({sourceId:source.connectionId,agentId:source.agentId,groupId:source.sourceGroupId,groupVersion:1})),
      join:{...plan.combine[0]!.cross_source_join!,retain_left_count:true},
    });
    await startAnalyticRun(pool,{tenantId,principalId,plan:partialPlan});
    const partialClaim=await claimNextStep(worker,'test-join-worker',35000,tenantId);
    await executeCrossSourceStep(worker,partialClaim!,partialPlan,principalId);
    const partialEvents=await eventsAfter(pool,tenantId,partialPlan.run_id,0);
    expect(partialEvents.at(-1)?.safe_payload).toMatchObject({state:'PARTIAL'});
    expect(partialEvents.find(event=>event.event_type==='step_failed')?.safe_payload).toHaveProperty('source_read_times.left');
    await replaceRightSecret(Number(process.env.SQLSERVER_TESTBED_PORT),3);
    await expect(retryPartialRun(pool,{tenantId,parentRunId:partialPlan.run_id})).rejects.toThrow('cross_source_retry_approval_required');
    await expect(retryPartialRun(pool,{tenantId,parentRunId:partialPlan.run_id,approvedBy:randomUUID()})).rejects.toThrow('run_not_found');
    const child=await retryPartialRun(pool,{tenantId,parentRunId:partialPlan.run_id,approvedBy:principalId});
    const childPlan=await withTenant(pool,tenantId,async db=>(await db.query<{plan:AnalyticPlan}>(
      'SELECT plan FROM runs.analytic_plans WHERE run_id=$1',[child.runId])).rows[0]!.plan);
    const childClaim=await claimNextStep(worker,'test-join-worker',35000,tenantId);
    expect(childClaim?.stepId).toBe(childPlan.steps[0]!.step_id);
    await executeCrossSourceStep(worker,childClaim!,childPlan,principalId);
    expect((await eventsAfter(pool,tenantId,child.runId,0)).at(-1)?.safe_payload).toMatchObject({state:'COMPLETED'});
    const childAnswer=await withTenant(pool,tenantId,async db=>(await db.query(
      'SELECT answer FROM runs.analytic_answers WHERE run_id=$1',[child.runId])).rows[0]!.answer);
    expect(childAnswer.claims[0].statement).toContain('Prior attempt 1, left source read started at');
    expect((await eventsAfter(pool,tenantId,partialPlan.run_id,0)).filter(event=>event.event_type==='run_terminal')).toEqual(
      partialEvents.filter(event=>event.event_type==='run_terminal'));

  } finally {
    await Promise.all([pool.end(),worker.end()]);
  }
},40000);

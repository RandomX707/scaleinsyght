import { readdirSync, readFileSync } from 'node:fs';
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

import { decodePlannerOutput, type PlannerCatalog } from '../../apps/api/src/structured-planner.js';
import { type CrossSourceCandidate } from '../../apps/api/src/cross-source-planner.js';
import { runSqlServerAdminQuery } from '../../testbed/sqlserver/admin-query.js';

const recordings={
  inner:'b652f621483b',
  left:'daea0112184b',
  disclosure:'d021e6b8483f',
  partial:'92895ceb39b5',
} as const;

config({path:'.env'});

it.runIf(process.env.CROSS_SOURCE_JOIN_ENABLED!=='false')('c5 mixed connector typed plan executes with durable fenced join evidence', async () => {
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
    const fixtureColumns=[
      [{name:'encounter_id',sensitivity_tags:['identifier']},{name:'department_id'}],
      [{name:'encounter_id',sensitivity_tags:['identifier']},{name:'order_type'},{name:'amount'}],
    ];
    const catalog:PlannerCatalog=endpointPairs.map((pair,index)=>({
      name:index===0?'PostgreSQL encounters':'SQL Server charges',
      assets:[{qualified_name:pair.column.slice(0,pair.column.lastIndexOf('.')),columns:fixtureColumns[index]!}],
    }));
    const candidate:CrossSourceCandidate={left:{...endpoints[0]!,source_index:0},right:{...endpoints[1]!,source_index:1},
      assertion_id:assertionId,relationship_type:'SAME_AS',current:true,review_status:'unreviewed',verification:'unverified',confidence:0.98,key_type:'text'};
    await withTenant(pool,tenantId,async db=>{
      for(const [index,source] of [left,right].entries()){
        for(const field of fixtureColumns[index]!.slice(1)){
          const assetId=randomUUID();
          await db.query("INSERT INTO graph.assets(tenant_id,asset_id,source_id,asset_type,qualified_name,fingerprint) VALUES($1,$2,$3,'field',$4,$5)",
            [tenantId,assetId,source.connectionId,catalog[index]!.assets[0]!.qualified_name+'.'+field.name,Buffer.from([1])]);
          await db.query("INSERT INTO graph.asset_versions(tenant_id,asset_id,version) VALUES($1,$2,1)",[tenantId,assetId]);
          await db.query("INSERT INTO profiler.field_profiles(tenant_id,asset_id,profile_version,field_name,data_type,is_nullable) VALUES($1,$2,1,$3,$4,false)",
            [tenantId,assetId,field.name,field.name==='order_type'?'nvarchar':field.name==='amount'?'decimal':'int']);
        }
      }
    });
    const replayPlan=async (scenario:keyof typeof recordings)=>{
      const directory='tests/fixtures/model-replay';
      const filename=readdirSync(directory).find(name=>name.startsWith(recordings[scenario]));
      if(!filename)throw new Error('cross-source planner recording missing');
      const {response:{content}}=JSON.parse(readFileSync(directory+'/'+filename,'utf8'));
      const response=JSON.parse(content);
      response.cross_source_join.assertion_id=assertionId;
      // Recorded before the key columns (K24) and join requirements (K19) were part of the plan. Every condition in these
      // four plans only says which rows match ("No matching SQL Server charge"), so all of them are join requirements.
      Object.assign(response.cross_source_join,{left_key:candidate.left.column,right_key:candidate.right.column,join_requirements:response.declaration.conditions});
      const join=decodePlannerOutput(JSON.stringify(response),catalog,[],[],[],[candidate]).crossSourceJoin!;
      return createCrossSourceAnalyticPlan({
        question:'Replay the recorded cross-source '+scenario+' plan',runId:randomUUID(),join:{...join,limits},
        sources:[left,right].map(source=>({sourceId:source.connectionId,agentId:source.agentId,groupId:source.sourceGroupId,groupVersion:1})),
      });
    };
    const execute=async (candidatePlan:AnalyticPlan)=>{
      await startAnalyticRun(pool,{tenantId,principalId,plan:candidatePlan});
      const claim=await claimNextStep(worker,'test-join-worker',35000,tenantId);
      expect(claim?.stepId).toBe(candidatePlan.steps[0]!.step_id);
      await executeCrossSourceStep(worker,claim!,candidatePlan,principalId);
      return withTenant(pool,tenantId,async db=>(await db.query(
        'SELECT answer FROM runs.analytic_answers WHERE run_id=$1',[candidatePlan.run_id])).rows[0]?.answer);
    };
    const threshold=(value:number)=>withTenant(pool,tenantId,db=>db.query(
      'UPDATE core.tenants SET cross_source_minimum_cell_size=$2 WHERE tenant_id=$1',[tenantId,value]));
    const truth=(statement:string)=>Object.fromEntries(runSqlServerAdminQuery('SET NOCOUNT ON; '+statement,process.env.SQLSERVER_TESTBED_DATABASE!)
      .split(/\r?\n/).filter(line=>line.startsWith('truth|')).map(line=>{
        const [,label,count,amount]=line.trim().split('|');
        return [label,{count,amount:amount??null}];
      }));
    type StoredRow={group_value:string;value:string;amount_minor:string|null};
    const rowsOf=(answer:{bySource:Array<{rows?:StoredRow[]}>})=>Object.fromEntries(answer.bySource.flatMap(source=>source.rows??[])
      .map(row=>[row.group_value||'Total',{count:row.value,amount:row.amount_minor}]));
    const joined=' FROM dbo.encounters e JOIN dbo.orders o ON e.encounter_id=o.encounter_id ';
    const amountTruth="SUM(CAST(o.amount*100 AS bigint))";
    await threshold(1);
    const innerPlan=await replayPlan('inner');
    expect(rowsOf(await execute(innerPlan))).toEqual(truth(
      "SELECT CONCAT('truth|',e.department_id,'|',COUNT_BIG(*),'|',"+amountTruth+")"+joined+" GROUP BY e.department_id"));
    const leftPlan=await replayPlan('left');
    const leftRows=rowsOf(await execute(leftPlan));
    const leftTruth=truth("SELECT CONCAT('truth|',e.department_id,'|',COUNT_BIG(*)) FROM dbo.encounters e WHERE NOT EXISTS(SELECT 1 FROM dbo.orders o WHERE o.encounter_id=e.encounter_id) GROUP BY e.department_id");
    expect(Object.fromEntries(Object.entries(leftRows).map(([label,row])=>[label,{count:row.count,amount:null}]))).toEqual(leftTruth);

    const disclosure=await replayPlan('disclosure');
    const unmasked=truth("SELECT CONCAT('truth|',e.department_id,' / ',o.order_type,'|',COUNT(DISTINCT e.encounter_id))"+joined+" GROUP BY e.department_id,o.order_type");
    const cutoff=Number(Object.values(unmasked).sort((a,b)=>Number(a.count)-Number(b.count))[2]!.count)+1;
    await threshold(cutoff);
    const released=rowsOf(await execute(disclosure));
    expect(Object.keys(released).sort()).toEqual(Object.keys(unmasked).sort());
    expect(Object.fromEntries(Object.entries(released).map(([label,row])=>[label,row.count]))).toEqual(
      Object.fromEntries(Object.entries(unmasked).map(([label,row])=>[label,Number(row.count)<cutoff?'Suppressed':row.count])));

    // Same executed plan shape with one genuinely bound condition on each source.
    await threshold(1);
    const projected=innerPlan.combine[0]!.cross_source_join!;
    const filtered=await createCrossSourceAnalyticPlan({question:'Apply one filter per source',runId:randomUUID(),
      sources:[left,right].map(source=>({sourceId:source.connectionId,agentId:source.agentId,groupId:source.sourceGroupId,groupVersion:1})),
      join:{...projected,filters:[{side:'left',column:'public.encounters.department_id',operator:'gt',value:4},
        {side:'right',column:'dbo.orders.amount',operator:'gte',value:40}]}});
    expect(rowsOf(await execute(filtered))).toEqual(truth(
      "SELECT CONCAT('truth|',e.department_id,'|',COUNT_BIG(*),'|',"+amountTruth+")"+joined+
        " WHERE e.department_id>4 AND o.amount>=40 GROUP BY e.department_id"));

    const replaceRightSecret=async (port:number,version:number)=>{
      const sealed=encryptConnectionSecret({...endpointPairs[1]!.credentials,port});
      await withTenant(pool,tenantId,db=>db.query(
        'INSERT INTO registry.connection_secrets(tenant_id,connection_id,secret_version,ciphertext,nonce,auth_tag) VALUES($1,$2,$3,$4,$5,$6)',
        [tenantId,right.connectionId,version,Buffer.from(sealed.ciphertext,'base64'),Buffer.from(sealed.nonce,'base64'),Buffer.from(sealed.authTag,'base64')]));
    };
    await withTenant(pool,tenantId,db=>db.query('UPDATE core.tenants SET cross_source_minimum_cell_size=1 WHERE tenant_id=$1',[tenantId]));
    await replaceRightSecret(1,2);
    const partialPlan=await replayPlan('partial');
    await startAnalyticRun(pool,{tenantId,principalId,plan:partialPlan});
    const partialClaim=await claimNextStep(worker,'test-join-worker',35000,tenantId);
    await executeCrossSourceStep(worker,partialClaim!,partialPlan,principalId);
    const partialEvents=await eventsAfter(pool,tenantId,partialPlan.run_id,0);
    expect(partialEvents.at(-1)?.safe_payload).toMatchObject({state:'PARTIAL'});
    const partialAnswer=await withTenant(pool,tenantId,async db=>(await db.query(
      'SELECT answer FROM runs.analytic_answers WHERE run_id=$1',[partialPlan.run_id])).rows[0]!.answer);
    const independent=truth("SELECT CONCAT('truth|left source|',COUNT_BIG(*)) FROM dbo.encounters");
    expect(Object.fromEntries(Object.entries(rowsOf(partialAnswer)).map(([label,row])=>[label,{count:row.count,amount:null}]))).toEqual(independent);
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
    expect(rowsOf(childAnswer)).toEqual(truth("SELECT CONCAT('truth|Total|',COUNT_BIG(*),'|',"+amountTruth+")"+joined));
    expect((await eventsAfter(pool,tenantId,partialPlan.run_id,0)).filter(event=>event.event_type==='run_terminal')).toEqual(
      partialEvents.filter(event=>event.event_type==='run_terminal'));

  } finally {
    await Promise.all([pool.end(),worker.end()]);
  }
},40000);

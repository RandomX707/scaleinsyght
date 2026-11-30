import { expect, it } from 'vitest';
import { runCrossSourceJoin } from '@scaleinsyght/analytic';

it('retains independent evidence on timeout and labels both source reads on a fresh attempt', async () => {
  let reads=0;
  let cancelled=false;
  const left={async *read(){yield {key:'canary-left',group:'A'};}};
  const right={async *read(signal:AbortSignal){
    if(++reads===1)await new Promise<void>(resolve=>signal.addEventListener('abort',()=>{cancelled=true;resolve();},{once:true}));
    yield {key:'canary-left',group:null,amountMinor:20n};
  }};
  const base={tenantId:'fixture',runId:'fixture-retry',key:Buffer.alloc(32,7),kind:'inner' as const,
    keyType:'text' as const,metric:'right_totals' as const,left,right,minimumCellSize:1,
    independentEvidence:[{source:'left' as const,count:'12'}],
    limits:{ inputRows:20,inputBytes:16000,groups:20,intermediateRows:20,cells:10,memoryMiB:256,attemptMs:80 }};
  const first=await runCrossSourceJoin(base);
  expect(first).toMatchObject({state:'PARTIAL',reason:'source_query_timeout',missing:'right',independentEvidence:[{source:'left',count:'12'}],attempts:[{attempt:1,reads:{left:expect.any(String),right:expect.any(String)}}]});
  expect(cancelled).toBe(true);
  const retry=await runCrossSourceJoin({...base,previousAttempts:first.attempts,limits:{...base.limits,attemptMs:5000}});
  expect(retry).toMatchObject({state:'COMPLETED',attempts:[first.attempts[0],{attempt:2,reads:{left:expect.any(String),right:expect.any(String)}}],cells:[{count:'1',amountMinor:'20'}]});
  expect(JSON.stringify(retry)).not.toContain('canary-left');
});

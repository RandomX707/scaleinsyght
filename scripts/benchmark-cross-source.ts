import { RELEASE_ONE_CROSS_SOURCE_LIMITS, runCrossSourceJoin, type CrossSourceSource } from '@scaleinsyght/analytic';

const limits = RELEASE_ONE_CROSS_SOURCE_LIMITS;

const rows = (count: number, right: boolean): CrossSourceSource => ({
  async *read(signal) {
    for (let n=0;n<count;n++) {
      signal.throwIfAborted();
      const key = right ? Math.floor(n/2) : n;
      yield { key: String(key), group: right ? null : String(key % 100), amountMinor: right ? 145n : 0n };
    }
  },
});

function preaggregatedRows(rawRows: number): CrossSourceSource {
  return {
    async *read(signal) {
      // Model a source-side aggregate at one group per encounter. Sum one million
      // synthetic charge lines into bounded groups before handing them to compute.
      const groups = new Map<number, number>();
      for (let row = 0; row < rawRows; row++) {
        if (row % 1024 === 0) signal.throwIfAborted();
        const key = row % 25_000;
        groups.set(key, (groups.get(key) ?? 0) + 1);
      }
      for (const [key, count] of groups) {
        yield { key: String(key), group: null, count, amountMinor: BigInt(count) * 145n };
      }
    },
  };
}

for (const [count, preaggregated] of [
  [1_000,false],[10_000,false],[50_000,false],[50_001,false],[100_000,false],[1_000_000,false],
  [100_000,true],[1_000_000,true],
] as const) {
  const durations: number[] = [];
  let peakRssKiB = 0;
  let outcome: string | undefined;
  for (let attempt=0;attempt<5;attempt++) {
    const started = performance.now();
    const result = await runCrossSourceJoin({
      tenantId:'synthetic',runId:`benchmark-${count}-${attempt}`,key:Buffer.alloc(32,11),
      kind:'inner',keyType:'text',metric:'right_totals',minimumCellSize:5,
      left:rows(Math.min(Math.ceil(count/2),25_000),false),
      right:preaggregated ? preaggregatedRows(count) : rows(count,true),limits,
      observeWorker: resource => { peakRssKiB=Math.max(peakRssKiB,resource.peakRssKiB); },
    });
    const reason = result.state === 'COMPLETED' ? 'COMPLETED' : result.reason;
    if (reason !== (!preaggregated && count > limits.inputRows ? 'cross_source_input_limit' : 'COMPLETED')) throw new Error(reason);
    outcome = reason;
    durations.push(Math.round(performance.now()-started));
  }
  durations.sort((a,b)=>a-b);
  console.log(JSON.stringify({rightRawRows:count,preaggregated,repetitions:durations.length,p95Ms:durations.at(-1),peakRssKiB,outcome}));
}

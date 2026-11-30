import { describe, expect, it } from 'vitest';
import { runCrossSourceJoin, type CrossSourceSource } from '@scaleinsyght/analytic';

const source = (rows: Array<{key:string|null; group:string|null; count?:number; amountMinor?:bigint}>): CrossSourceSource => ({
  async *read() { yield* rows; },
});

const limits = { inputRows:100, inputBytes:64000, groups:100, intermediateRows:100, cells:20, memoryMiB:256, attemptMs:5000 };
const request = { tenantId:'fixture', runId:'run', key:Buffer.alloc(32,9), keyType:'text' as const, minimumCellSize:2, limits };

describe('contract 7 cross-source computation', () => {
  it('tokenizes reads and pre-aggregates charge lines before computing cleared totals', async () => {
    const ids = ['secret-0001', 'secret-0002'];
    let pid = 0;
    const result = await runCrossSourceJoin({ ...request, kind:'inner', metric:'right_totals', observeWorker: worker => { pid = worker.pid; },
      left:source(ids.map(key=>({key,group:'A'}))),
      right:source([{key:ids[0]!,group:null,amountMinor:200n},{key:ids[0]!,group:null,amountMinor:300n},{key:ids[1]!,group:null,amountMinor:400n}]),
    });
    expect(result).toMatchObject({state:'COMPLETED',cells:[{leftGroup:'A',rightGroup:null,count:'3',amountMinor:'900',suppression:null}]});
    expect(JSON.stringify(result)).not.toContain('secret-000');
    expect(pid).toBeGreaterThan(0);
    expect(pid).not.toBe(process.pid);
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  });

  it('preserves unmatched left keys and refuses ambiguous multiplicity', async () => {
    const left=source([{key:'01',group:'A'},{key:'02',group:'A'},{key:'03',group:'A'}]);
    const joined=await runCrossSourceJoin({ ...request, kind:'left', metric:'unmatched_left', left, right:source([{key:'1',group:null},{key:'03',group:null}]) });
    expect(joined).toMatchObject({state:'COMPLETED',cells:[{leftGroup:'A',count:'2',suppression:null}]});
    const many=await runCrossSourceJoin({ ...request, kind:'inner', metric:'right_totals',
      left:source([{key:'x',group:'A'},{key:'x',group:'B'}]),right:source([{key:'x',group:'C'},{key:'x',group:'D'}]),
    });
    expect(many).toMatchObject({state:'FAILED',reason:'cross_source_many_to_many'});
  });

  it('suppresses cells and complementary cells across the release and blocks overflow', async () => {
    const left=source([{key:'1',group:'small'},{key:'2',group:'large'},{key:'3',group:'large'}]);
    const right=source(['1','2','3'].map(key=>({key,group:null,amountMinor:123n})));
    const suppressed=await runCrossSourceJoin({...request,kind:'inner',metric:'right_totals',left,right});
    expect(suppressed).toMatchObject({state:'COMPLETED',cells:[
      {leftGroup:'large',count:null,amountMinor:null,suppression:'complementary'},
      {leftGroup:'small',count:null,amountMinor:null,suppression:'primary'},
    ]});
    const overflow=await runCrossSourceJoin({...request,kind:'inner',metric:'right_totals',left,right,limits:{...limits,inputRows:2}});
    expect(overflow).toMatchObject({state:'FAILED',reason:'cross_source_input_limit'});
  });

  it('refuses historical snapshots and gateway-only input before reading', async () => {
    const unopened: CrossSourceSource = {read(){throw new Error('must not read');}};
    const input={...request,kind:'inner' as const,metric:'right_totals' as const,left:unopened,right:unopened};
    await expect(runCrossSourceJoin({...input,asOf:'2000-01-01'})).resolves.toMatchObject({state:'FAILED',reason:'cross_source_historical_snapshot_unsupported'});
    await expect(runCrossSourceJoin({...input,left:{...unopened,requiresGateway:true}})).resolves.toMatchObject({state:'FAILED',reason:'cross_source_gateway_required'});
  });
});

it('locks DuckDB settings before executing any join and rejects extension loading', async () => {
  const { openCrossSourceDuckDB }=await import('../../packages/analytic/src/cross-source-duckdb.js');
  const { instance,connection }=await openCrossSourceDuckDB(128);
  try {
    await expect(connection.run('SET enable_external_access = true')).rejects.toThrow(/locked|cannot|configuration/i);
    await expect(connection.run('SET lock_configuration = false')).rejects.toThrow(/locked|cannot|configuration/i);
    await expect(connection.run("LOAD '/tmp/cross-source-fixture.duckdb_extension'")).rejects.toThrow(/disabled|permission/i);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
});

import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { CROSS_SOURCE_HARD_LIMITS, runCrossSourceJoin } from '@scaleinsyght/analytic';
import { createPostgresConnector, createSqlServerConnector } from '@scaleinsyght/connectors';
import { runSqlServerAdminQuery } from '../testbed/sqlserver/admin-query.js';

const sizes = [50_000, 100_000, 250_000, 500_000, 1_000_000];
const prefix = 'joinbench_' + randomBytes(5).toString('hex');
const pgUrl = new URL(process.env.DATABASE_URL_TESTBED!);
const pgAdmin = new Client({ host:'/tmp',database:decodeURIComponent(pgUrl.pathname.slice(1)) });
const pgRole = '"' + decodeURIComponent(pgUrl.username).replaceAll('"','""') + '"';
const msRole = '[' + process.env.SQLSERVER_TESTBED_USERNAME!.replaceAll(']',']]') + ']';
const db = process.env.SQLSERVER_TESTBED_DATABASE!;
const pg = createPostgresConnector({connectionString:pgUrl.toString(),statementTimeoutMs:60_000});
const ms = createSqlServerConnector({
  server:process.env.SQLSERVER_TESTBED_HOST!,port:Number(process.env.SQLSERVER_TESTBED_PORT),database:db,
  username:process.env.SQLSERVER_TESTBED_USERNAME!,password:process.env.SQLSERVER_TESTBED_PASSWORD!,
  encrypt:true,trustServerCertificate:true,statementTimeoutMs:60_000,
});
const pgViews:string[]=[];
const msViews:string[]=[];
try {
  await pgAdmin.connect();
  await pgAdmin.query(`CREATE TABLE public.${prefix} AS SELECT n AS k, n%100 AS g FROM generate_series(1,1000000) n`);
  runSqlServerAdminQuery(`SELECT TOP (1000000) CAST(ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS int) AS k, CAST(125 AS int) AS amount
    INTO dbo.${prefix} FROM sys.all_objects a CROSS JOIN sys.all_objects b CROSS JOIN (VALUES(0),(1),(2),(3)) n(v);`,db);
  for (const size of sizes) {
    const table=`${prefix}_${size}`;
    await pgAdmin.query(`CREATE VIEW public.${table} AS SELECT * FROM public.${prefix} WHERE k<=${size}`);
    pgViews.push(table);
    await pgAdmin.query(`GRANT SELECT ON public.${table} TO ${pgRole}`);
    runSqlServerAdminQuery(`EXEC('CREATE VIEW dbo.${table} AS SELECT * FROM dbo.${prefix} WHERE k<=${size}'); GRANT SELECT ON dbo.${table} TO ${msRole};`,db);
    msViews.push(table);
  }
  await Promise.all([pg.discover({mode:'profile'}),ms.discover({mode:'profile'})]);
  for(const size of sizes) {
    const times:number[]=[];
    const sourceMs={postgres:[] as number[],sqlServer:[] as number[]};
    let peakKiB=0;
    const outcomes:Record<string,number>={};
    for(let run=0;run<5;run++) {
      const table=`${prefix}_${size}`;
      const started=performance.now();
      const result=await runCrossSourceJoin({
        tenantId:'benchmark',runId:`${size}-${run}`,key:Buffer.alloc(32,12),kind:'inner',keyType:'integer',
        metric:'right_totals',minimumCellSize:5,limits:CROSS_SOURCE_HARD_LIMITS,
        left:{async *read(signal){const t=performance.now();try {yield* pg.readJoinInput({
          table:`public.${table}`,keyColumn:'k',groupColumn:'g',inputRows:size,
        },signal);}finally{sourceMs.postgres.push(Math.round(performance.now()-t));}}},
        right:{async *read(signal){const t=performance.now();try {yield* ms.readJoinInput({
          table:`dbo.${table}`,keyColumn:'k',amountColumn:'amount',inputRows:size,
        },signal);}finally{sourceMs.sqlServer.push(Math.round(performance.now()-t));}}},
        observeWorker: sample=>{peakKiB=Math.max(peakKiB,sample.peakRssKiB);},
      });
      if(result.state==='COMPLETED' && result.cells.reduce((sum,cell)=>sum+Number(cell.count),0)!==size) throw new Error('benchmark_cardinality_mismatch');
      const outcome = result.state==='COMPLETED' ? result.state : result.reason;
      outcomes[outcome]=(outcomes[outcome]??0)+1;
      times.push(Math.round(performance.now()-started));
    }
    console.log(JSON.stringify({distinctKeysPerInput:size,repetitions:times.length,p95Ms:Math.max(...times),
      postgresP95Ms:Math.max(...sourceMs.postgres),sqlServerP95Ms:Math.max(...sourceMs.sqlServer),workerPeakRssKiB:peakKiB,outcomes}));
  }
} finally {
  await Promise.allSettled([pg.close(),ms.close()]);
  for(const table of pgViews) await pgAdmin.query(`DROP VIEW IF EXISTS public.${table}`);
  await pgAdmin.query(`DROP TABLE IF EXISTS public.${prefix}`);
  await pgAdmin.end();
  runSqlServerAdminQuery(msViews.map(table=>`DROP VIEW IF EXISTS dbo.${table};`).join('\n')+`\nDROP TABLE IF EXISTS dbo.${prefix};`,db);
}

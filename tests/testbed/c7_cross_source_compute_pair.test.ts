import { config } from 'dotenv';
import { expect, it } from 'vitest';
import { RELEASE_ONE_CROSS_SOURCE_LIMITS, runCrossSourceJoin } from '@scaleinsyght/analytic';
import { createPostgresConnector, createSqlServerConnector } from '@scaleinsyght/connectors';
import { runSqlServerAdminQuery } from '../../testbed/sqlserver/admin-query.js';

config({ path: '.env' });

it('c7_postgres_encounters_join_sql_server_charge_line_fixture_against_independent_truth', async () => {
  const profileTimeout = 10_000;
  const postgres = createPostgresConnector({
    connectionString: process.env.DATABASE_URL_TESTBED!, statementTimeoutMs: profileTimeout,
  });
  const sqlServer = createSqlServerConnector({
    server: process.env.SQLSERVER_TESTBED_HOST!,port: Number(process.env.SQLSERVER_TESTBED_PORT),
    database: process.env.SQLSERVER_TESTBED_DATABASE!,username: process.env.SQLSERVER_TESTBED_USERNAME!,
    password: process.env.SQLSERVER_TESTBED_PASSWORD!,encrypt:true,trustServerCertificate:true,
    statementTimeoutMs: profileTimeout,
  });
  try {
    await Promise.all([postgres.discover({mode:'profile'}),sqlServer.discover({mode:'profile'})]);
    const inputRows = RELEASE_ONE_CROSS_SOURCE_LIMITS.inputRows;
    const left = {read:(signal:AbortSignal) => postgres.readJoinInput({
      table:'public.encounters',keyColumn:'encounter_id',groupColumn:'department_id',inputRows,
    },signal)};
    // The existing synthetic orders rows serve as charge lines in this fixture.
    const charges = {table:'dbo.orders',keyColumn:'encounter_id',amountColumn:'amount',minorUnitScale:2,inputRows};
    const request = {tenantId:'synthetic',runId:'mixed-driver',key:Buffer.alloc(32,13),kind:'inner' as const,
      keyType:'integer' as const,metric:'right_totals' as const,minimumCellSize:1,left,
      right:{read:(signal:AbortSignal) => sqlServer.readJoinInput(charges,signal)},limits:RELEASE_ONE_CROSS_SOURCE_LIMITS};
    const got = await runCrossSourceJoin(request);
    expect(got.state).toBe('COMPLETED');
    if(got.state!=='COMPLETED') return;
    const rawTruth = runSqlServerAdminQuery(`
      SET NOCOUNT ON;
      SELECT CONCAT('truth|',e.department_id,'|',COUNT_BIG(*),'|',SUM(CAST(o.amount*100 AS bigint)))
      FROM dbo.encounters e JOIN dbo.orders o ON o.encounter_id=e.encounter_id GROUP BY e.department_id;
    `,process.env.SQLSERVER_TESTBED_DATABASE!);
    const expected=Object.fromEntries(rawTruth.split(/\r?\n/).filter(line=>line.startsWith('truth|')).map(line=>{
      const [,group,count,amountMinor]=line.split('|').map(value=>value.trim());
      return [group,{count,amountMinor}];
    }));
    expect(Object.keys(expected).length).toBeGreaterThan(1);
    expect(Object.fromEntries(got.cells.map(cell=>[cell.leftGroup,{count:cell.count,amountMinor:cell.amountMinor}]))).toEqual(expected);
    const overflow=await runCrossSourceJoin({...request,right:{read:(signal:AbortSignal)=>sqlServer.readJoinInput({...charges,inputRows:2},signal)}});
    expect(overflow).toMatchObject({state:'FAILED',missing:'right',reason:'cross_source_input_limit'});
  } finally {
    await Promise.all([postgres.close(),sqlServer.close()]);
  }
});

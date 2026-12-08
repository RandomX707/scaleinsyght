import { compileJoinProjection, projectionGroup, type JoinedProjectionRow, type JoinProjection } from './join-source.js';
import { columnScope, objectScope } from './scope.js';
import { CATALOG_ROW_LIMIT, sourceTimeouts, type SourceTimeoutOptions } from './limits.js';
import { inIdSample, postgresIdSampleCondition } from './id-sample.js';
import { DEFAULT_SAMPLING, SENSITIVITY_MIN_VALUES, SENSITIVITY_VALUES, type SamplingLimits, catalogEstimate, distinctFromCatalog, samplePercent } from './sampling.js';
import { createHash } from 'node:crypto';
import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import { assertReadOnlyStatement } from './read-only-guard.js';
import { classifyColumn } from '@scaleinsyght/classification';
import { POSSIBLE_REFERENCE_COVERAGE, REFERENCE_CHECK_SAMPLE, isSkippableCheckError, isSourceQueryTimeout, withSkippedChecks, type SkippedReference, UNMEASURED, type ColumnStatistics, type ConnectorScope, type DiscoveryResult, type Routine, type ObjectProfile, type ReadOnlyConnector, type ObjectOrigin, type TableKeys } from './index.js';

/** decision 91: every statement on a session of its own passes the read-only guard before it is sent. */
function sendOn<T extends QueryResultRow = QueryResultRow>(client: PoolClient, text: string, values?: unknown[]) {
  assertReadOnlyStatement(text, 'postgres');
  return client.query<T>(text, values);
}
export type Table = { schema_name: string; table_name: string; table_type: 'BASE TABLE' | 'VIEW'; readable?: boolean };
type Column = { column_name: string; data_type: string; is_nullable: 'YES' | 'NO'; comment: string | null };
type RoleSafety = {
  elevated: boolean;
  database_write: boolean;
  schema_write: boolean;
  table_write: boolean;
  sequence_write: boolean;
  inherited_roles: boolean;
};
export type PostgresStructuralReference = { from: string; to: string; fromColumn: string; toColumn: string; evidenceMethod?: 'declared'|'inferred'; confidence?:number; matchedCount?:number; sampled?:boolean; sourceCount?:number };
const quoteIdentifier=(value:string)=>`"${value.replaceAll('"','""')}"`;
const POSTGRES_TEXT=new Set(['text','character varying','character']);
const POSTGRES_MEASURABLE=new Set([...POSTGRES_TEXT,'smallint','integer','bigint','numeric','real','double precision','boolean','date','timestamp without time zone','timestamp with time zone','uuid']);
const assetKey=(qualifiedName:string)=>createHash('sha256').update(`postgres\0${qualifiedName}`).digest('hex');

export class PostgresConnector implements ReadOnlyConnector {
  readonly type='postgres' as const;
  readonly modelRequests=0;
  readonly id:string;
  readonly name:string;
  private readonly pool:Pool;
  private readonly maxRows:number; private readonly maxCatalogRows:number;
  private readonly seen=new Map<string,string>();
  private readonly current=new Map<string,Table>();
  /** Catalog row estimates read by the last discovery (decision 59). */
  private estimates=new Map<string,number|null>();

  /** Decision 59: when to count exactly and how many rows to sample. */
  private readonly limits:SamplingLimits;
  constructor(input:{connectionString:string;id?:string;name?:string;maxRows?:number;maxCatalogRows?:number;sampling?:Partial<SamplingLimits>} & SourceTimeoutOptions){
    this.limits={...DEFAULT_SAMPLING,...input.sampling};
    const timeouts=sourceTimeouts(input);
    this.maxRows=input.maxRows??1_000; this.maxCatalogRows=input.maxCatalogRows??CATALOG_ROW_LIMIT;
    if(!Number.isSafeInteger(this.maxRows)||this.maxRows<1)throw new Error('postgres_row_limit_invalid'); if(!Number.isSafeInteger(this.maxCatalogRows)||this.maxCatalogRows<1)throw new Error('postgres_catalog_limit_invalid');
    this.pool=new Pool({connectionString:input.connectionString,max:2,connectionTimeoutMillis:timeouts.connect,query_timeout:timeouts.query,statement_timeout:timeouts.query,options:`-c default_transaction_read_only=on -c statement_timeout=${timeouts.query}`});
    // An idle connection the source closes (restart, failover, a dropped database) must not crash the process: pg emits
    // the error on the pool, and the next query opens a fresh connection.
    this.pool.on('error',()=>undefined);
    this.id=input.id??'postgres-source';this.name=input.name??'PostgreSQL source';
  }

  private async query<T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) {
    try {
      assertReadOnlyStatement(text, 'postgres');
      return await this.pool.query<T>(text, values);
    } catch (error) {
      if (isClientTimeout(error)) throw postgresClientTimeout(error);
      throw error;
    }
  }

  async test():Promise<{ok:true;capabilities:['discover','profile'];readOnly:true}>{
    const result=await this.query<RoleSafety>(`SELECT
      (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication) AS elevated,
      has_database_privilege(current_user,d.oid,'CREATE') AS database_write,
      EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND has_schema_privilege(current_user,n.oid,'CREATE')) AS schema_write,
      EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND c.relkind IN ('r','p','v','m','f') AND (
        has_table_privilege(current_user,c.oid,'INSERT') OR has_table_privilege(current_user,c.oid,'UPDATE') OR
        has_table_privilege(current_user,c.oid,'DELETE') OR has_table_privilege(current_user,c.oid,'TRUNCATE') OR
        has_table_privilege(current_user,c.oid,'REFERENCES') OR has_table_privilege(current_user,c.oid,'TRIGGER')) ) AS table_write,
      EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND c.relkind='S' AND (
        has_sequence_privilege(current_user,c.oid,'USAGE') OR has_sequence_privilege(current_user,c.oid,'UPDATE'))) AS sequence_write,
      EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid) AS inherited_roles
      FROM pg_roles r CROSS JOIN pg_database d WHERE r.rolname=current_user AND d.datname=current_database()`);
    const role=result.rows[0];if(!role||Object.values(role).some(Boolean))throw new Error('postgres_connector_role_not_read_only');
    await this.query('SELECT 1 FROM information_schema.tables LIMIT 1');
    return {ok:true,capabilities:['discover','profile'],readOnly:true};
  }

  private async tables():Promise<Table[]>{
    // Decision 88 follow-up (7 Dec 2026): listed from the system catalog, names and types only. information_schema.tables
    // hides every table the login holds no privilege on, so on 4284 test_emr's login never saw 32 tables and views
    // created by other roles without a grant; they were neither listed nor counted as not accessible. An object the
    // login cannot read is listed as inaccessible (non-negotiable 11: recorded by name and type, never read).
    const rows=await this.query<Table>(`SELECT n.nspname AS schema_name,c.relname AS table_name,
      CASE WHEN c.relkind='v' THEN 'VIEW' ELSE 'BASE TABLE' END AS table_type,
      has_schema_privilege(current_user,n.oid,'USAGE') AND has_table_privilege(current_user,c.oid,'SELECT') AS readable
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE c.relkind IN ('r','p','v') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'
      ORDER BY n.nspname,c.relname LIMIT $1`,[this.maxCatalogRows+1]);
    if(rows.rows.length>this.maxCatalogRows)throw new Error('postgres_connector_result_limit_exceeded');
    return rows.rows;
  }

  private async columns(table:Table):Promise<Column[]>{
    const result=await this.query<Column>(`SELECT c.column_name,c.data_type,c.is_nullable,
      pg_catalog.col_description(pg_catalog.to_regclass(format('%I.%I',c.table_schema,c.table_name)),c.ordinal_position) AS comment
      FROM information_schema.columns c WHERE c.table_schema=$1 AND c.table_name=$2 ORDER BY c.ordinal_position LIMIT $3`,[table.schema_name,table.table_name,this.maxCatalogRows+1]);
    if(result.rows.length>this.maxCatalogRows)throw new Error('postgres_connector_result_limit_exceeded');
    return result.rows;
  }

  async discover(input:{mode:'profile'|'nightly';scope?:ConnectorScope;known?:ReadonlyMap<string,string>}):Promise<DiscoveryResult>{
    const tables=await this.tables();this.current.clear();
    const estimates=await this.catalogEstimates();this.estimates=estimates;
    const timedOutObjects = new Set<string>();
    const result:DiscoveryResult={timedOutObjects,objects:[],listOnlyObjects:[],excludedObjects:[],inaccessibleObjects:[],coverage:{listed:0,accessible:0,inaccessible:0},unchanged:0,unchangedObjects:[]};
    const profiles=new Map<string,{table:Table;columns:Column[];key:string;signature:string}>();
    for(const table of tables){
      const qualifiedName=`${table.schema_name}.${table.table_name}`;this.current.set(qualifiedName,table);result.coverage.listed++;
      // Listed but not readable by this login (no schema USAGE or no SELECT): recorded by name only, never profiled.
      if(table.readable===false){result.inaccessibleObjects.push({qualifiedName,type:table.table_type==='VIEW'?'view':'table'});result.coverage.inaccessible++;continue;}
      const objectType=table.table_type==='VIEW'?'view':'table';
      const mode=objectScope(input.scope,qualifiedName,objectType);
      if(mode==='exclude'){result.excludedObjects.push({qualifiedName,type:objectType});continue;}
      if(mode==='list_only'){result.listOnlyObjects.push({qualifiedName,type:objectType});continue;}
      // The change signature covers the columns and, for base tables, the row count, so a nightly run re-profiles a table
      // that only gained or lost rows (decision 48).
      let columns: Column[];
      try { columns = await this.columns(table); }
      catch (error) {
        if (!isSourceQueryTimeout(error)) throw error;
        timedOutObjects.add(qualifiedName);
        result.objects.push({ assetKey: assetKey(qualifiedName), qualifiedName, type: objectType, scopeMode: 'profile' });
        result.coverage.accessible++;
        continue;
      }
      // Base tables only: a view's count runs its query, which may be slow. Unavailable counts are retried on the next refresh.
      let rows:string|null='view';
      if(table.table_type==='BASE TABLE'){const size=await this.rowCount(table,estimates.get(qualifiedName)??null);rows=size.rows===null||size.timedOut?null:String(size.rows);}
      const signature=createHash('sha256').update(JSON.stringify({rows,columns:columns.map(({column_name,data_type,is_nullable,comment})=>({column_name,data_type,is_nullable,comment}))})).digest('hex');
      const key=assetKey(qualifiedName);profiles.set(qualifiedName,{table,columns,key,signature});result.coverage.accessible++;
      const object={assetKey:key,qualifiedName,type:table.table_type==='VIEW'?'view' as const:'table' as const,scopeMode:'profile' as const};
      // K11: the stored signature from the last run decides, so a fresh connector (a new worker) still skips unchanged tables.
      const previous=input.known?.get(qualifiedName)??this.seen.get(qualifiedName);
      if(input.mode==='nightly'&&previous===signature&&rows!==null&&rows!=='view'){result.unchanged++;result.unchangedObjects.push(object);continue;}
      result.objects.push(object);
    }
    result.signatures={};
    for(const [name,{signature}] of profiles){this.seen.set(name,signature);result.signatures[name]=signature;}
    return result;
  }

  /** Row estimates from the catalog for every table, in one query (decision 59). */
  private async catalogEstimates():Promise<Map<string,number|null>>{
    const result=await this.query<{name:string;tuples:number;pages:number}>(`SELECT n.nspname||'.'||c.relname AS name,c.reltuples::float8 AS tuples,c.relpages::int AS pages
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p','m') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'`);
    return new Map(result.rows.map(row=>[row.name,catalogEstimate(Number(row.tuples),Number(row.pages))]));
  }

  /** A table's size: exact for small or unanalysed tables, the catalog estimate for large ones or when counting times out. */
  private async rowCount(table:Table,estimate:number|null):Promise<{rows:number|null;estimated:boolean;timedOut?:boolean}>{
    if(estimate!==null&&estimate>this.limits.exactCountLimit)return{rows:estimate,estimated:true};
    try{return{rows:Number((await this.query<{n:string}>(`SELECT count(*)::text AS n FROM ${quoteIdentifier(table.schema_name)}.${quoteIdentifier(table.table_name)}`)).rows[0]!.n),estimated:false};}
    catch(error){
      return { rows: estimate, estimated: estimate !== null, timedOut: isSourceQueryTimeout(error) };
    }
  }

  async profile(key:string,scope?:ConnectorScope):Promise<ObjectProfile>{
    const found=[...this.current.entries()].find(([name])=>assetKey(name)===key);if(!found)throw new Error('asset_not_found');
    const [qualifiedName,table]=found;if(objectScope(scope,qualifiedName,table.table_type==='VIEW'?'view':'table')!=='profile')throw new Error('object_out_of_scope');
    const columns=(await this.columns(table)).filter(col=>columnScope(scope,qualifiedName,col.column_name)!=='exclude');
    const relation=`${quoteIdentifier(table.schema_name)}.${quoteIdentifier(table.table_name)}`;
    const base=table.table_type==='BASE TABLE';
    const estimate=base?(this.estimates.get(qualifiedName)??null):null;
    const size=await this.rowCount(table,estimate);const rowCount=size.rows;
    // TABLESAMPLE works on tables only; a view is read with a plain row limit.
    const sampled=(wanted:number)=>{const percent=base?samplePercent(rowCount,wanted):null;return percent===null?'':` TABLESAMPLE SYSTEM (${percent})`;};
    const structural=columns.map(({column_name,data_type,is_nullable,comment})=>({column_name,data_type,is_nullable,comment}));
    // Bounded text samples feed the sensitivity detector only; they are discarded here and never stored or sent to a model (decision 41).
    // One query reads a bounded sample of every text column; a sparse column gets its own non-null sample.
    const samples=new Map<string,string[]>();
    // A query that still runs out of time does not fail the profile (bug 6): the table keeps its columns, row count and
    // declared tags, but gets no samples or statistics. Statistics are skipped whenever sampling was cut short, so an
    // unsampled column can never get statistics (contract 7).
    let limited: 'timeout' | undefined = size.timedOut ? 'timeout' : undefined;
    const textColumns=limited||rowCount===null?[]:columns.filter(column=>!columnScope(scope,qualifiedName,column.column_name)&&POSTGRES_TEXT.has(column.data_type));
    try{
      if(textColumns.length){
        const rows=(await this.query<Record<string,string|null>>(`SELECT ${textColumns.map((column,index)=>`${quoteIdentifier(column.column_name)}::text AS t${index}`).join(',')} FROM ${relation}${sampled(this.limits.sensitivitySampleRows)} LIMIT ${this.limits.sensitivitySampleRows}`)).rows;
        textColumns.forEach((column,index)=>samples.set(column.column_name,rows.map(row=>row[`t${index}`]).filter((value):value is string=>value!==null).slice(0,SENSITIVITY_VALUES)));
        // Sparse text columns get more values in one further query per table, reading only rows where one of them is set.
        const sparse=textColumns.filter(column=>samples.get(column.column_name)!.length<SENSITIVITY_MIN_VALUES&&(rowCount??0)>samples.get(column.column_name)!.length);
        if(sparse.length){
          const more=(await this.query<Record<string,string|null>>(`SELECT ${sparse.map((column,index)=>`${quoteIdentifier(column.column_name)}::text AS s${index}`).join(',')} FROM ${relation}${sampled(this.limits.statisticsSampleRows)} WHERE ${sparse.map(column=>`${quoteIdentifier(column.column_name)} IS NOT NULL`).join(' OR ')} LIMIT ${this.limits.sensitivitySampleRows}`)).rows;
          sparse.forEach((column,index)=>samples.set(column.column_name,[...samples.get(column.column_name)!,...more.map(row=>row[`s${index}`]).filter((value):value is string=>value!==null)].slice(0,SENSITIVITY_VALUES)));
        }
      }
    }catch(error){if(!isTimeout(error))throw error;limited='timeout';samples.clear();}
    const classified=new Map(columns.map(column=>{const declared=column.comment?.match(/sensitivity:([a-z_]+)/g)?.map(tag=>tag.slice('sensitivity:'.length))??[];return [column.column_name,classifyColumn({name:column.column_name,declaredTags:declared,sample:samples.get(column.column_name)??[],...(columnScope(scope,qualifiedName,column.column_name)==='mask'?{declaredTags:[...(declared??[]),'personal']}:{})})] as const;}));
    // Null rate, distinct count and average text length on untagged scalar columns, in one query per table: exact on a
    // small table; on a large one null rate and length come from a capped TABLESAMPLE and the distinct count from the
    // database's own statistics (pg_stats), all marked as estimates. A sampled distinct count is never reported.
    const measurable=!limited&&rowCount!==null&&rowCount>0?columns.filter(column=>!classified.get(column.column_name)!.tags.length&&!columnScope(scope,qualifiedName,column.column_name)&&POSTGRES_MEASURABLE.has(column.data_type)):[];
    const statistics=new Map<string,ColumnStatistics>();
    if(measurable.length){
      const estimated=size.estimated||rowCount!>this.limits.statisticsSampleRows;
      const parts=measurable.flatMap((column,index)=>{const ref=quoteIdentifier(column.column_name);return [`count(${ref}) AS n${index}`,...(estimated?[]:[`count(DISTINCT ${ref}) AS d${index}`]),POSTGRES_TEXT.has(column.data_type)?`avg(length(${ref}))::float8 AS l${index}`:`NULL::float8 AS l${index}`];});
      const from=estimated?`(SELECT ${measurable.map(column=>quoteIdentifier(column.column_name)).join(',')} FROM ${relation}${sampled(this.limits.statisticsSampleRows)} LIMIT ${this.limits.statisticsSampleRows}) sampled`:relation;
      let measured:Record<string,string|number|null>|undefined;
      try{measured=(await this.query<Record<string,string|number|null>>(`SELECT count(*) AS total,${parts.join(',')} FROM ${from}`)).rows[0]!;}
      catch(error){if(!isTimeout(error))throw error;limited='timeout';}
      const total=Number(measured?.total??0);
      if(measured&&total>0){
        const catalog = estimated
          ? await this.catalogDistinct(table).catch(error => {
              if (isSourceQueryTimeout(error)) limited = 'timeout';
              return new Map<string, number | null>();
            })
          : new Map<string, number | null>();
        measurable.forEach((column,index)=>statistics.set(column.column_name,{nullRate:1-Number(measured![`n${index}`])/total,
          distinctCount:estimated?distinctFromCatalog(catalog.get(column.column_name),rowCount):Number(measured![`d${index}`]),
          averageLength:measured![`l${index}`]===null?null:Number(measured![`l${index}`]),...(estimated?{estimated:true}:{})}));
      }
    }
    return {assetKey:key,qualifiedName,version:createHash('sha256').update(JSON.stringify(structural)).digest('hex'),rowCount,...(size.estimated?{rowCountEstimated:true}:{}),...(limited?{limited}:{}),columns:columns.map(column=>{const found=classified.get(column.column_name)!;return {name:column.column_name,dataType:column.data_type,isNullable:column.is_nullable==='YES',...(columnScope(scope,qualifiedName,column.column_name)==='mask'?{sensitivityTags:[...new Set([...found.tags,'personal'])],sensitivityEvidence:[...found.evidence,{tag:'personal',detection:'declared' as const,reason:'Masked in Controls'}]}:{sensitivityTags:found.tags,sensitivityEvidence:found.evidence}),statistics:statistics.get(column.column_name)??UNMEASURED};})};
  }

  /** PostgreSQL's own per-column distinct estimates (pg_stats.n_distinct), read without scanning the table. */
  private async catalogDistinct(table:Table):Promise<Map<string,number|null>>{
    const result=await this.query<{name:string;n:number|null}>('SELECT attname AS name,n_distinct::float8 AS n FROM pg_stats WHERE schemaname=$1 AND tablename=$2',[table.schema_name,table.table_name]);
    return new Map(result.rows.map(row=>[row.name,row.n===null?null:Number(row.n)]));
  }

  async structuralReferences(scope?: ConnectorScope):Promise<PostgresStructuralReference[]&{skippedChecks?:number}>{
    const result=await this.query<PostgresStructuralReference>(`SELECT local_ns.nspname||'.'||local_table.relname AS "from",target_ns.nspname||'.'||target_table.relname AS "to",
      local_column.attname AS "fromColumn",target_column.attname AS "toColumn"
      FROM pg_constraint fk
      JOIN pg_class local_table ON local_table.oid=fk.conrelid
      JOIN pg_namespace local_ns ON local_ns.oid=local_table.relnamespace
      JOIN pg_class target_table ON target_table.oid=fk.confrelid
      JOIN pg_namespace target_ns ON target_ns.oid=target_table.relnamespace
      JOIN unnest(fk.conkey) WITH ORDINALITY local_key(attnum,position) ON TRUE
      JOIN unnest(fk.confkey) WITH ORDINALITY target_key(attnum,position) ON target_key.position=local_key.position
      JOIN pg_attribute local_column ON local_column.attrelid=fk.conrelid AND local_column.attnum=local_key.attnum
      JOIN pg_attribute target_column ON target_column.attrelid=fk.confrelid AND target_column.attnum=target_key.attnum
      WHERE fk.contype='f' AND local_ns.nspname NOT IN ('pg_catalog','information_schema') AND local_ns.nspname NOT LIKE 'pg_toast%'
      AND EXISTS(SELECT 1 FROM information_schema.tables visible_local WHERE visible_local.table_schema=local_ns.nspname AND visible_local.table_name=local_table.relname)
      AND EXISTS(SELECT 1 FROM information_schema.tables visible_target WHERE visible_target.table_schema=target_ns.nspname AND visible_target.table_name=target_table.relname)
      ORDER BY local_ns.nspname,local_table.relname,local_key.position LIMIT $1`,[this.maxCatalogRows+1]);
    if(result.rows.length>this.maxCatalogRows)throw new Error('postgres_connector_result_limit_exceeded');
    const permits=(table:string,column:string)=>objectScope(scope,table,'table')==='profile'&&!columnScope(scope,table,column);
    const references=result.rows.filter(item=>permits(item.from,item.fromColumn)&&permits(item.to,item.toColumn));
    // Candidates by name and type: a column with the same name and type as another table's single-column primary key.
    // The catalog is read with two plain queries and matched here: a planner-chosen join over pg_catalog took minutes on
    // 5,000 tables because catalog statistics underestimate large catalogs. A column that already has a declared foreign
    // key (or is its table's own key) is not re-inferred, and a target in another schema is considered only when the
    // column has none in its own schema, so key names shared across many schemas do not multiply the candidates.
    const readable=`FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
        AND has_schema_privilege(current_user,n.oid,'USAGE') AND has_table_privilege(current_user,c.oid,'SELECT')`;
    const columns=await this.query<{table_name:string;column_name:string;type_id:number}>(`SELECT n.nspname||'.'||c.relname AS table_name,a.attname::text AS column_name,a.atttypid::int AS type_id
      ${readable.replace('WHERE','JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped WHERE')} LIMIT $1`,[this.maxCatalogRows+1]);
    if(columns.rows.length>this.maxCatalogRows)throw new Error('postgres_connector_result_limit_exceeded');
    const keys=await this.query<{table_name:string;kind:'p'|'f';key_columns:string[]}>(`SELECT n.nspname||'.'||c.relname AS table_name,k.contype::text AS kind,
        array(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum=ANY(k.conkey)) AS key_columns
      ${readable.replace('WHERE','JOIN pg_constraint k ON k.conrelid=c.oid AND k.contype IN (\'p\',\'f\') WHERE')} LIMIT $1`,[this.maxCatalogRows+1]);
    if(keys.rows.length>this.maxCatalogRows)throw new Error('postgres_connector_result_limit_exceeded');
    const typeOf=new Map(columns.rows.map(row=>[`${row.table_name}\0${row.column_name}`,row.type_id]));
    const ownKeys=new Set(keys.rows.flatMap(row=>row.key_columns.map(column=>`${row.table_name}\0${column}`)));
    const targets=new Map<string,Array<{table:string;column:string}>>();
    for(const row of keys.rows)if(row.kind==='p'&&row.key_columns.length===1){
      const column=row.key_columns[0]!;const key=`${column}\0${typeOf.get(`${row.table_name}\0${column}`)}`;
      targets.set(key,[...(targets.get(key)??[]),{table:row.table_name,column}]);
    }
    const schemaOf=(table:string)=>table.slice(0,table.indexOf('.'));
    const found:Array<{from:string;to:string;fromColumn:string;toColumn:string}>=[];
    for(const row of columns.rows){
      if(ownKeys.has(`${row.table_name}\0${row.column_name}`))continue;
      const matches=(targets.get(`${row.column_name}\0${row.type_id}`)??[]).filter(target=>target.table!==row.table_name);
      const local=matches.filter(target=>schemaOf(target.table)===schemaOf(row.table_name));
      for(const target of local.length?local:matches)found.push({from:row.table_name,to:target.table,fromColumn:row.column_name,toColumn:target.column});
    }
    found.sort((a,b)=>a.from.localeCompare(b.from)||a.to.localeCompare(b.to)||a.fromColumn.localeCompare(b.fromColumn));
    if(found.length>this.maxCatalogRows)throw new Error('postgres_connector_result_limit_exceeded');
    const inferredCandidates={rows:found};
    const declared=new Set(references.map(item=>`${item.from}\0${item.fromColumn}\0${item.to}\0${item.toColumn}`));let skippedChecks=0; const timedOutChecks: SkippedReference[] = [];
    for(const candidate of inferredCandidates.rows){
      if(!permits(candidate.from,candidate.fromColumn)||!permits(candidate.to,candidate.toColumn))continue;
      if(declared.has(`${candidate.from}\0${candidate.fromColumn}\0${candidate.to}\0${candidate.toColumn}`))continue;
      const [fromSchema,fromTable]=candidate.from.split('.');const [toSchema,toTable]=candidate.to.split('.');if(!fromSchema||!fromTable||!toSchema||!toTable)continue;
      // Decision 63: the first REFERENCE_CHECK_SAMPLE non-null values, each looked up in the target's primary key.
      const from=quoteIdentifier(candidate.fromColumn);const to=quoteIdentifier(candidate.toColumn);let counts;
      try{counts=await this.query<{source_count:string;matched_count:string}>(`SELECT count(*)::text AS source_count,
          count(*) FILTER (WHERE EXISTS(SELECT 1 FROM ${quoteIdentifier(toSchema)}.${quoteIdentifier(toTable)} dst WHERE dst.${to}=src.v))::text AS matched_count
        FROM (SELECT ${from} AS v FROM ${quoteIdentifier(fromSchema)}.${quoteIdentifier(fromTable)} WHERE ${from} IS NOT NULL LIMIT $1) src`,[REFERENCE_CHECK_SAMPLE]);}
      catch(error){if(!isSkippableCheckError(error))throw error;skippedChecks++;if(isSourceQueryTimeout(error))timedOutChecks.push(candidate);continue;}
      const sourceCount=Number(counts.rows[0]?.source_count??0);const matchedCount=Number(counts.rows[0]?.matched_count??0);
      if(sourceCount>0&&matchedCount/sourceCount>=POSSIBLE_REFERENCE_COVERAGE)references.push({...candidate,evidenceMethod:'inferred',confidence:matchedCount/sourceCount,matchedCount,sourceCount,sampled:sourceCount>=REFERENCE_CHECK_SAMPLE});
      if(references.length>=this.maxCatalogRows)throw new Error('postgres_connector_result_limit_exceeded');
    }
    return withSkippedChecks(references,skippedChecks,timedOutChecks);
  }

  /** Distinct values for the ID agent; with sample, only values the consistent rule keeps (decision 61), selected in SQL. */
  async distinctValues(qualifiedName:string,column:string,limit:number,options:{sample?:boolean}={}):Promise<string[]|null>{
    const table=this.current.get(qualifiedName);if(!table)throw new Error('asset_not_found');
    if(!(await this.columns(table)).some(item=>item.column_name===column))throw new Error('column_not_found');
    const ref=quoteIdentifier(column);
    const result=await this.query<{v:string}>(`SELECT DISTINCT ${ref}::text AS v FROM ${quoteIdentifier(table.schema_name)}.${quoteIdentifier(table.table_name)} WHERE ${ref} IS NOT NULL${options.sample?` AND ${postgresIdSampleCondition(`${ref}::text`)}`:''} LIMIT $1`,[limit+1]);
    if(result.rows.length>limit)return null;
    return (options.sample?result.rows.filter(row=>inIdSample(row.v)):result.rows).map(row=>row.v);
  }

  async *readJoinInput(input: JoinProjection, signal: AbortSignal, scope?: ConnectorScope) {
    signal.throwIfAborted();
    const table = this.current.get(input.table);
    if (!table) throw new Error('asset_not_found');
    const columns = new Set((await this.columns(table)).map(column => column.column_name));
    const {sql,binds} = compileJoinProjection(input, `${quoteIdentifier(table.schema_name)}.${quoteIdentifier(table.table_name)}`,
      columns, table.table_type === 'VIEW' ? 'view' : 'table', scope, 'postgres');
    signal.throwIfAborted();
    const client = await this.pool.connect();
    let released = false;
    const discard = () => { if (!released) { released = true; client.release(true); } };
    signal.addEventListener('abort', discard, { once: true });
    try {
      signal.throwIfAborted();
      await sendOn(client,'BEGIN READ ONLY');
      await sendOn(client,`DECLARE join_input NO SCROLL CURSOR FOR ${sql}`,binds);
      for (;;) {
        const page = await sendOn<JoinedProjectionRow>(client,'FETCH FORWARD 1024 FROM join_input');
        for (const row of page.rows) {
          signal.throwIfAborted();
          yield projectionGroup(row, input.inputRows);
        }
        if (page.rows.length < 1024) break;
      }
      await sendOn(client,'COMMIT');
      if (!released) { released = true; client.release(); }
    } catch (error) {
      if (isClientTimeout(error)) throw postgresClientTimeout(error);
      if (binds.length && ['42883','42804','22P02','22003','22007','22008'].includes(String((error as {code?:string}).code))) {
        throw new Error('cross_source_filter_unsupported');
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', discard);
      discard();
    }
  }

  async viewDefinitions():Promise<Array<{qualifiedName:string;schema:string;definition:string|null}>>{
    // With an empty search path, pg_get_viewdef qualifies every table with its schema, so lineage never guesses one.
    const client=await this.pool.connect();let result;
    try{
      await sendOn(client,'BEGIN READ ONLY');await sendOn(client,"SET LOCAL search_path TO ''");
      result=await sendOn<{qualified_name:string;schema_name:string;definition:string|null}>(client,`SELECT schemaname||'.'||viewname AS qualified_name,schemaname AS schema_name,definition FROM pg_catalog.pg_views WHERE schemaname NOT IN ('pg_catalog','information_schema')
        UNION ALL SELECT schemaname||'.'||matviewname,schemaname,definition FROM pg_catalog.pg_matviews ORDER BY 1 LIMIT $1`,[this.maxCatalogRows+1]);
      await sendOn(client,'COMMIT');
    }catch(error){
      // A timed-out read leaves protocol state unknown. Discard the session instead of queuing rollback.
      client.release(true);
      if (isClientTimeout(error)) throw postgresClientTimeout(error);
      throw error;
    }
    client.release();
    if(result.rows.length>this.maxCatalogRows)throw new Error('postgres_connector_result_limit_exceeded');
    return result.rows.map(row=>({qualifiedName:row.qualified_name,schema:row.schema_name,definition:row.definition}));
  }

  /** Owners and creation order of tables, views, procedures and functions (decision 62); names as harvested elsewhere. */
  async objectOrigins():Promise<ObjectOrigin[]>{
    const filter=`n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'`;
    const result=await this.query<{qualified_name:string;owner:string|null;created_order:string|null}>(`SELECT n.nspname||'.'||c.relname AS qualified_name,pg_get_userbyid(c.relowner) AS owner,c.oid::bigint::text AS created_order
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p','v','m') AND ${filter}
      UNION ALL
      SELECT n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',pg_get_userbyid(p.proowner),p.oid::bigint::text
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE ${filter}
      LIMIT $1`,[this.maxCatalogRows+1]);
    if(result.rows.length>this.maxCatalogRows)throw new Error('postgres_connector_result_limit_exceeded');
    return result.rows.map(row=>({qualifiedName:row.qualified_name,owner:row.owner,createdOrder:row.created_order===null?null:Number(row.created_order)}));
  }

  async keysAndIndexes():Promise<TableKeys[]>{
    // Catalog only. Expression parts of an index have no column and are shown as "(expression)".
    const keysSql=`SELECT n.nspname||'.'||t.relname AS table_name,i.relname AS index_name,ix.indisprimary AS is_primary,ix.indisunique AS is_unique,
        array_agg(coalesce(a.attname::text,'(expression)') ORDER BY k.ord) AS columns
      FROM pg_index ix JOIN pg_class t ON t.oid=ix.indrelid JOIN pg_class i ON i.oid=ix.indexrelid JOIN pg_namespace n ON n.oid=t.relnamespace
      CROSS JOIN LATERAL unnest(ix.indkey::int2[]) WITH ORDINALITY AS k(attnum,ord) LEFT JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum AND k.attnum>0
      WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND t.relkind IN ('r','p','m') AND k.ord<=ix.indnkeyatts
      GROUP BY 1,2,3,4 ORDER BY 1,2 LIMIT $1`;assertReadOnlyStatement(keysSql,'postgres');
    const result=await this.pool.query<{table_name:string;index_name:string;is_primary:boolean;is_unique:boolean;columns:string[]}>(keysSql,[this.maxCatalogRows+1]);
    if(result.rows.length>this.maxCatalogRows)throw new Error('postgres_connector_result_limit_exceeded');
    return groupTableKeys(result.rows.map(row=>({table:row.table_name,name:row.index_name,columns:row.columns,unique:row.is_unique,primary:row.is_primary})));
  }

  async routines():Promise<Routine[]>{
    // PostgreSQL never encrypts definitions; parameters come from the declared argument names, types and modes. Mode t
    // (RETURNS TABLE) and a function's OUT arguments are the columns it returns, not parameters (decision 64); a
    // procedure's OUT arguments are output parameters.
    const result=await this.query<{qualified_name:string;kind:'function'|'procedure';definition:string;parameters:Array<{name:string;dataType:string;mode:string}>|null}>(`SELECT n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')' AS qualified_name,
      CASE WHEN p.prokind='p' THEN 'procedure' ELSE 'function' END AS kind,pg_get_functiondef(p.oid) AS definition,
      (SELECT json_agg(json_build_object('name',coalesce(nullif(a.name,''),'$'||a.ord),'dataType',format_type(a.type,NULL),'mode',CASE coalesce(a.mode,'i') WHEN 'o' THEN 'out' WHEN 'b' THEN 'inout' WHEN 't' THEN 'table' ELSE 'in' END) ORDER BY a.ord)
         FROM unnest(coalesce(p.proallargtypes,p.proargtypes::oid[]),p.proargnames,p.proargmodes) WITH ORDINALITY AS a(type,name,mode,ord)) AS parameters
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      AND p.prokind IN ('f','p') ORDER BY n.nspname,p.proname LIMIT $1`,[this.maxCatalogRows+1]);
    if(result.rows.length>this.maxCatalogRows)throw new Error('postgres_connector_result_limit_exceeded');
    return result.rows.map(row=>({qualifiedName:row.qualified_name,kind:row.kind,definition:row.definition,encrypted:false,...splitRoutineArguments(row.kind,row.parameters??[])}));
  }

  async categoryValues(table: string, column: string): Promise<{sql: string; values: string[]} | undefined> {
    const target = this.current.get(table);
    if (!target || !(await this.columns(target)).some(field => field.column_name === column && /^(text|character varying|character)$/.test(field.data_type))) return;
    const key = quoteIdentifier(column);
    const sql = `SELECT DISTINCT ${key} AS value FROM ${quoteIdentifier(target.schema_name)}.${quoteIdentifier(target.table_name)} WHERE ${key} IS NOT NULL ORDER BY value LIMIT 101`;
    const result = await this.query<{value: string}>(sql);
    return {sql, values: result.rows.map(row => row.value)};
  }

  async executeQueryIntent(raw:unknown, includeCellSize=false):Promise<{sql:string;rows:Array<Record<string,unknown>>}>{
    const {sql,values}=await compilePostgresDialectIntent(raw,{table:name=>this.current.get(name),columns:async table=>(await this.columns(table)).map(item=>item.column_name),maxRows:this.maxRows,includeCellSize});
    const result=await this.query(sql,values);if(result.rows.length>this.maxRows)throw new Error('postgres_connector_result_limit_exceeded');return{sql,rows:result.rows as Array<Record<string,unknown>>};
  }

  async queryAggregate(key:string,metric:'count'):Promise<{metric:'count';value:number}>{
    if(metric!=='count')throw new Error('connector_query_not_supported');
    const found=[...this.current.entries()].find(([name])=>assetKey(name)===key);if(!found)throw new Error('asset_not_found');
    const table=found[1];const result=await this.query<{value:string}>(`SELECT count(*)::text AS value FROM ${quoteIdentifier(table.schema_name)}.${quoteIdentifier(table.table_name)}`);
    return {metric:'count',value:Number(result.rows[0]!.value)};
  }

  async close():Promise<void>{await this.pool.end();}
}

/** PostgreSQL cancelled the statement because it ran past statement_timeout (SQLSTATE 57014). */
const postgresClientTimeout = (cause: unknown) => Object.assign(
  new Error('PostgreSQL statement timeout waiting for source response', { cause }),
  { code: 'SOURCE_QUERY_TIMEOUT' },
);
const isClientTimeout = (error: unknown) => error instanceof Error && error.message === 'Query read timeout';
const isTimeout = (error: unknown) => ['57014', 'SOURCE_QUERY_TIMEOUT'].includes((error as { code?: string })?.code ?? '');

export function createPostgresConnector(input:string|({connectionString:string;id?:string;name?:string;maxRows?:number;maxCatalogRows?:number;sampling?:Partial<SamplingLimits>} & SourceTimeoutOptions),name='PostgreSQL source'):PostgresConnector{
  const config=typeof input==='string'?{connectionString:input,name}:input;
  if(!config.connectionString)throw new Error('postgres_connection_string_required');
  return new PostgresConnector(config);
}

/** Compiles a validated typed intent to PostgreSQL-dialect SQL with bound values. Shared by the PostgreSQL connector and the
 * in-memory DuckDB engine used for workbooks, so both compile identically. Identifiers are checked against the source catalogue. */
export async function compilePostgresDialectIntent(raw:unknown,deps:{table:(name:string)=>Table|undefined;columns:(table:Table)=>Promise<string[]>;maxRows:number;includeCellSize:boolean}):Promise<{sql:string;values:unknown[]}>{
    if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('analytic_query_intent_invalid');const intent=raw as Record<string,unknown>;const kind=String(intent.kind);const includeCellSize=deps.includeCellSize;
    const resolve=async(name:unknown):Promise<Table>=>{if(typeof name!=='string'||!/^([A-Za-z_][A-Za-z0-9_$]*\.)?[A-Za-z_][A-Za-z0-9_$]*$/.test(name))throw new Error('analytic_query_asset_not_found');const table=deps.table(name);if(!table)throw new Error('analytic_query_asset_not_found');return table;};
    const column=async(table:Table,name:unknown):Promise<string>=>{if(typeof name!=='string'||!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name))throw new Error('analytic_query_column_not_found');if(!(await deps.columns(table)).includes(name))throw new Error('analytic_query_column_not_found');return quoteIdentifier(name);};
    const aggregate=async(table:Table,value:unknown):Promise<string>=>{if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('analytic_query_intent_invalid');const spec=value as Record<string,unknown>;if(spec.operation==='count')return 'count(*)::text';if(spec.operation==='sum')return `coalesce(sum(${await column(table,spec.column)}),0)::text`;throw new Error('analytic_query_intent_invalid');};
    const tableRef=(table:Table)=>`${quoteIdentifier(table.schema_name)}.${quoteIdentifier(table.table_name)}`;let sql:string;let values:unknown[]=[];const cellSize=includeCellSize?',count(*) AS cell_size':'';
    const bindFilters=async(filters:unknown,left:Table,right?:Table)=>{if(!Array.isArray(filters))throw new Error('analytic_query_intent_invalid');const clauses:string[]=[];for(const rawFilter of filters){if(!rawFilter||typeof rawFilter!=='object'||Array.isArray(rawFilter))throw new Error('analytic_query_intent_invalid');const filter=rawFilter as Record<string,unknown>;const target=filter.table===undefined?left:filter.table===intent.leftTable||filter.table==='left'?left:filter.table===intent.rightTable||filter.table==='right'?right:undefined;if(!target)throw new Error('analytic_query_intent_invalid');const col=await column(target,filter.column);const alias=target===left?'l':'r';if(filter.operator==='is_not_null'){clauses.push(`${alias}.${col} IS NOT NULL`);continue;}const op=({eq:'=',neq:'<>',gt:'>',gte:'>=',lt:'<',lte:'<='} as Record<string,string>)[String(filter.operator)];if(!op||!['string','number','boolean'].includes(typeof filter.value))throw new Error('analytic_query_intent_invalid');values.push(filter.value);clauses.push(`${alias}.${col} ${op} $${values.length}`);}return clauses.length?` WHERE ${clauses.join(' AND ')}`:'';};
    // Further conditions on a single table (filtered_count and group_by, decision 54), bound as parameters.
    const sameTable=async(table:Table,filters:unknown):Promise<string[]>=>{if(filters===undefined)return [];if(!Array.isArray(filters))throw new Error('analytic_query_intent_invalid');const clauses:string[]=[];for(const rawFilter of filters){if(!rawFilter||typeof rawFilter!=='object'||Array.isArray(rawFilter))throw new Error('analytic_query_intent_invalid');const filter=rawFilter as Record<string,unknown>;const col=await column(table,filter.column);if(filter.operator==='is_not_null'){clauses.push(`${col} IS NOT NULL`);continue;}const op=({eq:'=',neq:'<>',gt:'>',gte:'>=',lt:'<',lte:'<='} as Record<string,string>)[String(filter.operator)];if(!op||!['string','number','boolean'].includes(typeof filter.value))throw new Error('analytic_query_intent_invalid');values.push(filter.value);clauses.push(`${col} ${op} $${values.length}`);}return clauses;};
    if(kind==='count'||kind==='compare_aggregates'){const table=await resolve(intent.table);const expr=kind==='count'?'count(*)::text':await aggregate(table,intent.aggregate);sql=`SELECT ${expr} AS value${cellSize} FROM ${tableRef(table)}`;}
    else if(kind==='filtered_count'){const table=await resolve(intent.table);const col=await column(table,intent.column);if(intent.operator==='is_not_null')sql=`SELECT count(*)::text AS value${cellSize} FROM ${tableRef(table)} WHERE ${col} IS NOT NULL`;else{const op=({eq:'=',neq:'<>',gt:'>',gte:'>=',lt:'<',lte:'<='} as Record<string,string>)[String(intent.operator)];if(!op||!['string','number','boolean'].includes(typeof intent.value))throw new Error('analytic_query_intent_invalid');values=[intent.value];sql=`SELECT count(*)::text AS value${cellSize} FROM ${tableRef(table)} WHERE ${col} ${op} $1`;if(intent.upperExclusive!==undefined){if(intent.operator!=='gte'||typeof intent.upperExclusive!=='string')throw new Error('analytic_query_intent_invalid');values.push(intent.upperExclusive);sql+=` AND ${col} < $2`;}}const extra=await sameTable(table,intent.filters);if(extra.length)sql+=` AND ${extra.join(' AND ')}`;}
    else if(kind==='group_by'){const table=await resolve(intent.table);const group=await column(table,intent.groupBy);const expr=await aggregate(table,intent.aggregate);const direction=intent.order==='desc'?'DESC':'ASC';const order=intent.orderBy==='value'?`(${expr})::numeric ${direction},${group} ASC`:`${group} ${direction}`;const limit=Math.min(Number(intent.limit)||deps.maxRows,100);const where=await sameTable(table,intent.filters);sql=`SELECT ${group}::text AS group_value,${expr} AS value${cellSize} FROM ${tableRef(table)}${where.length?` WHERE ${where.join(' AND ')}`:''} GROUP BY ${group} ORDER BY ${order} LIMIT ${limit}`;}
    else if(kind==='join_aggregate'||kind==='grouped_join'){const left=await resolve(intent.leftTable);const right=await resolve(intent.rightTable);const lc=await column(left,intent.leftColumn);const rc=await column(right,intent.rightColumn);// K12: "each department" counts from the department table, so a department with no orders shows 0: the fact table is
      // left-joined, its conditions move into the join, and the count and the disclosure cell size count fact rows only.
      const zero=kind==='grouped_join'&&intent.emptyGroups==='zero'&&intent.groupByTable==='right';
      const factFilters=((intent.filters??[]) as Array<{table?:string}>).filter((filter:{table?:string})=>filter.table==='left'||filter.table===intent.leftTable);const dimensionFilters=((intent.filters??[]) as Array<{table?:string}>).filter((filter:{table?:string})=>!(filter.table==='left'||filter.table===intent.leftTable));
      const spec=intent.aggregate as {operation?:string;column?:string};
      const expr=zero?(spec.operation==='sum'?`coalesce(sum(l.${await column(left,spec.column)}),0)::text`:`count(l.${lc})::text`):await aggregate(left,intent.aggregate);
      const on=zero?(await bindFilters(factFilters,left,right)).replace(/^ WHERE /,' AND '):'';
      const from=zero?` FROM ${tableRef(right)} r LEFT JOIN ${tableRef(left)} l ON l.${lc}=r.${rc}${on}`:` FROM ${tableRef(left)} l JOIN ${tableRef(right)} r ON l.${lc}=r.${rc}`;
      const where=await bindFilters(zero?dimensionFilters:intent.filters??[],left,right);const cell=zero&&includeCellSize?`,count(l.${lc}) AS cell_size`:cellSize;if(kind==='join_aggregate')sql=`SELECT ${expr} AS value${cell}${from}${where}`;else{const target=intent.groupByTable==='left'?left:right;const alias=intent.groupByTable==='left'?'l':'r';const group=await column(target,intent.groupBy);const key=intent.groupKey?await column(target,intent.groupKey):null;const direction=intent.order==='desc'?'DESC':'ASC';const limit=Math.min(Number(intent.limit)||100,100);sql=`SELECT ${alias}.${group}::text AS group_value,${key?`${alias}.${key}::text AS group_key,`:''}${expr} AS value${cell}${from}${where} GROUP BY ${alias}.${group}${key?`,${alias}.${key}`:''} ORDER BY (${expr})::numeric ${direction},${key?`${alias}.${key}`:'group_value'} ASC LIMIT ${limit}`;}}
    else if(kind==='average_count_by'){const table=await resolve(intent.table);const entity=await column(table,intent.entityColumn);const group=await column(table,intent.groupBy);const limit=Math.min(Number(intent.limit)||100,100);sql=`SELECT group_value,avg(entity_count)::text AS value${cellSize} FROM (SELECT ${group} AS group_sort,${group}::text AS group_value,${entity} AS entity_key,count(*) AS entity_count FROM ${tableRef(table)} GROUP BY ${group},${entity}) entity_counts GROUP BY group_sort,group_value ORDER BY group_sort LIMIT ${limit}`;}
    else throw new Error('analytic_query_intent_invalid');
    return {sql,values};
}

/** PostgreSQL lists a routine's inputs and its returned columns as one argument list; split them (decision 64). */
export function splitRoutineArguments(kind:'function'|'procedure',args:Array<{name:string;dataType:string;mode:string}>):Pick<Routine,'parameters'|'returns'>{
  const returned=(mode:string)=>mode==='table'||(kind==='function'&&mode==='out');
  return {
    parameters:args.filter(arg=>!returned(arg.mode)).map(arg=>({name:arg.name,dataType:arg.dataType,mode:(arg.mode==='out'||arg.mode==='inout'?arg.mode:'in') as 'in'|'out'|'inout'})),
    returns:args.filter(arg=>returned(arg.mode)).map(arg=>({name:arg.name,dataType:arg.dataType})),
  };
}

/** One entry per table: its primary key columns and every index, in catalog order. */
export function groupTableKeys(rows:Array<{table:string;name:string;columns:string[];unique:boolean;primary:boolean}>):TableKeys[]{
  const tables=new Map<string,TableKeys>();
  for(const row of rows){const entry=tables.get(row.table)??{table:row.table,primaryKey:[],indexes:[]};entry.indexes.push({name:row.name,columns:row.columns,unique:row.unique,primary:row.primary});if(row.primary)entry.primaryKey=row.columns;tables.set(row.table,entry);}
  return [...tables.values()];
}

import { STATUS_CODES } from 'node:http';
import { LoginLimiter, type LoginLimitOptions } from './login-limit.js';
import { notYetAvailable } from './availability.js';
import { askers, grantOnActivation, grantOnJoin, setAskAccess, sourceOwner, workspaceMembers, ASKABLE_TYPES, type AskAccessMode } from './ask-access.js';
import { registerCollectionRoutes } from './collections.js';

import { registerControlsRoutes } from './controls.js';
import { publicPlannerDetails } from './planner-attempt-copy.js';
import { createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { dailyBudgetCaps } from '@scaleinsyght/model-gateway';
import type { Pool } from 'pg';
import { withTenant, getUsage, type PoolClient } from '@scaleinsyght/db';
import { recordAgentRun, tenantAgent } from '@scaleinsyght/registry';
import { declineFinding, declineMessage, type DeclineSource } from './decline-finding.js';
import { activateConnection, approveGovernedVersion, createConnectionDraft, createGovernedDraft, deletePersonalMemory, getApprovedGovernedVersion, getPersonalMemory, moveConnectionToGroup, putPersonalMemory, type ConnectorType, type PersonalMemoryData } from '@scaleinsyght/registry';
import { isConnectionTestFailure, type ConnectionTestResult, type ConnectionTestStep, connectionConnectTimeout, connectionQueryTimeout, decryptConnectionSecret, encryptConnectionSecret, createExcelConnector, createPostgresConnector, createSqlServerConnector, createSnowflakeConnector, snowflakeCredentialProblem, type SnowflakeCredential, createDatabricksConnector, databricksCredentialProblem, type DatabricksCredential, type ReadOnlyConnector, type Routine, type SourceConnectorType } from '@scaleinsyght/connectors';
import { EncryptedArtifactStore } from '@scaleinsyght/artifacts';
import { readNightWindow, saveNightWindow, flipProbableCopy, rejectProbableCopy, decideFinding, decideNewObjects, openNewObjects, type NewObjectsChoice, getNotifications, latestDiscovery, listFindings, queueDiscovery, queueProfileJob, markNotificationRead, readConnectionScope, readWorkbook, retireConnection, saveConnectionScope, storeWorkbook } from '@scaleinsyght/profiler';
import { applyPersonalContext, createAnalyticPlan, parseLineageRequest, startAnalyticRun, submitFeedback, type StructuredAnswer } from '@scaleinsyght/analytic';
import { eventsAfter, retryPartialRun } from '@scaleinsyght/runner';
import { AnalyticPlanSchema, FlowSpecSchema, hashPlan, parseQueryIntent, type QueryIntent } from '@scaleinsyght/contracts';
import { compareGraphSnapshots, getIdentifierPath, getImpactRadius, getLineageGraph, listIdEntities, lookupIdentifierValue, importDbtArtifacts, readDbtArtifacts, retireWarehouseLineage, relinkDbtProjectToWarehouse, importTableauWorkbook, importDbtManifest, listGraphAssertions, listGraphAssets, listGraphSnapshots, listIdentifierFields, listReports, queryLineage, reconcileAssertion, reviewGraphAssertion, traceIdentifier, verifyAssertionFromRun } from '@scaleinsyght/graph';
import { type DataStudioAdapter, type SemanticsAdapter } from '@scaleinsyght/hub-adapters';
import { nextScheduleInstant, renderDictionary, renderEvidencePack, safeEvidencePack, type ExportFormat, type SafeEvidencePack } from '@scaleinsyght/reports';
import { ClaimSchema, EvidenceRefSchema } from '@scaleinsyght/contracts';
import { authorise } from '@scaleinsyght/policy';
import { createOidcAuthorizationRequest, verifyOidcIdToken } from '@scaleinsyght/auth-oidc';
import { createEnrollment, hashGatewaySecret, validateGatewayPlan, validateGatewayResult } from '@scaleinsyght/customer-gateway';
import { readTableauWorkbook } from '@scaleinsyght/tableau';
import { parseDictionaryFile } from './dictionary-file.js';
import { PROFILE_JOB_SQL } from './profile-sql.js';
import { registerDictionaryRoutes, sourceDescriptions } from './dictionary.js';

export interface TestSource { id: string; type: SourceConnectorType | 'dbt' | 'tableau' | 'power_bi'; name: string; }
const DICTIONARY_SQL=`SELECT dataset.asset_id,dataset.qualified_name,
        COALESCE(jsonb_agg(jsonb_build_object('name',field.qualified_name,'label',fp.display_name,'dataType',fp.data_type,'nullable',fp.is_nullable,'tags',fp.sensitivity_tags,'tagEvidence',fp.sensitivity_evidence,'nullRate',fp.null_rate,'distinctCount',fp.distinct_count,'description',dd.description)) FILTER (WHERE field.asset_id IS NOT NULL),'[]'::jsonb) AS fields
       FROM graph.assets dataset LEFT JOIN graph.relationships r ON r.tenant_id=dataset.tenant_id AND r.from_asset_id=dataset.asset_id AND r.relationship_type='CONTAINS'
       LEFT JOIN graph.assets field ON field.tenant_id=r.tenant_id AND field.asset_id=r.to_asset_id
       LEFT JOIN LATERAL (SELECT data_type,is_nullable,sensitivity_tags,null_rate,CASE WHEN distinct_from_sample THEN NULL ELSE distinct_count END AS distinct_count,display_name,sensitivity_evidence FROM profiler.field_profiles p WHERE p.tenant_id=field.tenant_id AND p.asset_id=field.asset_id ORDER BY profile_version DESC LIMIT 1) fp ON true
       LEFT JOIN graph.dictionary_descriptions dd ON dd.tenant_id=dataset.tenant_id AND dd.source_id=dataset.source_id AND dd.table_name=dataset.qualified_name AND dd.column_name=split_part(field.qualified_name,'.',array_length(string_to_array(field.qualified_name,'.'),1))
       WHERE dataset.tenant_id=$1 AND dataset.source_id=$2 AND dataset.asset_type='dataset' AND dataset.active=true
       GROUP BY dataset.asset_id,dataset.qualified_name ORDER BY dataset.qualified_name`;

export interface ServerOptions { pool: Pool; sessionSecret: string; /** Called for each route as it is registered (the tenant isolation sweep lists every route this way). */ onRoute?: (route: { method: string; url: string }) => void; /** Decision 97: features not yet available in v1 that this deployment enables (comma-separated; default SI_ENABLE_NOT_YET_AVAILABLE). */ notYetAvailableEnabled?: string; /** Decision 96: sign-in limits per account and per client address (a clock for tests). */ loginLimits?: LoginLimitOptions; /** Addresses of proxies whose X-Forwarded-For is trusted, in Fastify's trustProxy string form (compose: 'uniquelocal', the web container on the private network; Caddy sets the header to the client's address). Unset ignores the header. */ trustedProxies?: string; /** A deployment behind TLS marks the password-login session cookie Secure (SESSION_COOKIE_SECURE=true). */ secureCookies?: boolean; testAccounts?: Array<{ tenantId: string; email: string }>; testAnalyticPlanner?: (question:string,sourceCount:number)=>Promise<Array<{sourceIndex:number;intent:QueryIntent}>|null>; artifactStore?: EncryptedArtifactStore; oidcFetch?: typeof fetch; testSources?: TestSource[]; testConnectorFor?: (sourceId: string) => ReadOnlyConnector | null; hubAdapters?: { semantics: SemanticsAdapter; dataStudio: DataStudioAdapter }; }
const sessionLifetimeMs = 8 * 60 * 60 * 1000;
export function hashPassword(password: string, salt = randomBytes(16).toString('hex')): string {
  return `${salt}:${scryptSync(password,salt,64).toString('hex')}`;
}
function verifyPassword(password:string,encoded:string):boolean{
  const [salt,hash]=encoded.split(':');if(!salt||!hash)return false;
  const actual=scryptSync(password,salt,64);const expected=Buffer.from(hash,'hex');
  return expected.length===actual.length && timingSafeEqual(actual,expected);
}
function digest(value:string):Buffer{return createHash('sha256').update(value).digest();}
function oidcSubjectHash(tenantId:string,issuer:string,subject:string,secret:string):Buffer{return createHmac('sha256',secret).update('scale-insyght:oidc-subject:v1\0').update(tenantId).update('\0').update(issuer).update('\0').update(subject).digest();}
function sign(value:string,secret:string):string{return createHmac('sha256',secret).update(value).digest('base64url');}
function secureEqual(left:string,right:string):boolean{const a=Buffer.from(left);const b=Buffer.from(right);return a.length===b.length&&timingSafeEqual(a,b);}
function cookieValue(header:string|undefined,name:string):string|null{
  if(!header)return null;return header.split(';').map(part=>part.trim()).find(part=>part.startsWith(`${name}=`))?.slice(name.length+1)??null;
}
async function oidcDocument(fetcher:typeof fetch,url:string):Promise<Record<string,unknown>>{
  const response=await fetcher(url,{headers:{accept:'application/json'},signal:AbortSignal.timeout(5000)});
  if(!response.ok)throw new Error('oidc_provider_unavailable');
  const length=Number(response.headers.get('content-length')??0);if(length>1_048_576)throw new Error('oidc_provider_response_too_large');
  const text=await response.text();if(Buffer.byteLength(text,'utf8')>1_048_576)throw new Error('oidc_provider_response_too_large');
  const value=JSON.parse(text) as unknown;if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('oidc_provider_response_invalid');
  return value as Record<string,unknown>;
}
function oidcEndpoint(value:unknown):string{
  if(typeof value!=='string')throw new Error('oidc_provider_response_invalid');
  const url=new URL(value);if(url.protocol!=='https:')throw new Error('oidc_https_required');return url.toString();
}

/** A workbook's metadata exists but its encrypted file is not on the artifact volume (for example a volume that moved). */
const WORKBOOK_FILE_MISSING={error:'workbook_file_missing',message:'Workbook file not found, upload it again'} as const;

/** Connection test failures each have their own plain message in the web app (error-copy.ts). */
const TEST_FAILURE_CODES=new Set(['postgres_connector_role_not_read_only','sqlserver_connector_role_not_read_only','snowflake_key_invalid','snowflake_credentials_invalid','databricks_read_only_unverifiable','databricks_credentials_invalid','databricks_catalog_not_found','source_warehouse_starting','source_login_failed','source_unreachable','source_connection_requires_credentials','postgres_connection_string_required','excel_workbook_not_uploaded','excel_workbook_not_xlsx','excel_workbook_size_invalid','excel_workbook_has_no_header_rows']);
const TEST_STEP_WORDS:Record<ConnectionTestStep,string>={connecting:'connecting',checking_role:'checking the role',reading_catalog:'reading the catalog'};
/** Decision 75: a failed connection test answers with one specific code. Anything unexpected names its step, and the
 *  sanitized cause (never a credential, account, host, user or path) is written to the server log. */
function testFailed(error:unknown,reply:FastifyReply,connectionId:string){
  if(error instanceof Error&&error.message==='artifact_file_missing')return reply.code(409).send(WORKBOOK_FILE_MISSING);
  if(isConnectionTestFailure(error)){
    console.error(`Connection test for ${connectionId} failed while ${TEST_STEP_WORDS[error.step]}: ${error.message}${error.logReason?` (${error.logReason})`:''}`);
    return reply.code(400).send({error:error.message,step:error.step});
  }
  const code=error instanceof Error?error.message:'';
  if(TEST_FAILURE_CODES.has(code))return reply.code(400).send({error:code});
  // A driver error from another connector: its message may name the user or host, so only its name and code are logged.
  const failure=error as {name?:unknown;code?:unknown}|null;
  console.error(`Connection test for ${connectionId} failed unexpectedly: ${String(failure?.name??'Error')}${failure?.code?` ${String(failure.code).slice(0,40)}`:''}`);
  return reply.code(400).send({error:'connection_test_failed'});
}

export async function buildServer(options:ServerOptions):Promise<FastifyInstance>{
  if(options.sessionSecret.length<32)throw new Error('SESSION_SECRET must contain at least 32 characters');
  const app=Fastify({logger:false,bodyLimit:25*1024*1024,...(options.trustedProxies?{trustProxy:options.trustedProxies}:{})});
  const loginLimiter=new LoginLimiter(options.loginLimits);
  const unavailable=new Set<string>(notYetAvailable(options.notYetAvailableEnabled??process.env.SI_ENABLE_NOT_YET_AVAILABLE));
  // v1 readiness B6 (9 Dec 2026): a tenant-owned id in a route's path must name a row in the caller's tenant, or the
  // route answers 404 before its handler runs. Row-level security already hides other tenants' rows, but without this
  // check a route reading by such an id answered 200 with empty data, or 409, instead of saying it does not exist.
  const ownedInPath:Record<string,{table:string;column:string;error:string}>={
    connectionId:{table:'registry.connections',column:'connection_id',error:'connection_not_found'},
    assetId:{table:'graph.assets',column:'asset_id',error:'asset_not_found'},
    findingId:{table:'profiler.findings',column:'finding_id',error:'finding_not_found'},
    changeId:{table:'registry.control_changes',column:'change_id',error:'control_change_not_found'},
    assertionId:{table:'graph.assertions',column:'assertion_id',error:'assertion_not_found'},
  };
  app.addHook('preHandler',async(request,reply)=>{
    const params=(request.params??{}) as Record<string,string|undefined>;
    const owned=Object.entries(ownedInPath).filter(([name])=>typeof params[name]==='string');
    if(!owned.length)return;
    const current=await authenticatedSession(request);if(!current)return; // the handler answers 401
    for(const [name,{table,column,error}] of owned){
      const value=params[name]!;
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))return reply.code(404).send({error});
      const found=await withTenant(options.pool,current.tenantId,client=>client.query(`SELECT 1 FROM ${table} WHERE tenant_id=$1 AND ${column}=$2 LIMIT 1`,[current.tenantId,value]));
      if(!found.rowCount)return reply.code(404).send({error});
    }
  });
  if(options.onRoute){const report=options.onRoute;app.addHook('onRoute',route=>{for(const method of [route.method].flat())if(method!=='HEAD')report({method,url:route.url});});}
  // v1 readiness B10 (9 Dec 2026): an unexpected failure answers 500 with a plain message and nothing internal. Fastify's
  // default sent the error's own message, which for a database failure is the driver's text; that now goes only to the
  // server log, as one line. Client errors (4xx, such as schema validation) keep Fastify's usual answer.
  app.setErrorHandler((error:{statusCode?:number;code?:string;message?:string},request,reply)=>{
    const status=typeof error.statusCode==='number'&&error.statusCode>=400&&error.statusCode<500?error.statusCode:500;
    if(status<500)return reply.code(status).send({statusCode:status,...(error.code?{code:error.code}:{}),error:STATUS_CODES[status]??'Bad Request',message:error.message??''});
    process.stderr.write(`${JSON.stringify({level:'error',at:new Date().toISOString(),method:request.method,route:request.routeOptions?.url??null,code:error.code??null,message:error.message??String(error)})}\n`);
    return reply.code(500).send({error:'internal_error',message:'Something went wrong on our side. Try again; if it keeps happening, tell your administrator.'});
  });
  const oidcFetch=options.oidcFetch??fetch;
  const postgresConnectors=new Map<string,{connector:ReadOnlyConnector;timeout:number;connectTimeout:number}>();
  /** Stores a database connection's draft. A retry after a failed test passes the draft it already made
   *  (`draftConnectionId`): if that is still an unactivated draft of the same type, its name and encrypted secret are
   *  replaced and its cached connector dropped, so drafts do not pile up; otherwise a new draft is made. */
  const saveDraft=async(tenantId:string,connectorType:string,displayName:string,encrypted:{ciphertext:string;nonce:string;authTag:string},reuse:unknown)=>{
    const reused=typeof reuse==='string'&&/^[0-9a-f-]{36}$/i.test(reuse)?await withTenant(options.pool,tenantId,async(client)=>{
      const kept=await client.query("UPDATE registry.connections SET display_name=$4 WHERE tenant_id=$1 AND connection_id=$2 AND connector_type=$3 AND status='draft' AND connector_agent_id IS NULL RETURNING connection_id",[tenantId,reuse,connectorType,displayName]);
      if(!kept.rowCount)return null;
      await client.query('DELETE FROM registry.connection_secrets WHERE tenant_id=$1 AND connection_id=$2',[tenantId,reuse]);
      await client.query('INSERT INTO registry.connection_secrets(tenant_id,connection_id,secret_version,ciphertext,nonce,auth_tag) VALUES($1,$2,1,$3,$4,$5)',[tenantId,reuse,Buffer.from(encrypted.ciphertext,'base64'),Buffer.from(encrypted.nonce,'base64'),Buffer.from(encrypted.authTag,'base64')]);
      return reuse;
    }):null;
    if(reused){const key=JSON.stringify([tenantId,reused]);const cached=postgresConnectors.get(key);postgresConnectors.delete(key);await (cached?.connector as {close?:()=>Promise<void>}|undefined)?.close?.().catch(()=>undefined);return reused;}
    return withTenant(options.pool,tenantId,async(client)=>{const id=(await client.query<{connection_id:string}>("INSERT INTO registry.connections(tenant_id,connector_type,status,display_name) VALUES($1,$2,'draft',$3) RETURNING connection_id",[tenantId,connectorType,displayName])).rows[0]!.connection_id;
      await client.query('INSERT INTO registry.connection_secrets(tenant_id,connection_id,secret_version,ciphertext,nonce,auth_tag) VALUES($1,$2,1,$3,$4,$5)',[tenantId,id,Buffer.from(encrypted.ciphertext,'base64'),Buffer.from(encrypted.nonce,'base64'),Buffer.from(encrypted.authTag,'base64')]);return id;});
  };
  /** A connection's connector. `candidate` (decision 89: Manage, replacing a credential) is a credential not yet saved:
   *  the connector is built from it instead of the stored one, never cached, and the caller closes it. */
  const connectorForConnection=async(tenantId:string,connectionId:string,candidate?:Record<string,unknown>):Promise<ReadOnlyConnector>=>{
    const saved=await withTenant(options.pool,tenantId,async(client)=>client.query<{connector_type:string;source_ref:string|null;display_name:string;profile_query_timeout_ms:number|null;connect_timeout_ms:number|null;ciphertext:Buffer|null;nonce:Buffer|null;auth_tag:Buffer|null}>(
      `SELECT c.connector_type,c.source_ref,c.display_name,c.profile_query_timeout_ms,c.connect_timeout_ms,s.ciphertext,s.nonce,s.auth_tag
       FROM registry.connections c LEFT JOIN LATERAL (SELECT ciphertext,nonce,auth_tag FROM registry.connection_secrets
       WHERE tenant_id=c.tenant_id AND connection_id=c.connection_id ORDER BY secret_version DESC LIMIT 1) s ON true
       WHERE c.tenant_id=$1 AND c.connection_id=$2`,[tenantId,connectionId]));
    const row=saved.rows[0];if(!row)throw new Error('connection_not_found');
    if(row.source_ref){const injected=options.testConnectorFor?.(row.source_ref);if(injected)return injected;}
    const connectTimeoutMs=connectionConnectTimeout(row.connect_timeout_ms);
    const statementTimeoutMs=connectionQueryTimeout('profile',row.profile_query_timeout_ms);
    const cacheKey=JSON.stringify([tenantId,connectionId]);
    const cached=postgresConnectors.get(cacheKey);
    if(!candidate&&cached?.timeout===statementTimeoutMs&&cached.connectTimeout===connectTimeoutMs)return cached.connector;
    if(row.connector_type==='excel'){
      if(!options.artifactStore)throw new Error('artifact_store_unavailable');
      const latest=await withTenant(options.pool,tenantId,client=>client.query<{artifact_id:string}>('SELECT artifact_id FROM artifacts.workbooks WHERE tenant_id=$1 AND connection_id=$2 ORDER BY created_at DESC LIMIT 1',[tenantId,connectionId]));
      const artifactId=latest.rows[0]?.artifact_id;if(!artifactId)throw new Error('excel_workbook_not_uploaded');
      return createExcelConnector({connectTimeoutMs,statementTimeoutMs,id:connectionId,name:row.display_name||'Workbook',workbook:await readWorkbook(options.pool,options.artifactStore,{tenantId,connectionId,artifactId})});
    }
    if(!['postgres','sql_server','snowflake','databricks'].includes(row.connector_type)||!row.ciphertext||!row.nonce||!row.auth_tag)throw new Error('source_connection_requires_credentials');
    // Decrypted only here, immediately before use; a candidate credential is used as given.
    const secretOf=<T extends Record<string,unknown>>():T=>candidate?candidate as T:decryptConnectionSecret<T>({version:1,ciphertext:row.ciphertext!.toString('base64'),nonce:row.nonce!.toString('base64'),authTag:row.auth_tag!.toString('base64')});
    if(row.connector_type==='databricks'){
      // Decision 73: decrypted only here, immediately before use.
      const connector=createDatabricksConnector({...secretOf<DatabricksCredential>(),connectTimeoutMs,statementTimeoutMs,id:connectionId,name:row.display_name||'Databricks source',maxRows:1_000});if(!candidate)postgresConnectors.set(cacheKey,{connector,timeout:statementTimeoutMs,connectTimeout:connectTimeoutMs});if(!candidate)void cached?.connector.close?.().catch(()=>undefined);return connector;
    }
    if(row.connector_type==='snowflake'){
      // Decision 73: decrypted only here, immediately before use.
      const connector=createSnowflakeConnector({...secretOf<SnowflakeCredential>(),connectTimeoutMs,statementTimeoutMs,id:connectionId,name:row.display_name||'Snowflake source',maxRows:1_000});if(!candidate)postgresConnectors.set(cacheKey,{connector,timeout:statementTimeoutMs,connectTimeout:connectTimeoutMs});if(!candidate)void cached?.connector.close?.().catch(()=>undefined);return connector;
    }
    if(row.connector_type==='sql_server'){
      const secret=secretOf<{host:string;port:number;database:string;username:string;password:string;trustServerCertificate:boolean}>();
      const connector=createSqlServerConnector({connectTimeoutMs,statementTimeoutMs,server:secret.host,port:secret.port,database:secret.database,username:secret.username,password:secret.password,encrypt:true,trustServerCertificate:secret.trustServerCertificate,id:connectionId,name:row.display_name||'SQL Server source',maxRows:1_000});if(!candidate)postgresConnectors.set(cacheKey,{connector,timeout:statementTimeoutMs,connectTimeout:connectTimeoutMs});if(!candidate)void cached?.connector.close?.().catch(()=>undefined);return connector;
    }
    const secret=secretOf<{host:string;port:number;database:string;username:string;password:string;sslMode:'disable'|'require'|'verify-full'}>();
    const url=new URL('postgresql://placeholder');url.hostname=secret.host;url.port=String(secret.port);url.username=secret.username;url.password=secret.password;url.pathname=`/${secret.database}`;url.searchParams.set('sslmode',secret.sslMode);
    const connector=createPostgresConnector({connectTimeoutMs,statementTimeoutMs,connectionString:url.toString(),id:connectionId,name:row.display_name||'PostgreSQL source',maxRows:1_000});if(!candidate)postgresConnectors.set(cacheKey,{connector,timeout:statementTimeoutMs,connectTimeout:connectTimeoutMs});if(!candidate)void cached?.connector.close?.().catch(()=>undefined);return connector;
  };
  const availableConnectorSources=()=> (options.testSources??[]).filter(source=>['postgres','sql_server','snowflake','databricks','excel','lake','crm'].includes(source.type));
  app.get('/api/gateways',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const allowed=await withTenant(options.pool,current.tenantId,client=>client.query("SELECT 1 FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='tenant.gateway.manage' AND allowed AND resource_id IS NULL LIMIT 1",[current.tenantId,current.userId]));
    if(!allowed.rowCount)return reply.code(403).send({error:'tenant_admin_required'});
    const gateways=await withTenant(options.pool,current.tenantId,client=>client.query<{gateway_id:string;source_connection_id:string;last_seen_at:Date|null;revoked_at:Date|null}>('SELECT gateway_id,source_connection_id,last_seen_at,revoked_at FROM gateway.clients WHERE tenant_id=$1 ORDER BY created_at DESC',[current.tenantId]));
    return reply.send({gateways:gateways.rows.map(row=>({gatewayId:row.gateway_id,sourceConnectionId:row.source_connection_id,lastSeenAt:row.last_seen_at,revokedAt:row.revoked_at}))});
  });
  app.post<{Params:{gatewayId:string}}>('/api/gateways/:gatewayId/revoke',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.gatewayId))return reply.code(400).send({error:'invalid_gateway_id'});
    const allowed=await withTenant(options.pool,current.tenantId,client=>client.query("SELECT 1 FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='tenant.gateway.manage' AND allowed AND resource_id IS NULL LIMIT 1",[current.tenantId,current.userId]));
    if(!allowed.rowCount)return reply.code(403).send({error:'tenant_admin_required'});
    const revoked=await withTenant(options.pool,current.tenantId,async(client)=>{
      const result=await client.query('UPDATE gateway.clients SET revoked_at=clock_timestamp() WHERE tenant_id=$1 AND gateway_id=$2 AND revoked_at IS NULL RETURNING gateway_id',[current.tenantId,request.params.gatewayId]);
      if(result.rowCount)await client.query("INSERT INTO gateway.events(tenant_id,gateway_id,event_type,safe_status) VALUES($1,$2,'gateway_revoked','revoked')",[current.tenantId,request.params.gatewayId]);return Boolean(result.rowCount);
    });
    if(!revoked)return reply.code(404).send({error:'gateway_not_found'});return reply.send({gatewayId:request.params.gatewayId,status:'revoked'});
  });
  app.addHook('onClose',async()=>{await Promise.all([...postgresConnectors.values()].map(({connector})=>connector.close?.()));});
  const hubAdapters=options.hubAdapters??{
    semantics:{product:'semantics' as const,version:0,capabilities:[],connected:false,listCertifiedMetrics:()=>[],async queryCertifiedMetric(){throw new Error('hub_adapter_disconnected');}},
    dataStudio:{product:'data_studio' as const,version:0,capabilities:[],connected:false,async deliverFlowSpec(){throw new Error('hub_adapter_disconnected');},async lookupFlowSpec(){return null;}},
  };
  const gatewayAuth=async(request: { headers: Record<string, string | string[] | undefined> })=>{
    const header=request.headers.authorization;
    if(typeof header!=='string'||!header.startsWith('Bearer '))return null;
    const credential=header.slice(7);const parts=credential.split('.');
    if(parts.length!==3||!parts[0]||! /^[a-zA-Z0-9_-]{3,128}$/.test(parts[0])||! /^[0-9a-f-]{36}$/i.test(parts[1]!)||! /^[0-9a-f]{64}$/i.test(parts[2]!))return null;
    const [tenantId,gatewayId]=parts;
    try{
      return await withTenant(options.pool,tenantId!,async(client)=>{
        const found=await client.query<{credential_hash:Buffer;source_connection_id:string}>("SELECT c.credential_hash,c.source_connection_id FROM gateway.clients c JOIN registry.connections r ON r.tenant_id=c.tenant_id AND r.connection_id=c.source_connection_id WHERE c.tenant_id=$1 AND c.gateway_id=$2 AND c.revoked_at IS NULL AND r.status='active'",[tenantId,gatewayId]);
        const row=found.rows[0];if(!row)return null;
        const actual=Buffer.from(hashGatewaySecret(credential),'hex');
        if(actual.length!==row.credential_hash.length||!secureEqual(actual.toString('hex'),row.credential_hash.toString('hex')))return null;
        return {tenantId:tenantId!,gatewayId:gatewayId!,sourceConnectionId:row.source_connection_id};
      });
    }catch{return null;}
  };
  app.post('/api/gateways/enrollments',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const sourceConnectionId=String((request.body as {sourceConnectionId?:unknown})?.sourceConnectionId??'');
    if(!/^[0-9a-f-]{36}$/i.test(sourceConnectionId))return reply.code(400).send({error:'invalid_source_connection'});
    const allowed=await withTenant(options.pool,current.tenantId,client=>client.query("SELECT 1 FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='tenant.gateway.manage' AND allowed AND resource_id IS NULL LIMIT 1",[current.tenantId,current.userId]));
    if(!allowed.rowCount)return reply.code(403).send({error:'tenant_admin_required'});
    const enrollment=await createEnrollment({tenantId:current.tenantId});
    const row=await withTenant(options.pool,current.tenantId,async(client)=>{
      const source=await client.query('SELECT 1 FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2 AND status=\'active\'', [current.tenantId,sourceConnectionId]);
      if(!source.rowCount)return null;
      const inserted=await client.query<{enrollment_id:string}>('INSERT INTO gateway.enrollments(tenant_id,source_connection_id,token_hash,expires_at,created_by) VALUES($1,$2,$3,to_timestamp($4/1000.0),$5) RETURNING enrollment_id',[current.tenantId,sourceConnectionId,Buffer.from(enrollment.tokenHash,'hex'),enrollment.expiresAt,current.userId]);
      await client.query("INSERT INTO gateway.events(tenant_id,event_type,safe_status) VALUES($1,'gateway_enrollment_created','created')",[current.tenantId]);return inserted.rows[0];
    });
    if(!row)return reply.code(404).send({error:'connection_not_found'});
    return reply.code(201).send({enrollmentId:row.enrollment_id,token:enrollment.token,expiresAt:new Date(enrollment.expiresAt).toISOString()});
  });
  app.post('/api/gateways/claim',async(request,reply)=>{
    const body=request.body as {tenantId?:unknown;token?:unknown};const tenantId=String(body?.tenantId??'');const token=String(body?.token??'');
    if(!/^[a-zA-Z0-9_-]{3,128}$/.test(tenantId)||!/^[0-9a-f]{64}$/i.test(token))return reply.code(400).send({error:'gateway_claim_invalid'});
    const claimed=await withTenant(options.pool,tenantId,async(client)=>{
      const enrollment=await client.query<{enrollment_id:string;source_connection_id:string;consumed_at:Date|null;expires_at:Date}>('SELECT enrollment_id,source_connection_id,consumed_at,expires_at FROM gateway.enrollments WHERE tenant_id=$1 AND token_hash=$2 FOR UPDATE',[tenantId,Buffer.from(hashGatewaySecret(token),'hex')]);
      const row=enrollment.rows[0];if(!row||row.consumed_at||row.expires_at.getTime()<=Date.now())return null;
      await client.query('UPDATE gateway.enrollments SET consumed_at=clock_timestamp() WHERE tenant_id=$1 AND enrollment_id=$2',[tenantId,row.enrollment_id]);
      const gatewayId=randomUUID();const secret=randomBytes(32).toString('hex');const credential=`${tenantId}.${gatewayId}.${secret}`;
      await client.query('INSERT INTO gateway.clients(tenant_id,gateway_id,source_connection_id,credential_hash) VALUES($1,$2,$3,$4)',[tenantId,gatewayId,row.source_connection_id,Buffer.from(hashGatewaySecret(credential),'hex')]);
      await client.query("INSERT INTO gateway.events(tenant_id,gateway_id,event_type,safe_status) VALUES($1,$2,'gateway_claimed','claimed')",[tenantId,gatewayId]);
      return {gatewayId,credential};
    });
    if(!claimed)return reply.code(401).send({error:'gateway_enrollment_invalid'});return reply.code(201).send(claimed);
  });
  app.post('/api/gateways/requests',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const body=request.body as {gatewayId?:unknown;plan?:unknown};const gatewayId=String(body?.gatewayId??'');
    let validatedPlan;try{validatedPlan=await validateGatewayPlan(body?.plan);}catch{return reply.code(400).send({error:'gateway_plan_rejected'});}
    const sourceId=validatedPlan.scope.source_ids[0]!;
    const queued=await withTenant(options.pool,current.tenantId,async(client)=>{
      const gateway=await client.query<{source_connection_id:string}>("SELECT c.source_connection_id FROM gateway.clients c JOIN registry.connections r ON r.tenant_id=c.tenant_id AND r.connection_id=c.source_connection_id WHERE c.tenant_id=$1 AND c.gateway_id=$2 AND c.revoked_at IS NULL AND r.status='active'",[current.tenantId,gatewayId]);
      if(!gateway.rowCount||gateway.rows[0]!.source_connection_id!==sourceId)return null;
      const entitlement=await client.query("SELECT 1 FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='analytic.read' AND allowed AND (resource_id IS NULL OR resource_id=$3) LIMIT 1",[current.tenantId,current.userId,sourceId]);if(!entitlement.rowCount)return null;
      const result=await client.query<{request_id:string}>('INSERT INTO gateway.requests(tenant_id,gateway_id,source_connection_id,plan) VALUES($1,$2,$3,$4::jsonb) RETURNING request_id',[current.tenantId,gatewayId,sourceId,JSON.stringify(validatedPlan)]);return result.rows[0];
    });
    if(!queued)return reply.code(403).send({error:'gateway_source_not_authorized'});return reply.code(202).send({requestId:queued.request_id,state:'queued'});
  });
  app.post('/api/gateways/poll',async(request,reply)=>{
    const gateway=await gatewayAuth(request);if(!gateway)return reply.code(401).send({error:'gateway_credential_invalid'});
    const claimed=await withTenant(options.pool,gateway.tenantId,async(client)=>{
      await client.query('UPDATE gateway.clients SET last_seen_at=clock_timestamp() WHERE tenant_id=$1 AND gateway_id=$2',[gateway.tenantId,gateway.gatewayId]);
      const expired=await client.query<{request_id:string;gateway_id:string}>("UPDATE gateway.requests SET state='expired',safe_failure_code='lease_attempts_exhausted',updated_at=clock_timestamp() WHERE tenant_id=$1 AND gateway_id=$2 AND state='leased' AND lease_expires_at<clock_timestamp() AND attempts>=5 RETURNING request_id,gateway_id",[gateway.tenantId,gateway.gatewayId]);
      for(const row of expired.rows)await client.query("INSERT INTO gateway.events(tenant_id,gateway_id,request_id,event_type,safe_status) VALUES($1,$2,$3,'gateway_request_expired','attempt_limit')",[gateway.tenantId,row.gateway_id,row.request_id]);
      const next=await client.query<{request_id:string;plan:unknown;attempts:number}>('SELECT request_id,plan,attempts FROM gateway.requests WHERE tenant_id=$1 AND gateway_id=$2 AND (state=\'queued\' OR (state=\'leased\' AND lease_expires_at<clock_timestamp())) ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1',[gateway.tenantId,gateway.gatewayId]);
      const row=next.rows[0];if(!row)return null;const lease=randomUUID();
      await client.query("UPDATE gateway.requests SET state='leased',lease_token=$3,lease_expires_at=clock_timestamp()+interval '2 minutes',attempts=attempts+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND request_id=$2",[gateway.tenantId,row.request_id,lease]);
      await client.query("INSERT INTO gateway.events(tenant_id,gateway_id,request_id,event_type,safe_status) VALUES($1,$2,$3,'gateway_request_claimed','leased')",[gateway.tenantId,gateway.gatewayId,row.request_id]);return {requestId:row.request_id,plan:row.plan,fencingToken:lease,attempt:row.attempts+1};
    });
    return reply.send({request:claimed});
  });
  app.post<{Params:{requestId:string}}>('/api/gateways/results/:requestId',async(request,reply)=>{
    const gateway=await gatewayAuth(request);if(!gateway)return reply.code(401).send({error:'gateway_credential_invalid'});
    let result;try{result=validateGatewayResult(request.body);}catch{return reply.code(400).send({error:'gateway_result_invalid'});}
    if(result.requestId!==request.params.requestId)return reply.code(400).send({error:'gateway_result_invalid'});
    const stableResult={requestId:result.requestId,fencingToken:result.fencingToken,aggregates:result.aggregates.map(item=>item.unit===undefined?{metric:item.metric,value:item.value}:{metric:item.metric,value:item.value,unit:item.unit})};
    const hash=Buffer.from(createHash('sha256').update(JSON.stringify(stableResult)).digest('hex'),'hex');
    const outcome=await withTenant(options.pool,gateway.tenantId,async(client)=>{
      const current=await client.query<{state:string;lease_token:string|null;result_hash:Buffer|null}>('SELECT state,lease_token,result_hash FROM gateway.requests WHERE tenant_id=$1 AND request_id=$2 AND gateway_id=$3 FOR UPDATE',[gateway.tenantId,request.params.requestId,gateway.gatewayId]);const row=current.rows[0];if(!row)return 'missing';
      if(row.state==='completed'&&row.result_hash?.equals(hash))return 'replayed';if(row.state!=='leased'||row.lease_token!==result.fencingToken)return 'stale';
      await client.query("UPDATE gateway.requests SET state='completed',result=$4::jsonb,result_hash=$5,updated_at=clock_timestamp() WHERE tenant_id=$1 AND request_id=$2 AND lease_token=$3",[gateway.tenantId,request.params.requestId,result.fencingToken,JSON.stringify(result),hash]);
      await client.query("INSERT INTO gateway.events(tenant_id,gateway_id,request_id,event_type,safe_status) VALUES($1,$2,$3,'gateway_request_completed','completed')",[gateway.tenantId,gateway.gatewayId,request.params.requestId]);return 'completed';
    });
    if(outcome==='missing')return reply.code(404).send({error:'gateway_request_not_found'});if(outcome==='stale')return reply.code(409).send({error:'gateway_lease_stale'});return reply.send({status:outcome});
  });
  app.addContentTypeParser('application/octet-stream',{parseAs:'buffer'},(_request,payload,done)=>done(null,payload));
  app.get('/api/health',async()=>({status:'ok'}));
  app.get('/api/flowspecs',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>client.query(
      `SELECT f.flowspec_id AS "flowspecId",f.owner_id AS "ownerId",f.latest_version AS "latestVersion",v.subject_hash AS "subjectHash",a.status AS "approvalStatus",a.expires_at AS "expiresAt"
       FROM hub.flowspecs f LEFT JOIN hub.flowspec_versions v ON v.tenant_id=f.tenant_id AND v.flowspec_id=f.flowspec_id AND v.version=f.latest_version
       LEFT JOIN hub.flowspec_approvals a ON a.tenant_id=v.tenant_id AND a.flowspec_id=v.flowspec_id AND a.version=v.version AND a.subject_hash=v.subject_hash
       WHERE f.tenant_id=$1 ORDER BY f.created_at DESC`,[current.tenantId]));
    return reply.send({flowspecs:result.rows});
  });
  app.post('/api/flowspecs',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const parsed=FlowSpecSchema.safeParse(request.body);if(!parsed.success)return reply.code(400).send({error:'invalid_flowspec',details:parsed.error.issues.map(({path,message})=>({path,message}))});
    const flowspecId=randomUUID();const payload=parsed.data;const subjectHash=createHash('sha256').update(JSON.stringify(payload)).digest('hex');const sourceSnapshotHash=createHash('sha256').update(JSON.stringify([...payload.sourceSnapshotIds].sort())).digest('hex');
    await withTenant(options.pool,current.tenantId,async(client)=>{
      await client.query('INSERT INTO hub.flowspecs(tenant_id,flowspec_id,owner_id,latest_version) VALUES($1,$2,$3,1)',[current.tenantId,flowspecId,current.userId]);
      await client.query(`INSERT INTO hub.flowspec_versions(tenant_id,flowspec_id,version,payload,subject_hash,source_snapshot_ids,policy_version,created_by)
        VALUES($1,$2,1,$3::jsonb,$4,$5::jsonb,'phase4-v1',$6)`,[current.tenantId,flowspecId,JSON.stringify(payload),subjectHash,JSON.stringify(payload.sourceSnapshotIds),current.userId]);
      await client.query(`INSERT INTO hub.flowspec_approvals(tenant_id,flowspec_id,version,subject_hash,source_snapshot_hash,policy_version,requested_by,status,expires_at)
        VALUES($1,$2,1,$3,$4,'phase4-v1',$5,'pending',clock_timestamp()+interval '7 days')`,[current.tenantId,flowspecId,subjectHash,sourceSnapshotHash,current.userId]);
    });
    return reply.code(201).send({flowspecId,version:1,subjectHash,status:'pending_approval'});
  });
  app.get<{Params:{id:string}}>('/api/flowspecs/:id',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>client.query(
      `SELECT f.flowspec_id AS "flowspecId",f.owner_id AS "ownerId",v.version,v.payload,v.subject_hash AS "subjectHash",v.source_snapshot_ids AS "sourceSnapshotIds",v.policy_version AS "policyVersion",a.status AS "approvalStatus",a.approved_by AS "approvedBy",a.expires_at AS "expiresAt",h.handoff_id AS "handoffId",h.status AS "handoffStatus",h.receiver_ref AS "receiverRef"
       FROM hub.flowspecs f JOIN hub.flowspec_versions v USING(tenant_id,flowspec_id) LEFT JOIN hub.flowspec_approvals a USING(tenant_id,flowspec_id,version,subject_hash)
       LEFT JOIN LATERAL (SELECT handoff_id,status,receiver_ref FROM hub.handoffs WHERE tenant_id=v.tenant_id AND flowspec_id=v.flowspec_id AND version=v.version ORDER BY created_at DESC LIMIT 1) h ON true
       WHERE f.tenant_id=$1 AND f.flowspec_id=$2 ORDER BY v.version`,[current.tenantId,request.params.id]));
    if(!result.rowCount)return reply.code(404).send({error:'flowspec_not_found'});return reply.send({versions:result.rows});
  });
  app.post<{Params:{id:string}}>('/api/flowspecs/:id/versions',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const parsed=FlowSpecSchema.safeParse(request.body);if(!parsed.success)return reply.code(400).send({error:'invalid_flowspec'});
    const payload=parsed.data;const subjectHash=createHash('sha256').update(JSON.stringify(payload)).digest('hex');const sourceSnapshotHash=createHash('sha256').update(JSON.stringify([...payload.sourceSnapshotIds].sort())).digest('hex');
    const created=await withTenant(options.pool,current.tenantId,async(client)=>{
      const owner=await client.query<{owner_id:string;latest_version:number}>('SELECT owner_id,latest_version FROM hub.flowspecs WHERE tenant_id=$1 AND flowspec_id=$2 FOR UPDATE',[current.tenantId,request.params.id]);
      const row=owner.rows[0];if(!row)return {status:'missing' as const};if(row.owner_id!==current.userId)return {status:'forbidden' as const};
      const version=row.latest_version+1;
      await client.query('INSERT INTO hub.flowspec_versions(tenant_id,flowspec_id,version,payload,subject_hash,source_snapshot_ids,policy_version,created_by) VALUES($1,$2,$3,$4::jsonb,$5,$6::jsonb,\'phase4-v1\',$7)',[current.tenantId,request.params.id,version,JSON.stringify(payload),subjectHash,JSON.stringify(payload.sourceSnapshotIds),current.userId]);
      await client.query('UPDATE hub.flowspecs SET latest_version=$3 WHERE tenant_id=$1 AND flowspec_id=$2',[current.tenantId,request.params.id,version]);
      await client.query(`INSERT INTO hub.flowspec_approvals(tenant_id,flowspec_id,version,subject_hash,source_snapshot_hash,policy_version,requested_by,status,expires_at) VALUES($1,$2,$3,$4,$5,'phase4-v1',$6,'pending',clock_timestamp()+interval '7 days')`,[current.tenantId,request.params.id,version,subjectHash,sourceSnapshotHash,current.userId]);
      return {status:'created' as const,version};
    });
    if(created.status==='missing')return reply.code(404).send({error:'flowspec_not_found'});if(created.status==='forbidden')return reply.code(403).send({error:'flowspec_owner_required'});
    return reply.code(201).send({flowspecId:request.params.id,version:created.version,subjectHash,status:'pending_approval'});
  });
  app.post<{Params:{id:string}}>('/api/flowspecs/:id/approve',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const version=Number((request.body as {version?:unknown})?.version);if(!Number.isInteger(version)||version<1)return reply.code(400).send({error:'invalid_version'});
    const outcome=await withTenant(options.pool,current.tenantId,async(client)=>{
      const result=await client.query<{requested_by:string;expires_at:Date;status:string}>('SELECT requested_by,expires_at,status FROM hub.flowspec_approvals WHERE tenant_id=$1 AND flowspec_id=$2 AND version=$3 FOR UPDATE',[current.tenantId,request.params.id,version]);
      const approval=result.rows[0];if(!approval)return 'missing';if(approval.requested_by===current.userId)return 'self_approval';if(approval.status!=='pending'||approval.expires_at.getTime()<=Date.now())return 'not_pending';
      const approved=await client.query<{approval_id:string;subject_hash:string}>('UPDATE hub.flowspec_approvals SET approved_by=$4,status=\'approved\',decided_at=clock_timestamp() WHERE tenant_id=$1 AND flowspec_id=$2 AND version=$3 RETURNING approval_id,subject_hash',[current.tenantId,request.params.id,version,current.userId]);
      const key=createHash('sha256').update(`${current.tenantId}:${request.params.id}:${version}:${approved.rows[0]!.subject_hash}`).digest('hex');
      await client.query(`INSERT INTO hub.handoff_grants(tenant_id,approval_id,flowspec_id,version,subject_hash,expires_at,idempotency_key)
        SELECT tenant_id,approval_id,flowspec_id,version,subject_hash,expires_at,$4 FROM hub.flowspec_approvals WHERE tenant_id=$1 AND approval_id=$2 AND flowspec_id=$3`,[current.tenantId,approved.rows[0]!.approval_id,request.params.id,key]);return 'approved';
    });
    if(outcome==='missing')return reply.code(404).send({error:'approval_not_found'});if(outcome==='self_approval')return reply.code(403).send({error:'second_member_required'});if(outcome!=='approved')return reply.code(409).send({error:'approval_not_pending'});return reply.send({flowspecId:request.params.id,version,status:'approved'});
  });
  app.post<{Params:{id:string}}>('/api/flowspecs/:id/handoff',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const studio=await withTenant(options.pool,current.tenantId,(client)=>client.query<{connected:boolean}>("SELECT connected FROM hub.adapters WHERE tenant_id=$1 AND product='data_studio'",[current.tenantId]));
    if(!studio.rows[0]?.connected||!hubAdapters.dataStudio.connected)return reply.code(503).send({error:'hub_adapter_disconnected'});
    const version=Number((request.body as {version?:unknown})?.version);if(!Number.isInteger(version)||version<1)return reply.code(400).send({error:'invalid_version'});
    const delivery=await withTenant(options.pool,current.tenantId,async(client)=>{
      const findExisting=async()=>{
        const existing=await client.query<{handoff_id:string;idempotency_key:string;payload_hash:string;status:string;receiver_ref:string|null}>('SELECT handoff_id,idempotency_key,payload_hash,status,receiver_ref FROM hub.handoffs WHERE tenant_id=$1 AND flowspec_id=$2 AND version=$3',[current.tenantId,request.params.id,version]);
        return existing.rows[0]?{kind:'existing' as const,row:existing.rows[0],...(existing.rows[0].status==='pending'||existing.rows[0].status==='unknown'?{delivery:{flowspecId:request.params.id,version,payloadHash:existing.rows[0].payload_hash}}:{})}:null;
      };
      const before=await findExisting();if(before)return before;
      const approved=await client.query<{payload:Record<string,unknown>;subject_hash:string;grant_id:string;idempotency_key:string;expires_at:Date;consumed_at:Date|null}>(
        `SELECT v.payload,v.subject_hash,g.grant_id,g.idempotency_key,g.expires_at,g.consumed_at FROM hub.flowspec_versions v
         JOIN hub.flowspec_approvals a USING(tenant_id,flowspec_id,version,subject_hash) JOIN hub.handoff_grants g USING(tenant_id,approval_id,flowspec_id,version,subject_hash)
         WHERE v.tenant_id=$1 AND v.flowspec_id=$2 AND v.version=$3 AND a.status='approved' AND a.expires_at>clock_timestamp() FOR UPDATE OF g`,[current.tenantId,request.params.id,version]);
      const row=approved.rows[0];if(!row)return {kind:'no_grant' as const};
      // A concurrent request may have consumed the grant while this one waited for the grant lock. Its handoff was
      // committed with the grant, so this later statement sees it: return that handoff instead of refusing (K4).
      if(row.consumed_at)return (await findExisting())??{kind:'consumed' as const};
      if(row.expires_at.getTime()<=Date.now())return {kind:'expired' as const};
      const runId=randomUUID();await client.query("INSERT INTO runs.runs(tenant_id,run_id,principal_id,state) VALUES($1,$2,$3,'RUNNING')",[current.tenantId,runId,current.userId]);
      const decision=await client.query<{decision_id:string}>("INSERT INTO runs.authz_decisions(tenant_id,run_id,principal_id,capability_id,outcome,policy_version,reasons) VALUES($1,$2,$3,'flowspec.handoff','allow','phase4-v1','[\"approved_single_use_grant\"]') RETURNING decision_id",[current.tenantId,runId,current.userId]);
      const payloadHash=createHash('sha256').update(JSON.stringify(row.payload)).digest('hex');
      const outbox=await client.query<{message_id:string}>("INSERT INTO runs.outbox(tenant_id,run_id,destination,payload) VALUES($1,$2,'data_studio',$3::jsonb) RETURNING message_id",[current.tenantId,runId,JSON.stringify({flowspecId:request.params.id,version,payloadHash})]);
      const handoff=await client.query<{handoff_id:string}>('INSERT INTO hub.handoffs(tenant_id,grant_id,flowspec_id,version,run_id,outbox_message_id,idempotency_key,payload_hash,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,\'pending\') RETURNING handoff_id',[current.tenantId,row.grant_id,request.params.id,version,runId,outbox.rows[0]!.message_id,row.idempotency_key,payloadHash]);
      await client.query('UPDATE hub.handoff_grants SET consumed_at=clock_timestamp() WHERE tenant_id=$1 AND grant_id=$2',[current.tenantId,row.grant_id]);
      await client.query("INSERT INTO runs.events(tenant_id,run_id,sequence,event_type,decision_id,safe_payload) VALUES($1,$2,1,'handoff_intent_created',$3,$4::jsonb)",[current.tenantId,runId,decision.rows[0]!.decision_id,JSON.stringify({flowspec_id:request.params.id,version,status:'pending',payload_hash:payloadHash})]);
      return {kind:'created' as const,row:{handoff_id:handoff.rows[0]!.handoff_id,idempotency_key:row.idempotency_key,payload_hash:payloadHash,status:'pending',receiver_ref:null},delivery:{flowspecId:request.params.id,version,payloadHash}};
    });
    if(delivery.kind==='no_grant')return reply.code(403).send({error:'approved_unexpired_grant_required'});if(delivery.kind==='expired')return reply.code(409).send({error:'handoff_grant_expired'});if(delivery.kind==='consumed')return reply.code(409).send({error:'handoff_grant_consumed'});
    const row=delivery.row;
    if(row.status==='confirmed'||row.status==='reconciled')return reply.send({handoffId:row.handoff_id,status:row.status,accepted:true,receiverRef:row.receiver_ref});
    const lookup=await hubAdapters.dataStudio.lookupFlowSpec(row.idempotency_key) as {status?:string;receiverRef?:string}|null;
    let receipt=lookup;
    if(!receipt&&delivery.kind==='created')receipt=await hubAdapters.dataStudio.deliverFlowSpec(row.idempotency_key,delivery.delivery) as {status?:string;receiverRef?:string};
    if(!receipt&&delivery.kind==='existing'&&delivery.delivery)receipt=await hubAdapters.dataStudio.deliverFlowSpec(row.idempotency_key,delivery.delivery) as {status?:string;receiverRef?:string};
    if(!receipt)return reply.code(202).send({handoffId:row.handoff_id,status:'unknown',accepted:false});
    if(receipt.status!=='accepted')return reply.code(202).send({handoffId:row.handoff_id,status:'unknown',accepted:false});
    await withTenant(options.pool,current.tenantId,async(client)=>{
      const confirmed=await client.query<{run_id:string|null}>('UPDATE hub.handoffs SET status=\'confirmed\',receiver_ref=$3,confirmed_at=clock_timestamp() WHERE tenant_id=$1 AND handoff_id=$2 AND status IN (\'pending\',\'unknown\') RETURNING run_id',[current.tenantId,row.handoff_id,receipt!.receiverRef]);
      if(confirmed.rows[0]?.run_id){const run=await client.query<{state_version:number}>("UPDATE runs.runs SET state='COMPLETED',state_version=state_version+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND run_id=$2 RETURNING state_version",[current.tenantId,confirmed.rows[0].run_id]);const decision=await client.query<{decision_id:string}>('SELECT decision_id FROM runs.authz_decisions WHERE tenant_id=$1 AND run_id=$2 ORDER BY created_at DESC LIMIT 1',[current.tenantId,confirmed.rows[0].run_id]);await client.query("INSERT INTO runs.events(tenant_id,run_id,sequence,event_type,decision_id,safe_payload) VALUES($1,$2,2,'run_terminal',$3,$4::jsonb)",[current.tenantId,confirmed.rows[0].run_id,decision.rows[0]!.decision_id,JSON.stringify({state:'COMPLETED',state_version:run.rows[0]!.state_version,receiver_status:'confirmed'})]);}
      await client.query("UPDATE runs.outbox SET sent_at=clock_timestamp() WHERE tenant_id=$1 AND message_id=(SELECT outbox_message_id FROM hub.handoffs WHERE tenant_id=$1 AND handoff_id=$2)",[current.tenantId,row.handoff_id]);
    });
    return reply.send({handoffId:row.handoff_id,status:'confirmed',accepted:true,receiverRef:receipt.receiverRef});
  });
  app.get<{Params:{id:string;handoffId:string}}>('/api/flowspecs/:id/handoff/:handoffId',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const found=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{handoff_id:string;idempotency_key:string;payload_hash:string;status:string;receiver_ref:string|null}>('SELECT handoff_id,idempotency_key,payload_hash,status,receiver_ref FROM hub.handoffs WHERE tenant_id=$1 AND flowspec_id=$2 AND handoff_id=$3',[current.tenantId,request.params.id,request.params.handoffId]));
    const row=found.rows[0];if(!row)return reply.code(404).send({error:'handoff_not_found'});if(row.status==='confirmed'||row.status==='reconciled')return reply.send({handoffId:row.handoff_id,status:row.status,accepted:true,receiverRef:row.receiver_ref});
    const receipt=await hubAdapters.dataStudio.lookupFlowSpec(row.idempotency_key) as {status?:string;receiverRef?:string}|null;
    if(receipt?.status==='accepted'){await withTenant(options.pool,current.tenantId,async(client)=>{const reconciled=await client.query<{run_id:string|null}>('UPDATE hub.handoffs SET status=\'reconciled\',receiver_ref=$3,confirmed_at=clock_timestamp() WHERE tenant_id=$1 AND handoff_id=$2 AND status IN (\'pending\',\'unknown\') RETURNING run_id',[current.tenantId,row.handoff_id,receipt.receiverRef]);if(reconciled.rows[0]?.run_id){const run=await client.query<{state_version:number}>("UPDATE runs.runs SET state='COMPLETED',state_version=state_version+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND run_id=$2 RETURNING state_version",[current.tenantId,reconciled.rows[0].run_id]);const decision=await client.query<{decision_id:string}>('SELECT decision_id FROM runs.authz_decisions WHERE tenant_id=$1 AND run_id=$2 ORDER BY created_at DESC LIMIT 1',[current.tenantId,reconciled.rows[0].run_id]);await client.query("INSERT INTO runs.events(tenant_id,run_id,sequence,event_type,decision_id,safe_payload) VALUES($1,$2,2,'run_terminal',$3,$4::jsonb)",[current.tenantId,reconciled.rows[0].run_id,decision.rows[0]!.decision_id,JSON.stringify({state:'COMPLETED',state_version:run.rows[0]!.state_version,receiver_status:'reconciled'})]);}});return reply.send({handoffId:row.handoff_id,status:'reconciled',accepted:true,receiverRef:receipt.receiverRef});}
    await withTenant(options.pool,current.tenantId,(client)=>client.query("UPDATE hub.handoffs SET status='unknown' WHERE tenant_id=$1 AND handoff_id=$2 AND status='pending'",[current.tenantId,row.handoff_id]));return reply.code(202).send({handoffId:row.handoff_id,status:'unknown',accepted:false});
  });
  app.get('/api/hub/adapters',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const adapters=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{product:string;connected:boolean;version:number;capabilities:string[];updated_at:Date}>(
      `SELECT a.product,a.connected,a.current_version AS version,v.capabilities,a.updated_at FROM hub.adapters a JOIN hub.adapter_versions v ON v.tenant_id=a.tenant_id AND v.product=a.product AND v.version=a.current_version WHERE a.tenant_id=$1 ORDER BY a.product`,[current.tenantId]));
    return reply.send({adapters:adapters.rows.map(({updated_at,...adapter})=>({...adapter,updatedAt:updated_at.toISOString()}))});
  });
  app.post<{Params:{product:string}}>('/api/hub/adapters/:product/connect',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!['data_studio','semantics'].includes(request.params.product))return reply.code(404).send({error:'hub_adapter_not_found'});
    const changed=await withTenant(options.pool,current.tenantId,async(client)=>client.query('UPDATE hub.adapters SET connected=true,updated_at=clock_timestamp() WHERE tenant_id=$1 AND product=$2 RETURNING product,connected,current_version AS version',[current.tenantId,request.params.product]));
    if(!changed.rowCount)return reply.code(404).send({error:'hub_adapter_not_found'});return reply.send({adapter:changed.rows[0]});
  });
  app.post<{Params:{product:string}}>('/api/hub/adapters/:product/disconnect',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!['data_studio','semantics'].includes(request.params.product))return reply.code(404).send({error:'hub_adapter_not_found'});
    const changed=await withTenant(options.pool,current.tenantId,async(client)=>client.query('UPDATE hub.adapters SET connected=false,updated_at=clock_timestamp() WHERE tenant_id=$1 AND product=$2 RETURNING product,connected,current_version AS version',[current.tenantId,request.params.product]));
    if(!changed.rowCount)return reply.code(404).send({error:'hub_adapter_not_found'});return reply.send({adapter:changed.rows[0]});
  });
  app.get('/api/semantics/metrics',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{metric_id:string;name:string;description:string;dimensions:string[];unit:string;certified:boolean;adapter_version:number}>(
      `SELECT m.metric_id,m.name,m.description,m.dimensions,m.unit,m.certified,m.adapter_version FROM hub.certified_metrics m
       JOIN hub.adapters a ON a.tenant_id=m.tenant_id AND a.product=m.adapter_product AND a.connected AND a.current_version=m.adapter_version
       WHERE m.tenant_id=$1 ORDER BY m.name`,[current.tenantId]));
    return reply.send({metrics:result.rows.map((metric)=>({metricId:metric.metric_id,name:metric.name,description:metric.description,dimensions:metric.dimensions,unit:metric.unit,certified:metric.certified,adapterVersion:metric.adapter_version}))});
  });
  app.post<{Params:{metricId:string}}>('/api/semantics/metrics/:metricId/query',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[a-z][a-z0-9_]{0,99}$/.test(request.params.metricId))return reply.code(400).send({error:'invalid_metric_id'});
    const metric=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{metric_id:string;adapter_id:string;adapter_version:number;name:string;unit:string;source_asset:string;adapter_connected:boolean;adapter_current_version:number}>(
      `SELECT m.metric_id,a.adapter_id,m.adapter_version,m.name,m.unit,m.source_asset,a.connected AS adapter_connected,a.current_version AS adapter_current_version
       FROM hub.certified_metrics m JOIN hub.adapters a ON a.tenant_id=m.tenant_id AND a.product=m.adapter_product
       WHERE m.tenant_id=$1 AND m.metric_id=$2 AND m.certified`,[current.tenantId,request.params.metricId]));
    const selected=metric.rows[0];if(!selected)return reply.code(404).send({error:'certified_metric_not_found'});
    if(!selected.adapter_connected||!hubAdapters.semantics.connected)return reply.code(503).send({error:'hub_adapter_disconnected'});
    if(selected.adapter_current_version!==selected.adapter_version||selected.adapter_current_version!==hubAdapters.semantics.version)return reply.code(409).send({error:'semantic_adapter_version_changed'});
    const decision=await authorise(options.pool,{principal:{tenant_id:current.tenantId,principal_id:current.userId,kind:'user',roles:[],groups:[],attributes:{}},capability_id:'semantics.metric.read',resources:[selected.metric_id],purpose:'certified_metric_query',environment:'production'});
    if(decision.outcome!=='allow')return reply.code(403).send({error:'metric_not_authorized'});
    let answerResult;
    try{answerResult=await hubAdapters.semantics.queryCertifiedMetric(selected.metric_id);}
    catch(error){if(error instanceof Error&&error.message==='hub_adapter_disconnected')return reply.code(503).send({error:error.message});if(error instanceof Error&&error.message==='unknown_certified_metric')return reply.code(404).send({error:'certified_metric_not_found'});throw error;}
    const runId=randomUUID();const claimId=randomUUID();const evidenceId=randomUUID();
    const evidence=EvidenceRefSchema.parse({evidence_id:evidenceId,kind:'api_call',source_id:selected.adapter_id,asset_ids:[],locator:`hub://semantics/metrics/${selected.metric_id}`,content_hash:answerResult.evidence.contentHash,captured_at:new Date().toISOString(),collector_version:`semantics-v${answerResult.adapterVersion}`,redacted_summary:`Certified metric ${selected.metric_id} returned by Semantics`});
    const claim=ClaimSchema.parse({claim_id:claimId,kind:'metric',statement:`Certified metric ${answerResult.name}: ${answerResult.value} ${answerResult.unit}`,evidence_ids:[evidence.evidence_id]});
    const answer={metric:answerResult.metricId,bySource:[{sourceId:selected.adapter_id,connectorType:'semantics',value:answerResult.value}],claims:[claim],evidence:[evidence],trust:{groupCount:1,sourceCount:1,joins:['group']},metricDefinition:{name:answerResult.name,unit:answerResult.unit,certified:answerResult.certified,adapter:'semantics',adapterVersion:answerResult.adapterVersion}};
    try{
      const committed=await withTenant(options.pool,current.tenantId,async(client)=>{
        const currentMetric=await client.query<{connected:boolean;current_version:number;adapter_version:number;entitled:boolean;capability_enabled:boolean}>(
          `SELECT a.connected,a.current_version,m.adapter_version,
             EXISTS(SELECT 1 FROM core.entitlements e WHERE e.tenant_id=$1 AND e.principal_id=$2 AND e.capability_id='semantics.metric.read' AND e.allowed AND (e.resource_id IS NULL OR e.resource_id=m.metric_id)) AS entitled,
             EXISTS(SELECT 1 FROM registry.capabilities c WHERE c.tenant_id=$1 AND c.capability_id='semantics.metric.read' AND c.effect_class='READ' AND c.enabled AND c.active_version=1) AS capability_enabled
           FROM hub.certified_metrics m JOIN hub.adapters a ON a.tenant_id=m.tenant_id AND a.product=m.adapter_product WHERE m.tenant_id=$1 AND m.metric_id=$3 FOR SHARE OF a,m`,[current.tenantId,current.userId,selected.metric_id]);
        const row=currentMetric.rows[0];if(!row||!row.connected||row.current_version!==row.adapter_version)throw new Error('semantic_adapter_version_changed');
        if(!row.capability_enabled||!row.entitled){
          await client.query(`INSERT INTO runs.authz_decisions(tenant_id,principal_id,capability_id,outcome,policy_version,reasons)
            VALUES($1,$2,'semantics.metric.read','deny','phase4-v1','["authorization_revoked_before_execution"]')`,[current.tenantId,current.userId]);
          return false;
        }
        await client.query(`INSERT INTO runs.runs(tenant_id,run_id,principal_id,state) VALUES($1,$2,$3,'CREATED')`,[current.tenantId,runId,current.userId]);
        const authz=await client.query<{decision_id:string}>(`INSERT INTO runs.authz_decisions(tenant_id,run_id,principal_id,capability_id,outcome,policy_version,reasons)
          VALUES($1,$2,$3,'semantics.metric.read','allow','phase4-v1','["certified_metric_entitled"]') RETURNING decision_id`,[current.tenantId,runId,current.userId]);
        let sequence=0;
        const event=async(type:string,payload:Record<string,unknown>,decisionId?:string)=>{
          sequence+=1;await client.query(`INSERT INTO runs.events(tenant_id,run_id,sequence,event_type,decision_id,safe_payload) VALUES($1,$2,$3,$4,$5,$6::jsonb)`,[current.tenantId,runId,sequence,type,decisionId??authz.rows[0]!.decision_id,JSON.stringify(payload)]);
        };
        await event('run_created',{state:'CREATED',state_version:0});
        for(const [state,type] of [['PLANNING','run_state_changed'],['PLAN_VALIDATED','plan_validated'],['RUNNING','run_state_changed']] as const){
          const next=await client.query<{state_version:number}>(`UPDATE runs.runs SET state=$3,state_version=state_version+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND run_id=$2 RETURNING state_version`,[current.tenantId,runId,state]);
          await event(type,{state,state_version:next.rows[0]!.state_version,count:1,capability_id:'semantics.metric.read',capability_version:1});
        }
        await client.query(`INSERT INTO hub.metric_results(tenant_id,run_id,metric_id,adapter_version,result_value,unit,evidence_metadata)
          VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`,[current.tenantId,runId,selected.metric_id,answerResult.adapterVersion,answerResult.value,answerResult.unit,JSON.stringify(evidence)]);
        await client.query(`INSERT INTO runs.analytic_answers(tenant_id,run_id,status,answer) VALUES($1,$2,'COMPLETED',$3::jsonb)`,[current.tenantId,runId,JSON.stringify(answer)]);
        await event('evidence_added',{result_ref:`hub://semantics/${runId}/${selected.metric_id}`,result_classification:'AGGREGATE',capability_id:'semantics.metric.read',capability_version:1});
        for(const state of ['FINALISING','COMPLETED'] as const){
          const next=await client.query<{state_version:number}>(`UPDATE runs.runs SET state=$3,state_version=state_version+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND run_id=$2 RETURNING state_version`,[current.tenantId,runId,state]);
          await event(state==='COMPLETED'?'run_terminal':'run_state_changed',{state,state_version:next.rows[0]!.state_version});
        }
        return true;
      });
      if(!committed)return reply.code(403).send({error:'metric_not_authorized'});
    }catch(error){const code=error instanceof Error?error.message:'certified_metric_query_failed';if(code==='metric_not_authorized')return reply.code(403).send({error:code});if(code==='semantic_adapter_version_changed')return reply.code(409).send({error:code});throw error;}
    return reply.code(201).send({runId,state:'COMPLETED',trustRoute:'certified_metric',answer});
  });
  app.get('/api/metadata/sources',async(request,reply)=>{
    if(!await authenticatedSession(request))return reply.code(401).send({error:'unauthorized'});
    return reply.send({sources:(options.testSources??[]).filter(source=>['dbt','tableau','power_bi'].includes(source.type))});
  });
  app.post<{Body:{sourceId?:string}}>('/api/metadata/connections',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const source=(options.testSources??[]).find((item)=>['dbt','tableau','power_bi'].includes(item.type)&&item.id===request.body?.sourceId);if(!source)return reply.code(400).send({error:'metadata_source_not_found'});
    const connection=await withTenant(options.pool,current.tenantId,async(client)=>{
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify([current.tenantId,source.id])]);
      const existing=await client.query<{connection_id:string;status:'draft'|'active'}>(
        `SELECT connection_id,status FROM registry.connections WHERE tenant_id=$1 AND connector_type=$2 AND source_ref=$3 AND status IN ('active','draft')
         ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END,created_at DESC LIMIT 1 FOR UPDATE`,
        [current.tenantId,source.type,source.id]);
      if(existing.rows[0])return existing.rows[0];
      const created=await client.query<{connection_id:string;status:'draft'}>(
        `INSERT INTO registry.connections(tenant_id,connector_type,status,source_ref) VALUES($1,$2,'draft',$3) RETURNING connection_id,status`,
        [current.tenantId,source.type,source.id]);
      return created.rows[0]!;
    });
    return reply.code(201).send({connectionId:connection.connection_id,connectorType:source.type,status:connection.status});
  });
  app.post<{Params:{connectionId:string}}>('/api/metadata/connections/:connectionId/activate',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const draft=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{source_ref:string|null;connector_type:string;status:string}>(
      'SELECT source_ref,connector_type,status FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2',[current.tenantId,request.params.connectionId]));
    const row=draft.rows[0];if(!row||!row.source_ref)return reply.code(404).send({error:'metadata_connection_not_found'});
    const valid=(options.testSources??[]).some(source=>source.id===row.source_ref&&source.type===row.connector_type);
    if(!valid)return reply.code(400).send({error:'metadata_connection_mismatch'});
    if(row.status==='active')return reply.send({connectionId:request.params.connectionId,status:'active',connectorType:row.connector_type});
    if(row.status!=='draft')return reply.code(404).send({error:'metadata_connection_not_found'});
    const connection=await activateConnection(options.pool,{tenantId:current.tenantId,principalId:current.userId,connectorType:row.connector_type as ConnectorType,connectionId:request.params.connectionId,sourceRef:row.source_ref});
    return reply.send({connectionId:connection.connectionId,status:'active',connectorType:row.connector_type});
  });
  app.post<{Params:{connectionId:string};Body:{manifest?:unknown;sourceConnectionId?:string}}>('/api/metadata/import/:connectionId',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(request.body?.manifest&&typeof request.body.sourceConnectionId==='string'){
      try{return reply.send(await importDbtManifest(options.pool,{tenantId:current.tenantId,connectionId:request.params.connectionId,sourceConnectionId:request.body.sourceConnectionId,manifest:request.body.manifest}));}
      catch(error){const code=error instanceof Error?error.message:'dbt_manifest_import_failed';if(code==='invalid_dbt_manifest')return reply.code(400).send({error:code});if(code==='dbt_connection_not_found')return reply.code(404).send({error:code});throw error;}
    }
    return reply.code(400).send({error:'metadata_file_required'});
  });
  app.get<{Querystring:{assetId?:string;direction?:'upstream'|'downstream'|'both';asOf?:string}}>('/api/lineage',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const {assetId,direction='both',asOf}=request.query;
    if(!assetId||!['upstream','downstream','both'].includes(direction)|| (asOf!==undefined&&!Number.isFinite(Date.parse(asOf))))return reply.code(400).send({error:'invalid_lineage_query'});
    return reply.send(await queryLineage(options.pool,{tenantId:current.tenantId,assetId,direction,...(asOf?{asOf:new Date(asOf)}:{})}));
  });
  // Every ID trace is a run of the tenant's ID trace agent (decision 52), logged with counts only, never values.
  const logIdTrace=(tenantId:string,payload:Record<string,string|number>)=>withTenant(options.pool,tenantId,async client=>recordAgentRun(client,{tenantId,agentId:await tenantAgent(client,tenantId,'id_trace'),payload}));
  app.get('/api/ids/entities',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const entities=await listIdEntities(options.pool,current.tenantId);
    await logIdTrace(current.tenantId,{action:'list',entities:entities.length});
    return reply.send({entities});
  });
  app.post<{Body:{value?:string}}>('/api/ids/lookup',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const value=request.body?.value;if(typeof value!=='string'||!value.trim()||value.length>256)return reply.code(400).send({error:'invalid_identifier_request'});
    const key=process.env.ARTIFACT_MASTER_KEY;if(!key)return reply.code(503).send({error:'identifier_trace_unavailable'});
    // The value only becomes a keyed fingerprint here; it is not logged, stored or returned.
    const matches=await lookupIdentifierValue(options.pool,{tenantId:current.tenantId,value,masterKey:Buffer.from(key,'base64')});
    await logIdTrace(current.tenantId,{action:'lookup',matches:matches.length});
    return reply.send({matches});
  });
  app.get('/api/ids',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    return reply.send({fields:await listIdentifierFields(options.pool,current.tenantId)});
  });
  app.get('/api/reports',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    return reply.send({reports:await listReports(options.pool,current.tenantId)});
  });
  app.get('/api/lineage/assertions',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    return reply.send({assertions:await listGraphAssertions(options.pool,current.tenantId)});
  });
  app.get('/api/lineage/graph',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    return reply.send(await getLineageGraph(options.pool,current.tenantId));
  });
  app.get('/api/lineage/assets',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    return reply.send({assets:await listGraphAssets(options.pool,current.tenantId)});
  });
  app.get<{Params:{assetId:string}}>('/api/lineage/:assetId/impact',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.assetId))return reply.code(400).send({error:'invalid_asset_id'});
    return reply.send(await getImpactRadius(options.pool,{tenantId:current.tenantId,assetId:request.params.assetId}));
  });
  app.get('/api/lineage/snapshots',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    return reply.send({snapshots:await listGraphSnapshots(options.pool,current.tenantId)});
  });
  app.get<{Params:{from:string;to:string}}>('/api/lineage/snapshots/:from/compare/:to',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.from)||!/^[0-9a-f-]{36}$/i.test(request.params.to))return reply.code(400).send({error:'invalid_snapshot_id'});
    try{return reply.send(await compareGraphSnapshots(options.pool,{tenantId:current.tenantId,fromSnapshotId:request.params.from,toSnapshotId:request.params.to}));}
    catch(error){if(error instanceof Error&&error.message==='snapshot_not_found')return reply.code(404).send({error:error.message});throw error;}
  });
  app.get<{Params:{assetId:string}}>('/api/ids/:assetId/path',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.assetId))return reply.code(400).send({error:'invalid_asset_id'});
    const path=await getIdentifierPath(options.pool,{tenantId:current.tenantId,assetId:request.params.assetId});
    await logIdTrace(current.tenantId,{action:'trace',steps:path.steps.length});
    return reply.send(path);
  });
  app.post<{Params:{assetId:string};Body:{value?:string}}>('/api/ids/:assetId/trace',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.assetId)||typeof request.body?.value!=='string'||request.body.value.length<1||request.body.value.length>256)return reply.code(400).send({error:'invalid_identifier_request'});
    const key=process.env.ARTIFACT_MASTER_KEY;
    if(!key)return reply.code(503).send({error:'identifier_trace_unavailable'});
    try{return reply.send({matches:await traceIdentifier(options.pool,{tenantId:current.tenantId,assetId:request.params.assetId,value:request.body.value,masterKey:Buffer.from(key,'base64')})});}
    catch(error){if(error instanceof Error&&error.message==='invalid_identifier_input')return reply.code(503).send({error:'identifier_trace_unavailable'});throw error;}
  });
  // Decision 76: anyone in the tenant can flip a probable copy's direction or reject it from its Lineage detail panel.
  app.post<{Params:{relationshipId:string;action:string}}>('/api/lineage/probable-copies/:relationshipId/:action',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.relationshipId))return reply.code(404).send({error:'probable_copy_not_found'});
    if(!['flip','reject'].includes(request.params.action))return reply.code(404).send({error:'probable_copy_action_unknown'});
    const input={tenantId:current.tenantId,principalId:current.userId,relationshipId:request.params.relationshipId};
    const result=await withTenant(options.pool,current.tenantId,async(client)=>request.params.action==='flip'?await flipProbableCopy(client,input):await rejectProbableCopy(client,input)?{relationshipId:null}:null);
    if(!result)return reply.code(404).send({error:'probable_copy_not_found'});
    return reply.send({ok:true,relationshipId:result.relationshipId});
  });
  app.post<{Params:{assertionId:string};Body:{status?:string}}>('/api/lineage/assertions/:assertionId/review',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!['accepted','disputed','rejected'].includes(request.body?.status??''))return reply.code(400).send({error:'invalid_review_status'});
    try{return reply.send(await reviewGraphAssertion(options.pool,{tenantId:current.tenantId,principalId:current.userId,assertionId:request.params.assertionId,status:request.body!.status as 'accepted'|'disputed'|'rejected'}));}
    catch(error){if(error instanceof Error&&error.message==='assertion_not_found')return reply.code(404).send({error:error.message});throw error;}
  });
  app.post<{Params:{assertionId:string};Body:{runId?:string}}>('/api/lineage/assertions/:assertionId/verify',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(typeof request.body?.runId!=='string'||!/^[0-9a-f-]{36}$/i.test(request.body.runId))return reply.code(400).send({error:'invalid_run_id'});
    try{return reply.send(await verifyAssertionFromRun(options.pool,{tenantId:current.tenantId,assertionId:request.params.assertionId,runId:request.body.runId}));}
    catch(error){const code=error instanceof Error?error.message:'lineage_verification_failed';if(code==='assertion_not_found')return reply.code(404).send({error:code});if(code==='exact_successful_run_pair_not_found')return reply.code(409).send({error:code});throw error;}
  });
  app.post<{Params:{assertionId:string};Body:{evidenceId?:string}}>('/api/lineage/assertions/:assertionId/reconcile',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(typeof request.body?.evidenceId!=='string'||!/^[0-9a-f-]{36}$/i.test(request.body.evidenceId))return reply.code(400).send({error:'invalid_evidence_id'});
    try{return reply.send(await reconcileAssertion(options.pool,{tenantId:current.tenantId,assertionId:request.params.assertionId,evidenceId:request.body.evidenceId}));}
    catch(error){if(error instanceof Error&&error.message==='reconciliation_evidence_not_found')return reply.code(409).send({error:error.message});throw error;}
  });
  app.post<{Body:{tenantId?:string;email?:string;password?:string}}>('/api/auth/login',async(request,reply)=>{
    const rawEmail=request.body?.email;const password=request.body?.password;
    if(typeof rawEmail!=='string'||typeof password!=='string'||password.length>1024)return reply.code(400).send({error:'invalid_credentials'});
    const email=rawEmail.trim().toLowerCase();if(!email||email.length>254||!password)return reply.code(400).send({error:'invalid_credentials'});
    const tenantId=typeof request.body?.tenantId==='string'?request.body.tenantId.trim():'';
    const legacyAccount=!tenantId?options.testAccounts?.find(item=>item.email.toLowerCase()===email):undefined;
    const scopedTenantId=tenantId||legacyAccount?.tenantId;
    if(!scopedTenantId)return reply.code(401).send({error:'invalid_credentials'});
    // Decision 96: checked before the password, so a locked account answers the same whether or not the password is right.
    const account=`${scopedTenantId}\0${email}`;const limit=loginLimiter.check(account,request.ip);
    if(!limit.allowed){const retryAfterMinutes=Math.max(1,Math.ceil(limit.retryAfterMs/60_000));
      reply.header('retry-after',String(Math.ceil(limit.retryAfterMs/1000)));
      return reply.code(429).send({error:'too_many_attempts',retryAfterMinutes,message:`Too many attempts, try again in ${retryAfterMinutes} ${retryAfterMinutes===1?'minute':'minutes'}.`});}
    const token=randomBytes(32).toString('base64url');const sessionId=randomUUID();
    const user=await withTenant(options.pool,scopedTenantId,async(client)=>{
      const result=await client.query<{user_id:string;password_hash:string;is_active:boolean;display_name:string}>(
        'SELECT user_id,password_hash,is_active,display_name FROM core.users WHERE tenant_id=$1 AND email=$2',[scopedTenantId,email]);
      const row=result.rows[0];if(!row||!row.is_active||!verifyPassword(password,row.password_hash))return null;
      await client.query(`INSERT INTO core.sessions(tenant_id,session_id,user_id,token_hash,expires_at)
        VALUES($1,$2,$3,$4,clock_timestamp()+interval '8 hours')`,[scopedTenantId,sessionId,row.user_id,digest(token)]);
      await client.query(`INSERT INTO core.activity_events(tenant_id,event_type,principal_id) VALUES($1,'user_active',$2)`,[scopedTenantId,row.user_id]);
      return row;
    });
    if(!user){loginLimiter.recordFailure(account,request.ip);return reply.code(401).send({error:'invalid_credentials'});}
    loginLimiter.recordSuccess(account);
    const payload=Buffer.from(JSON.stringify({tenantId:scopedTenantId,userId:user.user_id,sessionId,token})).toString('base64url');
    const cookie=`${payload}.${sign(payload,options.sessionSecret)}`;
    reply.header('set-cookie',`si_session=${cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionLifetimeMs/1000}${options.secureCookies?'; Secure':''}`);
    return reply.send({user:{email,displayName:user.display_name}});
  });
  async function session(request: {headers:Record<string,string|string[]|undefined>}):Promise<{tenantId:string;userId:string;sessionId:string;token:string}|null>{
    const cookieHeader=request.headers.cookie;if(!cookieHeader||Array.isArray(cookieHeader))return null;
    const cookie=cookieHeader.split(';').map(part=>part.trim()).find(part=>part.startsWith('si_session='))?.slice('si_session='.length);
    if(!cookie)return null;const [payload,signature]=cookie.split('.');if(!payload||!signature)return null;
    const expected=Buffer.from(sign(payload,options.sessionSecret));const actual=Buffer.from(signature);
    if(expected.length!==actual.length||!timingSafeEqual(expected,actual))return null;
    try{return JSON.parse(Buffer.from(payload,'base64url').toString()) as {tenantId:string;userId:string;sessionId:string;token:string};}catch{return null;}
  }
  async function authenticatedSession(request:{headers:Record<string,string|string[]|undefined>}):Promise<{tenantId:string;userId:string;sessionId:string;token:string}|null>{
    const current=await session(request);if(!current)return null;
    const valid=await withTenant(options.pool,current.tenantId,async(client)=>{
      const result=await client.query('SELECT 1 FROM core.sessions WHERE session_id=$1 AND user_id=$2 AND token_hash=$3 AND revoked_at IS NULL AND expires_at>clock_timestamp()',
        [current.sessionId,current.userId,digest(current.token)]);return Boolean(result.rowCount);
    });
    return valid?current:null;
  }
  app.get('/api/auth/me',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const user=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{email:string;display_name:string}>('SELECT email,display_name FROM core.users WHERE tenant_id=$1 AND user_id=$2',[current.tenantId,current.userId]));
    const row=user.rows[0];if(!row)return reply.code(401).send({error:'unauthorized'});
    return reply.send({user:{email:row.email,displayName:row.display_name}});
  });
  app.post<{Body:{email?:unknown}}>('/api/tenant/invites',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const admin=await withTenant(options.pool,current.tenantId,client=>client.query("SELECT 1 FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='tenant.admin' AND allowed AND resource_id IS NULL LIMIT 1",[current.tenantId,current.userId]));
    if(!admin.rowCount)return reply.code(403).send({error:'tenant_admin_required'});
    if(typeof request.body?.email!=='string')return reply.code(400).send({error:'invite_email_invalid'});
    const email=request.body.email.trim().toLowerCase();if(email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return reply.code(400).send({error:'invite_email_invalid'});
    const token=randomBytes(32).toString('base64url');const tokenHash=digest(token);
    const invite=await withTenant(options.pool,current.tenantId,async(client)=>{
      const existing=await client.query('SELECT 1 FROM core.users WHERE tenant_id=$1 AND email=$2',[current.tenantId,email]);if(existing.rowCount)return null;
      const created=await client.query<{invite_id:string;expires_at:Date}>(`INSERT INTO core.tenant_invites(tenant_id,email,token_hash,expires_at,created_by)
        VALUES($1,$2,$3,clock_timestamp()+interval '24 hours',$4) RETURNING invite_id,expires_at`,[current.tenantId,email,tokenHash,current.userId]);
      await client.query("INSERT INTO core.activity_events(tenant_id,event_type,principal_id) VALUES($1,'member_invited',$2)",[current.tenantId,current.userId]);
      return created.rows[0]!;
    });
    if(!invite)return reply.code(409).send({error:'invite_email_already_in_workspace'});
    const publicUrl=new URL(process.env.PUBLIC_APP_URL??'http://localhost:5173');publicUrl.pathname='/invite';publicUrl.search='';publicUrl.searchParams.set('tenant',current.tenantId);publicUrl.searchParams.set('token',token);
    return reply.code(201).send({inviteId:invite.invite_id,inviteUrl:publicUrl.toString(),expiresAt:invite.expires_at});
  });
  app.post<{Body:{tenantId?:unknown;token?:unknown;displayName?:unknown;password?:unknown}}>('/api/auth/invites/accept',async(request,reply)=>{
    const tenantId=typeof request.body?.tenantId==='string'?request.body.tenantId.trim():'';
    const token=typeof request.body?.token==='string'?request.body.token:'';
    const displayName=typeof request.body?.displayName==='string'?request.body.displayName.trim():'';
    const password=typeof request.body?.password==='string'?request.body.password:'';
    if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tenantId)||!/^[a-zA-Z0-9_-]{40,64}$/.test(token)||!displayName||displayName.length>120||password.length<12||password.length>1024)return reply.code(400).send({error:'invite_acceptance_invalid'});
    const accepted=await withTenant(options.pool,tenantId,async(client)=>{
      const found=await client.query<{invite_id:string;email:string}>('SELECT invite_id,email FROM core.tenant_invites WHERE tenant_id=$1 AND token_hash=$2 AND accepted_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE',[tenantId,digest(token)]);
      const invite=found.rows[0];if(!invite)return null;
      const created=await client.query<{user_id:string}>(`INSERT INTO core.users(tenant_id,email,display_name,password_hash) VALUES($1,$2,$3,$4)
        ON CONFLICT (tenant_id,email) DO NOTHING RETURNING user_id`,[tenantId,invite.email,displayName,hashPassword(password)]);
      const userId=created.rows[0]?.user_id;if(!userId)return null;
      await client.query('UPDATE core.tenant_invites SET accepted_at=clock_timestamp(),accepted_by=$3 WHERE tenant_id=$1 AND invite_id=$2',[tenantId,invite.invite_id,userId]);
      await client.query("INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,allowed) VALUES($1,$2,'tenant.member',true)",[tenantId,userId]);
      await client.query("INSERT INTO core.activity_events(tenant_id,event_type,principal_id) VALUES($1,'member_joined',$2)",[tenantId,userId]);
      await grantOnJoin(client,tenantId,userId); // decision 99: every source shared with the whole workspace
      return {email:invite.email,displayName};
    });
    if(!accepted)return reply.code(400).send({error:'invite_invalid_or_expired'});
    return reply.code(201).send({user:accepted});
  });
  app.get('/api/availability',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    return reply.send({notYetAvailable:[...unavailable]});
  });
  app.get('/api/tenant/sso',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,client=>client.query<{issuer:string;client_id:string;client_secret_ref:string;allowed_email_domains:string[];enabled:boolean}>(
      'SELECT issuer,client_id,client_secret_ref,allowed_email_domains,enabled FROM core.oidc_providers WHERE tenant_id=$1',[current.tenantId]));
    const row=result.rows[0];return reply.send({provider:row?{issuer:row.issuer,clientId:row.client_id,clientSecretRef:row.client_secret_ref,allowedEmailDomains:row.allowed_email_domains,enabled:row.enabled}:null});
  });
  app.post<{Body:{issuer?:unknown;clientId?:unknown;clientSecretRef?:unknown;allowedEmailDomains?:unknown;enabled?:unknown}}>('/api/tenant/sso',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const admin=await withTenant(options.pool,current.tenantId,client=>client.query(
      "SELECT 1 FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='tenant.sso.configure' AND allowed AND resource_id IS NULL LIMIT 1",[current.tenantId,current.userId]));
    if(!admin.rowCount)return reply.code(403).send({error:'tenant_admin_required'});
    if(unavailable.has('sso_setup'))return reply.code(403).send({error:'not_available_yet'});
    const body=request.body;
    if(typeof body.issuer!=='string'||typeof body.clientId!=='string'||typeof body.clientSecretRef!=='string'||!Array.isArray(body.allowedEmailDomains)||body.allowedEmailDomains.some(domain=>typeof domain!=='string')||(body.enabled!==undefined&&typeof body.enabled!=='boolean'))return reply.code(400).send({error:'invalid_sso_configuration'});
    let issuer:string;try{const parsed=new URL(body.issuer);if(parsed.protocol!=='https:'||parsed.search||parsed.hash)throw new Error();issuer=parsed.toString();}catch{return reply.code(400).send({error:'invalid_sso_issuer'});}
    const clientId=body.clientId.trim(),secretRef=body.clientSecretRef.trim();
    const domains=(body.allowedEmailDomains as string[]).map(domain=>domain.trim().toLowerCase());
    if(!clientId||clientId.length>255||!/^[A-Z][A-Z0-9_]{2,127}$/.test(secretRef)||domains.length<1||domains.length>20||domains.some(domain=>!/^[a-z0-9.-]+\.[a-z]{2,63}$/.test(domain)))return reply.code(400).send({error:'invalid_sso_configuration'});
    const enabled=body.enabled!==false;
    await withTenant(options.pool,current.tenantId,async(client)=>{
      await client.query(`INSERT INTO core.oidc_providers(tenant_id,issuer,client_id,client_secret_ref,allowed_email_domains,enabled)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id) DO UPDATE SET issuer=EXCLUDED.issuer,client_id=EXCLUDED.client_id,client_secret_ref=EXCLUDED.client_secret_ref,allowed_email_domains=EXCLUDED.allowed_email_domains,enabled=EXCLUDED.enabled,updated_at=clock_timestamp()`,
      [current.tenantId,issuer,clientId,secretRef,domains,enabled]);
      await client.query("INSERT INTO core.activity_events(tenant_id,event_type,principal_id,sso_provider_id) SELECT $1,'sso_provider_configured',$2,provider_id FROM core.oidc_providers WHERE tenant_id=$1",[current.tenantId,current.userId]);
    });
    return reply.send({enabled,issuer,clientId,clientSecretRef:secretRef,allowedEmailDomains:domains});
  });
  // v1 readiness A3: whether the sign-in page offers single sign-on for a workspace. True only when the deployment has a
  // redirect address and the workspace's provider is enabled; an unknown workspace answers the same as one without.
  app.get<{Querystring:{tenant?:string}}>('/api/auth/sso',async(request,reply)=>{
    reply.header('cache-control','no-store');
    const tenantId=typeof request.query.tenant==='string'?request.query.tenant.trim():'';
    if(!process.env.OIDC_REDIRECT_URI||!/^[a-zA-Z0-9_-]{3,128}$/.test(tenantId))return reply.send({available:false});
    const result=await withTenant(options.pool,tenantId,client=>client.query<{enabled:boolean}>('SELECT enabled FROM core.oidc_providers WHERE tenant_id=$1',[tenantId]));
    return reply.send({available:result.rows[0]?.enabled===true});
  });
  app.get<{Params:{tenantId:string}}>('/api/auth/oidc/:tenantId/start',async(request,reply)=>{
    const tenantId=request.params.tenantId;
    if(!/^[a-zA-Z0-9_-]{3,128}$/.test(tenantId))return reply.code(404).send({error:'oidc_provider_not_found'});
    const result=await withTenant(options.pool,tenantId,client=>client.query<{provider_id:string;issuer:string;client_id:string;enabled:boolean}>(
      'SELECT provider_id,issuer,client_id,enabled FROM core.oidc_providers WHERE tenant_id=$1',[tenantId]));
    const provider=result.rows[0];if(!provider?.enabled)return reply.code(404).send({error:'oidc_provider_not_found'});
    const redirectUri=process.env.OIDC_REDIRECT_URI;if(!redirectUri)return reply.code(503).send({error:'oidc_redirect_uri_required'});
    try{
      const discoveryUrl=`${provider.issuer.replace(/\/$/,'')}/.well-known/openid-configuration`;
      const discovery=await oidcDocument(oidcFetch,discoveryUrl);
      if(discovery.issuer!==provider.issuer)return reply.code(503).send({error:'oidc_provider_unavailable'});
      const authorizationEndpoint=oidcEndpoint(discovery.authorization_endpoint);
      const requestData=createOidcAuthorizationRequest({authorizationEndpoint,clientId:provider.client_id,redirectUri});
      const expiresAt=Date.now()+5*60_000;
      const statePayload=Buffer.from(JSON.stringify({tenantId,providerId:provider.provider_id,state:requestData.state,nonce:requestData.nonce,codeVerifier:requestData.codeVerifier,expiresAt})).toString('base64url');
      const cookie=`si_oidc=${statePayload}.${sign(statePayload,options.sessionSecret)}; HttpOnly; SameSite=Lax; Path=/api/auth/oidc; Max-Age=300; Secure`;
      await withTenant(options.pool,tenantId,client=>client.query('INSERT INTO core.oidc_login_states(tenant_id,state_hash,provider_id,expires_at) VALUES($1,$2,$3,to_timestamp($4/1000.0))',[tenantId,digest(requestData.state),provider.provider_id,expiresAt]));
      return reply.header('set-cookie',cookie).redirect(requestData.authorizationUrl,302);
    }catch{return reply.code(503).send({error:'oidc_provider_unavailable'});}
  });
  app.get<{Querystring:{code?:string;state?:string;error?:string}}>('/api/auth/oidc/callback',async(request,reply)=>{
    const rawCookie=cookieValue(request.headers.cookie,'si_oidc');
    if(!rawCookie||request.query.error||!request.query.code||!request.query.state||request.query.code.length>4096||request.query.state.length>256)return reply.code(400).send({error:'oidc_callback_invalid'});
    const [encoded,signature]=rawCookie.split('.');if(!encoded||!signature||!secureEqual(sign(encoded,options.sessionSecret),signature))return reply.code(400).send({error:'oidc_callback_invalid'});
    let state:{tenantId:string;providerId:string;state:string;nonce:string;codeVerifier:string;expiresAt:number};
    try{state=JSON.parse(Buffer.from(encoded,'base64url').toString('utf8')) as typeof state;}catch{return reply.code(400).send({error:'oidc_callback_invalid'});}
    if(!state.tenantId||!state.providerId||!state.state||!state.nonce||!state.codeVerifier||state.expiresAt<=Date.now()||!secureEqual(state.state,request.query.state))return reply.code(400).send({error:'oidc_callback_invalid'});
    const claim=await withTenant(options.pool,state.tenantId,client=>client.query<{provider_id:string}>(
      'UPDATE core.oidc_login_states SET consumed_at=clock_timestamp() WHERE tenant_id=$1 AND state_hash=$2 AND provider_id=$3 AND consumed_at IS NULL AND expires_at>clock_timestamp() RETURNING provider_id',[state.tenantId,digest(state.state),state.providerId]));
    if(!claim.rowCount)return reply.code(400).send({error:'oidc_callback_invalid'});
    try{
      const providerResult=await withTenant(options.pool,state.tenantId,client=>client.query<{issuer:string;client_id:string;client_secret_ref:string;allowed_email_domains:string[];enabled:boolean}>(
        'SELECT issuer,client_id,client_secret_ref,allowed_email_domains,enabled FROM core.oidc_providers WHERE tenant_id=$1 AND provider_id=$2',[state.tenantId,state.providerId]));
      const provider=providerResult.rows[0];if(!provider?.enabled)throw new Error('oidc_provider_not_found');
      const redirectUri=process.env.OIDC_REDIRECT_URI;if(!redirectUri)throw new Error('oidc_redirect_uri_required');
      const discovery=await oidcDocument(oidcFetch,`${provider.issuer.replace(/\/$/,'')}/.well-known/openid-configuration`);
      if(discovery.issuer!==provider.issuer)throw new Error('oidc_provider_unavailable');
      const tokenEndpoint=oidcEndpoint(discovery.token_endpoint),jwksUri=oidcEndpoint(discovery.jwks_uri);
      const clientSecret=process.env[provider.client_secret_ref];if(!clientSecret)throw new Error('oidc_client_secret_unavailable');
      const tokenBody=new URLSearchParams({grant_type:'authorization_code',code:request.query.code,redirect_uri:redirectUri,client_id:provider.client_id,code_verifier:state.codeVerifier});
      const tokenResponse=await oidcFetch(tokenEndpoint,{method:'POST',headers:{authorization:`Basic ${Buffer.from(`${provider.client_id}:${clientSecret}`).toString('base64')}`,'content-type':'application/x-www-form-urlencoded',accept:'application/json'},body:tokenBody,signal:AbortSignal.timeout(5000)});
      if(!tokenResponse.ok)throw new Error('oidc_token_exchange_failed');
      const tokenJson=await oidcDocument(async()=>tokenResponse,tokenEndpoint);
      if(typeof tokenJson.id_token!=='string')throw new Error('oidc_id_token_missing');
      const jwks=await oidcDocument(oidcFetch,jwksUri);
      if(!Array.isArray(jwks.keys))throw new Error('oidc_jwks_invalid');
      const claims=await verifyOidcIdToken(tokenJson.id_token,{issuer:provider.issuer,audience:provider.client_id,nonce:state.nonce,jwks: jwks as unknown as Parameters<typeof verifyOidcIdToken>[1]['jwks']});
      if(typeof claims.sub!=='string'||!claims.sub||typeof claims.email!=='string'||claims.email_verified!==true)throw new Error('oidc_email_unverified');
      const email=claims.email.trim().toLowerCase(),domain=email.split('@').at(-1)??'';
      if(!provider.allowed_email_domains.includes(domain))throw new Error('oidc_email_domain_denied');
      const subjectHash=oidcSubjectHash(state.tenantId,provider.issuer,claims.sub,options.sessionSecret);
      const user=await withTenant(options.pool,state.tenantId,async(client)=>{
        const existingIdentity=await client.query<{user_id:string}>('SELECT user_id FROM core.external_identities WHERE tenant_id=$1 AND issuer=$2 AND subject_hash=$3',[state.tenantId,provider.issuer,subjectHash]);
        if(existingIdentity.rows[0])return existingIdentity.rows[0];
        const existingUser=await client.query<{user_id:string}>('SELECT user_id FROM core.users WHERE tenant_id=$1 AND lower(email)=lower($2) AND is_active',[state.tenantId,email]);
        const matched=existingUser.rows[0];if(!matched)throw new Error('oidc_identity_not_provisioned');
        await client.query('INSERT INTO core.external_identities(tenant_id,issuer,subject_hash,user_id) VALUES($1,$2,$3,$4)',[state.tenantId,provider.issuer,subjectHash,matched.user_id]);return matched;
      });
      const token=randomBytes(32).toString('base64url'),sessionId=randomUUID();
      await withTenant(options.pool,state.tenantId,async(client)=>{
        await client.query("INSERT INTO core.sessions(tenant_id,session_id,user_id,token_hash,expires_at) VALUES($1,$2,$3,$4,clock_timestamp()+interval '8 hours')",[state.tenantId,sessionId,user.user_id,digest(token)]);
        await client.query("INSERT INTO core.activity_events(tenant_id,event_type,principal_id,sso_provider_id) VALUES($1,'sso_login_succeeded',$2,$3)",[state.tenantId,user.user_id,state.providerId]);
      });
      const payload=Buffer.from(JSON.stringify({tenantId:state.tenantId,userId:user.user_id,sessionId,token})).toString('base64url');
      const sessionCookie=`si_session=${payload}.${sign(payload,options.sessionSecret)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionLifetimeMs/1000}; Secure`;
      reply.header('set-cookie',[sessionCookie,'si_oidc=; HttpOnly; SameSite=Lax; Path=/api/auth/oidc; Max-Age=0; Secure']);
      return reply.redirect('/',302);
    }catch(error){
      const message=error instanceof Error?error.message:'';
      const safeCode=/^[a-z0-9_]{1,64}$/.test(message)?message:'oidc_login_failed';
      await withTenant(options.pool,state.tenantId,client=>client.query("INSERT INTO core.activity_events(tenant_id,event_type,sso_provider_id,safe_error_code) VALUES($1,'sso_login_failed',$2,$3)",[state.tenantId,state.providerId,safeCode]));
      return reply.code(401).send({error:'oidc_login_failed'});
    }
  });
  app.post('/api/auth/logout',async(request,reply)=>{
    const current=await session(request);if(current)await withTenant(options.pool,current.tenantId,async(client)=>{
      await client.query('UPDATE core.sessions SET revoked_at=clock_timestamp() WHERE session_id=$1 AND user_id=$2',[current.sessionId,current.userId]);
    });
    reply.header('set-cookie',`si_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${options.secureCookies?'; Secure':''}`);return reply.code(204).send();
  });
  app.get('/api/usage',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const from=new Date();from.setUTCDate(1);from.setUTCHours(0,0,0,0);const to=new Date(from);to.setUTCMonth(to.getUTCMonth()+1);
    return reply.send(await getUsage(options.pool,current.tenantId,from,to,{...dailyBudgetCaps(),principalId:current.userId}));
  });
  app.get('/api/tenant/settings',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,client=>client.query<{allow_self_approval:boolean;time_zone:string}>('SELECT allow_self_approval,time_zone FROM core.tenants WHERE tenant_id=$1',[current.tenantId]));
    const row=result.rows[0];if(!row)return reply.code(404).send({error:'tenant_not_found'});
    return reply.send({allowSelfApproval:row.allow_self_approval,timeZone:row.time_zone,admin:await tenantAdmin(current.tenantId,current.userId)});
  });
  app.put<{Body:{allowSelfApproval?:unknown;timeZone?:unknown}}>('/api/tenant/settings',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    // Contract 1: configuration rights come from the admin role (7 Dec 2026: any signed-in member could change the
    // tenant time zone and self-approval). Others can read the settings, never change them.
    if(!await tenantAdmin(current.tenantId,current.userId))return reply.code(403).send({error:'admin_required'});
    const {allowSelfApproval,timeZone}=request.body??{};
    if(typeof allowSelfApproval!=='boolean'||typeof timeZone!=='string'||timeZone.length>100)return reply.code(400).send({error:'invalid_tenant_settings'});
    try{new Intl.DateTimeFormat('en-US',{timeZone}).format();}catch{return reply.code(400).send({error:'invalid_tenant_time_zone'});}
    const result=await withTenant(options.pool,current.tenantId,client=>client.query<{allow_self_approval:boolean;time_zone:string}>(
      'UPDATE core.tenants SET allow_self_approval=$2,time_zone=$3 WHERE tenant_id=$1 RETURNING allow_self_approval,time_zone',[current.tenantId,allowSelfApproval,timeZone]));
    if(!result.rowCount)return reply.code(404).send({error:'tenant_not_found'});
    return reply.send({allowSelfApproval:result.rows[0]!.allow_self_approval,timeZone:result.rows[0]!.time_zone});
  });
  // Decision 87: the tenant's night window and time zone, with each scheduled connection's next slot. Changed by an admin.
  app.get('/api/tenant/night-window',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const window=await withTenant(options.pool,current.tenantId,client=>readNightWindow(client,current.tenantId));
    return reply.send({...window,admin:await tenantAdmin(current.tenantId,current.userId)});
  });
  app.put<{Body:{start?:unknown;end?:unknown;timeZone?:unknown}}>('/api/tenant/night-window',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!await tenantAdmin(current.tenantId,current.userId))return reply.code(403).send({error:'admin_required'});
    const {start,end,timeZone}=request.body??{};
    const time=(value:unknown)=>typeof value==='string'&&/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value);
    if(!time(start)||!time(end)||start===end||typeof timeZone!=='string'||timeZone.length>100)return reply.code(400).send({error:'invalid_night_window'});
    try{new Intl.DateTimeFormat('en-US',{timeZone}).format();}catch{return reply.code(400).send({error:'invalid_tenant_time_zone'});}
    await withTenant(options.pool,current.tenantId,client=>saveNightWindow(client,current.tenantId,{start:start as string,end:end as string,timeZone}));
    const window=await withTenant(options.pool,current.tenantId,client=>readNightWindow(client,current.tenantId));
    return reply.send({...window,admin:true});
  });
  app.get('/api/me/agent',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const memory=await getPersonalMemory(options.pool,{tenantId:current.tenantId,principalId:current.userId});
    if(memory.defaultSources.length){
      const visible=await withTenant(options.pool,current.tenantId,async(client)=>{
        const active=await client.query<{connection_id:string}>("SELECT connection_id FROM registry.connections WHERE tenant_id=$1 AND status='active' AND connection_id=ANY($2::uuid[])",[current.tenantId,memory.defaultSources]);
        const grants=await client.query<{resource_id:string|null}>("SELECT resource_id FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='analytic.read' AND allowed AND (resource_id IS NULL OR resource_id=ANY($3::text[]))",[current.tenantId,current.userId,memory.defaultSources]);
        const global=grants.rows.some((row)=>row.resource_id===null);return memory.defaultSources.filter((id)=>active.rows.some((row)=>row.connection_id===id)&&(global||grants.rows.some((row)=>row.resource_id===id)));
      });
      memory.defaultSources=visible;
    }
    return reply.send({memory});
  });
  app.put<{Body:Partial<PersonalMemoryData>}>('/api/me/agent',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const body=request.body as Record<string,unknown>|undefined;const allowedKeys=['vocabulary','defaultSources','savedPlanIds','answerStyle','corrections'];
    if(!body||Object.keys(body).some((key)=>!allowedKeys.includes(key)))return reply.code(400).send({error:'invalid_personal_memory'});
    const vocabulary=body.vocabulary??{};const defaultSources=body.defaultSources??[];const savedPlanIds=body.savedPlanIds??[];const corrections=body.corrections??[];const answerStyle=body.answerStyle??null;
    if(!vocabulary||typeof vocabulary!=='object'||Array.isArray(vocabulary)||Object.values(vocabulary).some((value)=>typeof value!=='string')
      ||!Array.isArray(defaultSources)||defaultSources.some((id)=>typeof id!=='string'||! /^[0-9a-f-]{36}$/i.test(id))
      ||!Array.isArray(savedPlanIds)||savedPlanIds.some((id)=>typeof id!=='string'||! /^[0-9a-f-]{36}$/i.test(id))
      ||!Array.isArray(corrections)||corrections.some((item)=>!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).sort().join(',')!=='meaning,term'||typeof (item as {term?:unknown}).term!=='string'||typeof (item as {meaning?:unknown}).meaning!=='string')
      ||!([null,'concise','detailed','sql_first','lineage_first'] as unknown[]).includes(answerStyle))return reply.code(400).send({error:'invalid_personal_memory'});
    const permitted=await withTenant(options.pool,current.tenantId,async(client)=>{
      if(!defaultSources.length)return true;
      const active=await client.query<{connection_id:string}>("SELECT connection_id FROM registry.connections WHERE tenant_id=$1 AND status='active' AND connection_id=ANY($2::uuid[])",[current.tenantId,defaultSources]);
      if(active.rowCount!==new Set(defaultSources as string[]).size)return false;
      const grants=await client.query<{resource_id:string|null}>("SELECT resource_id FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='analytic.read' AND allowed AND (resource_id IS NULL OR resource_id=ANY($3::text[]))",[current.tenantId,current.userId,defaultSources]);
      return grants.rows.some((row)=>row.resource_id===null)||(defaultSources as string[]).every((id)=>grants.rows.some((row)=>row.resource_id===id));
    });
    if(!permitted)return reply.code(403).send({error:'default_source_not_authorized'});
    try{const memory={vocabulary:vocabulary as Record<string,string>,defaultSources:defaultSources as string[],savedPlanIds:savedPlanIds as string[],answerStyle:answerStyle as PersonalMemoryData['answerStyle'],corrections:corrections as NonNullable<PersonalMemoryData['corrections']>};await putPersonalMemory(options.pool,{tenantId:current.tenantId,principalId:current.userId,memory});return reply.send({memory});}
    catch(error){if(error instanceof Error&&error.message==='invalid_personal_memory')return reply.code(400).send({error:'invalid_personal_memory'});throw error;}
  });
  app.delete('/api/me/agent',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    return reply.send({deleted:await deletePersonalMemory(options.pool,{tenantId:current.tenantId,principalId:current.userId})});
  });

  app.post('/api/conversations',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const created=await withTenant(options.pool,current.tenantId,client=>client.query<{conversation_id:string}>(
      'INSERT INTO runs.conversations(tenant_id,principal_id) VALUES($1,$2) RETURNING conversation_id',[current.tenantId,current.userId]));
    return reply.code(201).send({conversationId:created.rows[0]!.conversation_id});
  });
  app.get('/api/conversations',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,client=>client.query<{conversation_id:string;title:string;updated_at:Date;turn_count:number}>(
      `SELECT c.conversation_id,c.title,c.updated_at,count(r.run_id)::integer AS turn_count
       FROM runs.conversations c LEFT JOIN runs.runs r ON r.tenant_id=c.tenant_id AND r.conversation_id=c.conversation_id
       WHERE c.tenant_id=$1 AND c.principal_id=$2
         AND EXISTS(SELECT 1 FROM runs.runs answered JOIN runs.analytic_answers a USING(tenant_id,run_id) WHERE answered.tenant_id=c.tenant_id AND answered.conversation_id=c.conversation_id)
       GROUP BY c.tenant_id,c.conversation_id
       ORDER BY c.updated_at DESC,c.conversation_id LIMIT 100`,[current.tenantId,current.userId]));
    return reply.send({conversations:result.rows.map(row=>({conversationId:row.conversation_id,title:row.title,updatedAt:row.updated_at.toISOString(),turnCount:row.turn_count}))});
  });
  app.get<{Params:{conversationId:string}}>('/api/conversations/:conversationId',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request.params.conversationId))return reply.code(404).send({error:'conversation_not_found'});
    const conversation=await withTenant(options.pool,current.tenantId,client=>client.query<{conversation_id:string;title:string;created_at:Date;updated_at:Date}>(
      'SELECT conversation_id,title,created_at,updated_at FROM runs.conversations WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3',[current.tenantId,current.userId,request.params.conversationId]));
    if(!conversation.rowCount)return reply.code(404).send({error:'conversation_not_found'});
    const result=await withTenant(options.pool,current.tenantId,client=>client.query<{run_id:string;state:string;question:string;plan:Record<string,unknown>;answer:Record<string,unknown>|null;created_at:Date}>(
      `SELECT r.run_id,r.state,coalesce(p.plan->>'question',pending.question) AS question,
         coalesce(p.plan,jsonb_build_object('question',pending.question,'steps','[]'::jsonb)) AS plan,a.answer,r.created_at
       FROM runs.runs r LEFT JOIN runs.analytic_plans p USING(tenant_id,run_id)
       LEFT JOIN runs.planning_requests pending USING(tenant_id,run_id)
       LEFT JOIN runs.analytic_answers a USING(tenant_id,run_id)
       WHERE r.tenant_id=$1 AND r.principal_id=$2 AND r.conversation_id=$3
       ORDER BY r.created_at,r.run_id`,[current.tenantId,current.userId,request.params.conversationId]));
    const row=conversation.rows[0]!;
    // Display turns (decision 56) reuse an earlier run's stored answer in another form; they hold no rows.
    const displays=await withTenant(options.pool,current.tenantId,client=>client.query<{display_turn_id:string;source_run_id:string;form:string;size:number|null;question:string;created_at:Date}>(
      'SELECT display_turn_id,source_run_id,form,size,question,created_at FROM runs.conversation_display_turns WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3 ORDER BY created_at',[current.tenantId,current.userId,request.params.conversationId]));
    const turns=[...result.rows.map(turn=>({kind:'run' as const,runId:turn.run_id,state:turn.state,question:turn.question,plan:turn.plan,answer:turn.answer,createdAt:turn.created_at.toISOString()})),
      ...displays.rows.map(turn=>({kind:'display' as const,displayTurnId:turn.display_turn_id,sourceRunId:turn.source_run_id,form:turn.form,size:turn.size,question:turn.question,createdAt:turn.created_at.toISOString()}))]
      .sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
    return reply.send({conversation:{conversationId:row.conversation_id,title:row.title,createdAt:row.created_at.toISOString(),updatedAt:row.updated_at.toISOString()},turns});
  });
  app.post<{Params:{conversationId:string};Body:{sourceRunId?:unknown;form?:unknown;size?:unknown;question?:unknown}}>('/api/conversations/:conversationId/display-turns',async(request,reply)=>{
    // A form-only follow-up: no plan, no source query, no model call. Only a completed run of this person's
    // conversation with a stored answer can be reshown.
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const {sourceRunId,form,size,question}=request.body??{};
    const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const forms=['table','chart','number','all','top','bottom','sort_name','sort_value'];
    if(!uuid.test(request.params.conversationId)||typeof sourceRunId!=='string'||!uuid.test(sourceRunId)||typeof form!=='string'||!forms.includes(form)
      ||typeof question!=='string'||!question.trim()||question.length>500||((form==='top'||form==='bottom')!==(typeof size==='number'&&Number.isInteger(size)&&size>=1&&size<=100)))return reply.code(400).send({error:'display_turn_invalid'});
    const created=await withTenant(options.pool,current.tenantId,async client=>{
      const source=await client.query(`SELECT 1 FROM runs.runs r JOIN runs.analytic_answers a USING(tenant_id,run_id)
        WHERE r.tenant_id=$1 AND r.principal_id=$2 AND r.conversation_id=$3 AND r.run_id=$4 AND r.state IN ('COMPLETED','PARTIAL')`,[current.tenantId,current.userId,request.params.conversationId,sourceRunId]);
      if(!source.rowCount)return null;
      return (await client.query<{display_turn_id:string;created_at:Date}>(`INSERT INTO runs.conversation_display_turns(tenant_id,conversation_id,principal_id,source_run_id,form,size,question)
        VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING display_turn_id,created_at`,[current.tenantId,request.params.conversationId,current.userId,sourceRunId,form,typeof size==='number'?size:null,question.trim()])).rows[0]!;
    });
    if(!created)return reply.code(404).send({error:'answer_not_found'});
    return reply.code(201).send({kind:'display',displayTurnId:created.display_turn_id,sourceRunId,form,size:typeof size==='number'?size:null,question:question.trim(),createdAt:created.created_at.toISOString()});
  });
  app.post<{Body:{question?:string;sourceIds?:string[];conversationId?:string;requestId?:string}}>('/api/runs',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const question=request.body?.question;const sourceIds=request.body?.sourceIds;
    if(typeof question!=='string'||!question.trim()||!Array.isArray(sourceIds)||sourceIds.length===0||sourceIds.some((id)=>typeof id!=='string'||! /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))||new Set(sourceIds).size!==sourceIds.length)return reply.code(400).send({error:'invalid_analytic_request'});
    const sources=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{source_id:string;agent_id:string;group_id:string;group_version:number;display_name:string;connector_type:string}>(
      `SELECT c.connection_id AS source_id,c.connector_agent_id AS agent_id,c.source_group_id AS group_id,c.source_group_version AS group_version,c.display_name,c.connector_type
       FROM registry.connections c WHERE c.tenant_id=$1 AND c.status='active' AND c.connection_id=ANY($2::uuid[]) AND EXISTS(
        SELECT 1 FROM core.entitlements e WHERE e.tenant_id=c.tenant_id AND e.principal_id=$3 AND e.capability_id='analytic.read' AND e.allowed AND (e.resource_id IS NULL OR e.resource_id=c.connection_id::text))
       ORDER BY c.display_name,c.created_at,c.connection_id`,[current.tenantId,sourceIds,current.userId]));
    // A fixed source order: the planner's prompt lists sources in this order, so an unordered query made the same question
    // plan from differently ordered catalogs from run to run (found by model replay, decision 69).
    if(sources.rowCount!==new Set(sourceIds).size)return reply.code(403).send({error:'source_not_active_or_available'});
    // Idempotent submission: the first send claims its request id; a duplicate gets the same run and conversation.
    const requestId=request.body?.requestId;
    if(requestId!==undefined&&(typeof requestId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)))return reply.code(400).send({error:'invalid_request_id'});
    if(requestId){
      const claimed=await withTenant(options.pool,current.tenantId,client=>client.query('INSERT INTO runs.run_requests(tenant_id,principal_id,request_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING request_id',[current.tenantId,current.userId,requestId]));
      if(!claimed.rowCount){
        const existing=await withTenant(options.pool,current.tenantId,client=>client.query<{run_id:string|null;conversation_id:string|null}>('SELECT run_id,conversation_id FROM runs.run_requests WHERE tenant_id=$1 AND principal_id=$2 AND request_id=$3',[current.tenantId,current.userId,requestId]));
        const row=existing.rows[0];
        if(row?.run_id)return reply.code(200).send({runId:row.run_id,conversationId:row.conversation_id,replayed:true});
        return reply.code(409).send({error:'analytic_request_in_progress'});
      }
    }
    const recordRequest=async(runId:string,threadId:string)=>{if(requestId)await withTenant(options.pool,current.tenantId,client=>client.query('UPDATE runs.run_requests SET run_id=$4,conversation_id=$5 WHERE tenant_id=$1 AND principal_id=$2 AND request_id=$3',[current.tenantId,current.userId,requestId,runId,threadId]));};
    try{
      let conversationId=request.body?.conversationId;
      if(conversationId!==undefined&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(conversationId))return reply.code(400).send({error:'invalid_conversation_id'});
      let priorTurns:Array<{role:'user'|'assistant';content:string}>=[];
      if(conversationId){
        const context=await withTenant(options.pool,current.tenantId,async(client)=>{
          const owned=await client.query('SELECT 1 FROM runs.conversations WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3',[current.tenantId,current.userId,conversationId]);
          if(!owned.rowCount)return null;
          const turns=await client.query<{question:string;answer:Record<string,unknown>|null}>(`SELECT p.plan->>'question' AS question,a.answer
            FROM runs.runs r JOIN runs.analytic_plans p USING(tenant_id,run_id) LEFT JOIN runs.analytic_answers a USING(tenant_id,run_id)
            WHERE r.tenant_id=$1 AND r.principal_id=$2 AND r.conversation_id=$3 ORDER BY r.created_at DESC,r.run_id DESC LIMIT 10`,[current.tenantId,current.userId,conversationId]);
          return turns.rows.reverse();
        });
        if(context===null)return reply.code(404).send({error:'conversation_not_found'});
        priorTurns=context.flatMap(turn=>{
          const messages:Array<{role:'user'|'assistant';content:string}>=[{role:'user',content:turn.question}];
          const answer=turn.answer;
          const claims=Array.isArray(answer?.claims)?(answer!.claims as Array<{statement?:unknown}>).map(claim=>claim.statement).filter((value):value is string=>typeof value==='string'):[];
          const summary=claims.join(' ');
          if(summary)messages.push({role:'assistant',content:summary.slice(0,2000)});
          return messages;
        });
      }
      // A new conversation is created only together with its first run, never ahead of planning.
      const createConversation=async(client:{query:(sql:string,values:unknown[])=>Promise<{rows:Array<{conversation_id:string}>}>})=>(await client.query(
        'INSERT INTO runs.conversations(tenant_id,principal_id,title) VALUES($1,$2,$3) RETURNING conversation_id',[current.tenantId,current.userId,question.trim().slice(0,200)])).rows[0]!.conversation_id;
      const candidates=sources.rows;
      const plannerInput=priorTurns.length?`${priorTurns.map(turn=>`${turn.role}: ${turn.content}`).join('\n')}\nuser: ${question}`:question;
      const planned=options.testAnalyticPlanner?await options.testAnalyticPlanner(plannerInput,candidates.length):null;
      let selected=candidates;let intents:QueryIntent[]|undefined;
      if(planned){
        if(!planned.length||planned.some(item=>!Number.isInteger(item.sourceIndex)||item.sourceIndex<0||item.sourceIndex>=candidates.length)||new Set(planned.map(item=>item.sourceIndex)).size!==planned.length)throw new Error('analytic_query_intent_invalid');
        selected=planned.map(item=>candidates[item.sourceIndex]!);intents=planned.map(item=>parseQueryIntent(item.intent));
      }else if(!options.testAnalyticPlanner){
        const runId=randomUUID();
        await withTenant(options.pool,current.tenantId,async client=>{
          if(!conversationId)conversationId=await createConversation(client);
          const thread = await client.query(`SELECT 1 FROM runs.conversations
            WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3 FOR UPDATE`, [current.tenantId,current.userId,conversationId]);
          if (!thread.rowCount) throw new Error('conversation_not_found');
          await client.query(`UPDATE runs.conversations SET updated_at=clock_timestamp(),
            title=CASE WHEN NOT EXISTS(SELECT 1 FROM runs.runs WHERE tenant_id=$1 AND conversation_id=$3) THEN $4 ELSE title END
            WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3`,
            [current.tenantId,current.userId,conversationId,question.trim().slice(0,200)]);
          await client.query(`INSERT INTO runs.runs(tenant_id,run_id,principal_id,state,state_version,conversation_id)
            VALUES($1,$2,$3,'PLANNING',1,$4)`,[current.tenantId,runId,current.userId,conversationId]);
          await client.query(`INSERT INTO runs.planning_requests(tenant_id,run_id,question,sources,context)
            VALUES($1,$2,$3,$4::jsonb,$5::jsonb)`,[current.tenantId,runId,question,JSON.stringify(candidates),JSON.stringify(priorTurns)]);
          const first=candidates[0]!;
          await client.query(`INSERT INTO runs.steps(tenant_id,run_id,step_order,capability_id,capability_version,agent_id,state,idempotency_key,source_group_id,source_group_version)
            VALUES($1,$2,0,'analytic.read',1,$3,'PENDING',$2::uuid::text,$4,$5)`,[current.tenantId,runId,first.agent_id,first.group_id,first.group_version]);
          await client.query(`INSERT INTO runs.events(tenant_id,run_id,sequence,event_type,safe_payload)
            VALUES($1,$2,1,'run_created','{"state":"CREATED","state_version":0}'),($1,$2,2,'run_state_changed','{"state":"PLANNING","state_version":1}')`,[current.tenantId,runId]);
        });
        await recordRequest(runId,conversationId!);
        return reply.code(201).send({runId,conversationId});
      }
      const plan=await createAnalyticPlan({question,runId:randomUUID(),sources:selected.map(row=>({sourceId:row.source_id,agentId:row.agent_id,groupId:row.group_id,groupVersion:row.group_version})),...(intents?{queryIntents:intents}:{})});
      if(!conversationId)conversationId=await withTenant(options.pool,current.tenantId,client=>createConversation(client));
      const run=await startAnalyticRun(options.pool,{tenantId:current.tenantId,principalId:current.userId,plan,conversationId});
      await recordRequest(run.runId,conversationId);
      return reply.code(201).send({...run,conversationId});
    }catch(error){if(requestId)await withTenant(options.pool,current.tenantId,client=>client.query('DELETE FROM runs.run_requests WHERE tenant_id=$1 AND principal_id=$2 AND request_id=$3 AND run_id IS NULL',[current.tenantId,current.userId,requestId])).catch(()=>undefined);const code=error instanceof Error?error.message:'analytic_request_rejected';if(['principal_not_entitled','source_not_active','source_group_version_not_pinned'].includes(code))return reply.code(403).send({error:code});if(code.startsWith('analytic_plan')||code.startsWith('analytic_query'))return reply.code(400).send({error:code});if(code.startsWith('MODEL_')||code.startsWith('model_'))return reply.code(503).send({error:code.toLowerCase()});throw error;}
  });
  app.get<{Params:{runId:string}}>('/api/runs/:runId',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{run_id:string;state:string;state_version:number;plan:Record<string,unknown>|null;plan_hash:string|null;terminal?:{reason?:string;options?:unknown};answer:Record<string,unknown>|null;model_provenance:Array<{purpose:string;model:string;inputTokens:number;outputTokens:number;typedPlan:unknown}>}>(
      `SELECT r.run_id,r.state,r.state_version,r.created_at AS started_at,(SELECT max(e.at) FROM runs.events e WHERE e.tenant_id=r.tenant_id AND e.run_id=r.run_id AND e.event_type='run_terminal') AS ended_at,coalesce(p.plan,jsonb_build_object('question',pending.question,'steps','[]'::jsonb)) AS plan,p.plan_hash,a.answer,
        (SELECT e.safe_payload FROM runs.events e WHERE e.tenant_id=r.tenant_id AND e.run_id=r.run_id
          AND e.event_type='run_terminal' ORDER BY e.sequence DESC LIMIT 1) AS terminal,
        coalesce((SELECT jsonb_agg(jsonb_build_object('purpose',m.call_purpose,'model',m.model_name,'inputTokens',m.input_tokens,'outputTokens',m.output_tokens,'typedPlan',m.typed_plan) ORDER BY m.created_at) FROM runs.model_provenance m WHERE m.tenant_id=r.tenant_id AND m.run_id=r.run_id),'[]'::jsonb) AS model_provenance
       FROM runs.runs r LEFT JOIN runs.analytic_plans p USING(tenant_id,run_id)
       LEFT JOIN runs.analytic_answers a USING(tenant_id,run_id)
       LEFT JOIN runs.planning_requests pending USING(tenant_id,run_id)
       WHERE r.tenant_id=$1 AND r.principal_id=$2 AND r.run_id=$3`,[current.tenantId,current.userId,request.params.runId]));
    if(!result.rowCount)return reply.code(404).send({error:'run_not_found'});
    const row=result.rows[0]!;const memory=await getPersonalMemory(options.pool,{tenantId:current.tenantId,principalId:current.userId});
    const admin = await withTenant(options.pool,current.tenantId,client=>client.query("SELECT 1 FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='tenant.admin' AND allowed AND resource_id IS NULL LIMIT 1",[current.tenantId,current.userId]));
    const technicalDetailsAllowed=Boolean(admin.rowCount);
    const modelProvenance=row.model_provenance.map(call=>call.purpose==='plan'?{...call,...publicPlannerDetails(call.typedPlan,technicalDetailsAllowed)}:call);
    // K26: a declined question names the words that match nothing in the sources asked about (decline message only).
    const terminal=row.terminal?.reason==='analytic_query_unsupported'&&row.state==='FAILED'
      ?{...row.terminal,finding:await withTenant(options.pool,current.tenantId,async(client)=>{
        const asked=(await client.query<{question:string;sources:Array<{source_id:string;display_name?:string;connector_type:string}>}>('SELECT question,sources FROM runs.planning_requests WHERE tenant_id=$1 AND run_id=$2',[current.tenantId,row.run_id])).rows[0];
        if(!asked)return null;
        const catalog=await client.query<{source_id:string;assets:DeclineSource['assets']}>(`SELECT c.connection_id AS source_id,coalesce(jsonb_agg(jsonb_build_object('qualified_name',d.qualified_name,'columns',coalesce(fields.columns,'[]'::jsonb)) ORDER BY d.qualified_name) FILTER(WHERE d.asset_id IS NOT NULL),'[]'::jsonb) AS assets
          FROM registry.connections c LEFT JOIN graph.assets d ON d.tenant_id=c.tenant_id AND d.source_id=c.connection_id AND d.asset_type='dataset' AND d.active
          LEFT JOIN LATERAL(SELECT jsonb_agg(jsonb_build_object('name',substr(f.qualified_name,length(d.qualified_name)+2),'label',p.display_name) ORDER BY f.qualified_name) AS columns FROM graph.relationships r JOIN graph.assets f ON f.tenant_id=r.tenant_id AND f.asset_id=r.to_asset_id LEFT JOIN LATERAL(SELECT display_name FROM profiler.field_profiles WHERE tenant_id=f.tenant_id AND asset_id=f.asset_id ORDER BY profile_version DESC LIMIT 1)p ON true WHERE r.tenant_id=c.tenant_id AND r.from_asset_id=d.asset_id AND r.relationship_type='CONTAINS') fields ON true
          WHERE c.tenant_id=$1 AND c.connection_id=ANY($2::uuid[]) GROUP BY c.connection_id`,[current.tenantId,asked.sources.map(source=>source.source_id)]);
        const byId=new Map(catalog.rows.map(item=>[item.source_id,item.assets]));
        const found=declineFinding({question:asked.question,vocabulary:memory.vocabulary,
          sources:asked.sources.map(source=>({name:source.display_name||source.connector_type,type:source.connector_type,assets:byId.get(source.source_id)??[]}))});
        return found?{...found,message:declineMessage(found)}:null;
      })}
      :row.terminal;
    const times=row as unknown as {started_at:Date;ended_at:Date|null};
    return reply.send({runId:row.run_id,state:row.state,stateVersion:row.state_version,startedAt:times.started_at.toISOString(),endedAt:times.ended_at?.toISOString()??null,plan:row.plan,planHash:row.plan_hash,modelProvenance,technicalDetailsAllowed,terminal,answer:row.answer?applyPersonalContext(row.answer as unknown as StructuredAnswer,memory):null});
  });
  app.post<{Params:{runId:string}}>('/api/runs/:runId/retry',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    try {
      const run=await retryPartialRun(options.pool,{tenantId:current.tenantId,parentRunId:request.params.runId,approvedBy:current.userId});
      return reply.code(201).send(run);
    } catch(error) {
      const reason=error instanceof Error?error.message:'';
      if(reason==='run_not_found')return reply.code(404).send({error:reason});
      if(['parent_run_not_partial','cross_source_retry_unavailable'].includes(reason))return reply.code(409).send({error:reason});
      throw error;
    }
  });
  app.post<{Params:{runId:string};Body:{format?:ExportFormat}}>('/api/runs/:runId/evidence-pack',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const format=request.body?.format;
    if(!format||!['pdf','xlsx','pptx'].includes(format))return reply.code(400).send({error:'unsupported_export_format'});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{plan_hash:string;answer:Record<string,unknown>;state:string;question:string|null}>(
      `SELECT p.plan_hash,a.answer,r.state,p.plan->>'question' AS question FROM runs.runs r JOIN runs.analytic_plans p USING(tenant_id,run_id)
       JOIN runs.analytic_answers a USING(tenant_id,run_id)
       WHERE r.tenant_id=$1 AND r.run_id=$2 AND r.principal_id=$3`,[current.tenantId,request.params.runId,current.userId]));
    const row=result.rows[0];if(!row)return reply.code(404).send({error:'run_not_found'});
    if(row.state!=='COMPLETED')return reply.code(409).send({error:'evidence_pack_requires_completed_run'});
    let rendered;
    try{
      const answer=((row.answer as {answer?:unknown}).answer??row.answer) as Parameters<typeof safeEvidencePack>[0]['answer'];
      const pack=safeEvidencePack({runId:request.params.runId,planHash:row.plan_hash,...(row.question?{question:row.question}:{}),answer});
      rendered=await renderEvidencePack(pack,format);
    }catch(error){if(error instanceof Error&&['evidence_pack_invalid','evidence_pack_sensitive_value'].includes(error.message))return reply.code(422).send({error:error.message});
      if(error instanceof Error&&error.message==='evidence_pdf_missing_answer_text'){request.log.error({runId:request.params.runId},error.message);return reply.code(500).send({error:error.message});}throw error;}
    await withTenant(options.pool,current.tenantId,async(client)=>{
      await client.query("SELECT set_config('app.principal_id',$1,true)",[current.userId]);
      await client.query('INSERT INTO reports.export_events(tenant_id,run_id,principal_id,format,content_hash) VALUES($1,$2,$3,$4,$5)',[current.tenantId,request.params.runId,current.userId,format,rendered.contentHash]);
    });
    return reply.type(rendered.contentType).header('content-disposition',`attachment; filename="${rendered.filename}"`).header('x-content-sha256',rendered.contentHash).send(rendered.bytes);
  });
  app.post<{ Params: { runId: string }; Body: { verdict?: 'useful' | 'not_useful'; correction?: { term: string; meaning: string } } }>('/api/runs/:runId/feedback',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const body=request.body;
    if(!body||!['useful','not_useful'].includes(String(body.verdict))||(body.correction&&(Object.keys(body.correction).sort().join(',')!=='meaning,term'||typeof body.correction.term!=='string'||typeof body.correction.meaning!=='string')))return reply.code(400).send({error:'invalid_feedback'});
    try{return reply.code(201).send(await submitFeedback(options.pool,{tenantId:current.tenantId,principalId:current.userId,runId:request.params.runId,verdict:body.verdict!,...(body.correction?{correction:body.correction}:{})}));}
    catch(error){const code=error instanceof Error?error.message:'feedback_failed';if(code==='run_not_found')return reply.code(404).send({error:code});if(code==='unsafe_correction'||code==='correction_not_allowed_for_useful_verdict')return reply.code(400).send({error:code});throw error;}
  });
  app.post<{Params:{runId:string}}>('/api/runs/:runId/save',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.runId))return reply.code(400).send({error:'invalid_run_id'});
    // A question is saved only from the person's own completed answer (prototype: thumbs up offers to save it).
    const run=await withTenant(options.pool,current.tenantId,async(client)=>(await client.query<{plan_id:string}>(
      `SELECT p.plan->>'plan_id' AS plan_id FROM runs.runs r JOIN runs.analytic_plans p USING(tenant_id,run_id) JOIN runs.analytic_answers a USING(tenant_id,run_id)
       WHERE r.tenant_id=$1 AND r.run_id=$2 AND r.principal_id=$3 AND r.state='COMPLETED'`,[current.tenantId,request.params.runId,current.userId])).rows[0]);
    if(!run)return reply.code(404).send({error:'run_not_found'});
    const memory=await getPersonalMemory(options.pool,{tenantId:current.tenantId,principalId:current.userId});
    if(!memory.savedPlanIds.includes(run.plan_id))await putPersonalMemory(options.pool,{tenantId:current.tenantId,principalId:current.userId,memory:{...memory,savedPlanIds:[run.plan_id,...memory.savedPlanIds].slice(0,100)}});
    return reply.code(201).send({planId:run.plan_id});
  });
  app.get('/api/me/saved-questions',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const memory=await getPersonalMemory(options.pool,{tenantId:current.tenantId,principalId:current.userId});
    if(!memory.savedPlanIds.length)return reply.send({questions:[]});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{plan_id:string;plan:Record<string,unknown>;created_at:Date}>(
      `SELECT p.plan->>'plan_id' AS plan_id,p.plan,r.created_at FROM runs.analytic_plans p
       JOIN runs.runs r USING(tenant_id,run_id)
       WHERE p.tenant_id=$1 AND r.principal_id=$2 AND p.plan->>'plan_id'=ANY($3::text[])
       ORDER BY r.created_at DESC`,[current.tenantId,current.userId,memory.savedPlanIds]));
    return reply.send({questions:result.rows.map(row=>({planId:row.plan_id,question:row.plan.question,createdAt:row.created_at.toISOString(),sourceIds:(row.plan.scope as {source_ids:string[]}).source_ids}))});
  });
  app.post<{Params:{planId:string}}>('/api/me/saved-questions/:planId/start',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const memory=await getPersonalMemory(options.pool,{tenantId:current.tenantId,principalId:current.userId});
    if(!memory.savedPlanIds.includes(request.params.planId))return reply.code(404).send({error:'saved_question_not_found'});
    const saved=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{plan:Record<string,unknown>}>(
      `SELECT p.plan FROM runs.analytic_plans p JOIN runs.runs r USING(tenant_id,run_id)
       WHERE p.tenant_id=$1 AND r.principal_id=$2 AND p.plan->>'plan_id'=$3`,[current.tenantId,current.userId,request.params.planId]));
    const sourceIds=(saved.rows[0]?.plan.scope as {source_ids?:string[]}|undefined)?.source_ids;
    if(!saved.rowCount||!sourceIds?.length)return reply.code(404).send({error:'saved_question_not_found'});
    try{
      const sources=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{source_id:string;agent_id:string;group_id:string;group_version:number}>(
        `SELECT connection_id AS source_id,connector_agent_id AS agent_id,source_group_id AS group_id,source_group_version AS group_version
         FROM registry.connections WHERE tenant_id=$1 AND status='active' AND connection_id=ANY($2::uuid[])`,[current.tenantId,sourceIds]));
      if(sources.rowCount!==sourceIds.length)return reply.code(403).send({error:'source_not_active_or_available'});
      // The saved plan's validated steps are the starting plan: the same typed query intents (or lineage requests) run
      // again on the same sources, revalidated against current metadata and entitlements, with no model call.
      const savedSteps=(saved.rows[0]!.plan.steps as Array<{source_id:string;inputs:Record<string,unknown>}>|undefined)??[];
      const ordered=savedSteps.map(step=>sources.rows.find(row=>row.source_id===step.source_id)).filter((row):row is NonNullable<typeof row>=>Boolean(row));
      if(ordered.length!==savedSteps.length||!savedSteps.length)return reply.code(403).send({error:'source_not_active_or_available'});
      const intents=savedSteps.every(step=>'query_intent' in step.inputs)?savedSteps.map(step=>parseQueryIntent(step.inputs.query_intent)):undefined;
      const lineage=savedSteps.every(step=>'lineage_request' in step.inputs)?savedSteps.map(step=>parseLineageRequest(step.inputs.lineage_request)):undefined;
      if(!intents&&!lineage)return reply.code(409).send({error:'saved_question_has_no_typed_plan'});
      const question=String(saved.rows[0]!.plan.question);
      const conversationId=await withTenant(options.pool,current.tenantId,async(client)=>(await client.query<{conversation_id:string}>('INSERT INTO runs.conversations(tenant_id,principal_id,title) VALUES($1,$2,$3) RETURNING conversation_id',[current.tenantId,current.userId,question.slice(0,200)])).rows[0]!.conversation_id);
      const plan=await createAnalyticPlan({question,runId:randomUUID(),...(intents?{queryIntents:intents}:{lineageRequests:lineage!}),sources:ordered.map(row=>({sourceId:row.source_id,agentId:row.agent_id,groupId:row.group_id,groupVersion:row.group_version}))});
      return reply.code(201).send({...await startAnalyticRun(options.pool,{tenantId:current.tenantId,principalId:current.userId,plan,conversationId,savedReuse:true}),planId:plan.plan_id,conversationId});
    }catch(error){const code=error instanceof Error?error.message:'saved_question_start_failed';if(['principal_not_entitled','source_not_active','source_group_version_not_pinned'].includes(code))return reply.code(403).send({error:code});if(code.startsWith('analytic_plan'))return reply.code(400).send({error:code});throw error;}
  });
  app.delete<{Params:{planId:string}}>('/api/me/saved-questions/:planId',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const memory=await getPersonalMemory(options.pool,{tenantId:current.tenantId,principalId:current.userId});
    if(!memory.savedPlanIds.includes(request.params.planId))return reply.code(404).send({error:'saved_question_not_found'});
    await putPersonalMemory(options.pool,{tenantId:current.tenantId,principalId:current.userId,memory:{...memory,savedPlanIds:memory.savedPlanIds.filter(id=>id!==request.params.planId)}});
    return reply.send({deleted:true});
  });
  app.get('/api/me/reports',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const rows=await withTenant(options.pool,current.tenantId,async(client)=>{
      await client.query("SELECT set_config('app.principal_id',$1,true)",[current.userId]);
      return client.query<{report_id:string;name:string;governed_id:string;version:number;snapshot_id:string|null;run_id:string|null;created_at:Date|null}>(
        `SELECT d.report_id,d.name,d.governed_id,d.version,s.snapshot_id,s.run_id,s.created_at FROM reports.definitions d
         LEFT JOIN LATERAL(SELECT snapshot_id,run_id,created_at FROM reports.snapshots WHERE tenant_id=d.tenant_id AND report_id=d.report_id ORDER BY created_at DESC LIMIT 1)s ON true
         WHERE d.tenant_id=$1 AND d.owner_id=$2 ORDER BY d.created_at DESC`,[current.tenantId,current.userId]);
    });
    return reply.send({reports:rows.rows.map(row=>({reportId:row.report_id,name:row.name,governedId:row.governed_id,version:row.version,latestSnapshotId:row.snapshot_id,latestRunId:row.run_id,latestSnapshotAt:row.created_at?.toISOString()??null}))});
  });
  app.post<{Body:{name?:string;governedId?:string;version?:number}}>('/api/me/reports',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const {name,governedId,version}=request.body??{};
    if(typeof name!=='string'||!name.trim()||name.trim().length>120||typeof governedId!=='string'||!Number.isInteger(version)||version!<1)return reply.code(400).send({error:'invalid_report_definition'});
    try{await getApprovedGovernedVersion(options.pool,{tenantId:current.tenantId,governedId,version:version!});}
    catch(error){if(error instanceof Error&&error.message==='governed_version_not_approved')return reply.code(409).send({error:error.message});if(error instanceof Error&&error.message==='governed_version_not_found')return reply.code(404).send({error:error.message});throw error;}
    const row=await withTenant(options.pool,current.tenantId,async(client)=>{
      await client.query("SELECT set_config('app.principal_id',$1,true)",[current.userId]);
      return client.query<{report_id:string}>('INSERT INTO reports.definitions(tenant_id,owner_id,name,governed_id,version) VALUES($1,$2,$3,$4,$5) RETURNING report_id',[current.tenantId,current.userId,name.trim(),governedId,version]);
    });
    return reply.code(201).send({reportId:row.rows[0]!.report_id,name:name.trim(),governedId,version});
  });
  app.post<{Params:{reportId:string}}>('/api/me/reports/:reportId/run',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const row=await withTenant(options.pool,current.tenantId,async(client)=>{
      await client.query("SELECT set_config('app.principal_id',$1,true)",[current.userId]);
      return client.query<{governed_id:string;version:number}>('SELECT governed_id,version FROM reports.definitions WHERE tenant_id=$1 AND report_id=$2 AND owner_id=$3',[current.tenantId,request.params.reportId,current.userId]);
    });
    if(!row.rowCount)return reply.code(404).send({error:'report_not_found'});
    try{
      const approved=await getApprovedGovernedVersion(options.pool,{tenantId:current.tenantId,governedId:row.rows[0]!.governed_id,version:row.rows[0]!.version});
      const plan=AnalyticPlanSchema.parse({...approved.plan,run_id:randomUUID(),plan_hash:'0'.repeat(64)});plan.plan_hash=await hashPlan({...plan,plan_hash:''});
      const run=await startAnalyticRun(options.pool,{tenantId:current.tenantId,principalId:current.userId,plan,governed:{governedId:row.rows[0]!.governed_id,version:approved.version}});
      return reply.code(201).send({...run,reportId:request.params.reportId,version:approved.version});
    }catch(error){const code=error instanceof Error?error.message:'report_run_failed';if(code==='principal_not_entitled')return reply.code(403).send({error:code});if(['governed_version_not_found','governed_version_not_approved'].includes(code))return reply.code(409).send({error:code});throw error;}
  });
  app.get<{Params:{reportId:string;format:string}}>('/api/me/reports/:reportId/exports/:format',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const format=request.params.format as ExportFormat;if(!['pdf','xlsx','pptx'].includes(format))return reply.code(400).send({error:'unsupported_export_format'});
    const row=await withTenant(options.pool,current.tenantId,async(client)=>{
      await client.query("SELECT set_config('app.principal_id',$1,true)",[current.userId]);
      return client.query<{snapshot_id:string;run_id:string;safe_pack:SafeEvidencePack;content_hash:string}>('SELECT s.snapshot_id,s.run_id,s.safe_pack,s.content_hash FROM reports.snapshots s JOIN reports.definitions d USING(tenant_id,report_id) WHERE s.tenant_id=$1 AND s.report_id=$2 AND d.owner_id=$3 ORDER BY s.created_at DESC LIMIT 1',[current.tenantId,request.params.reportId,current.userId]);
    });
    if(!row.rowCount)return reply.code(404).send({error:'report_snapshot_not_found'});
    let rendered;
    try{rendered=await renderEvidencePack(row.rows[0]!.safe_pack,format);}
    catch(error){if(error instanceof Error&&error.message==='evidence_pdf_missing_answer_text'){request.log.error({runId:row.rows[0]!.run_id},error.message);return reply.code(500).send({error:error.message});}throw error;}
    await withTenant(options.pool,current.tenantId,async(client)=>{
      await client.query("SELECT set_config('app.principal_id',$1,true)",[current.userId]);
      await client.query('INSERT INTO reports.export_events(tenant_id,run_id,principal_id,format,content_hash) VALUES($1,$2,$3,$4,$5)',[current.tenantId,row.rows[0]!.run_id,current.userId,format,rendered.contentHash]);
    });
    return reply.type(rendered.contentType).header('content-disposition',`attachment; filename="${rendered.filename}"`).header('x-content-sha256',rendered.contentHash).send(rendered.bytes);
  });
  app.get('/api/me/schedules',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const rows=await withTenant(options.pool,current.tenantId,async(client)=>{await client.query("SELECT set_config('app.principal_id',$1,true)",[current.userId]);return client.query<{schedule_id:string;report_id:string;local_time:string;cadence:string;local_weekday:number|null;tenant_time_zone:string;next_run_at:Date;enabled:boolean}>('SELECT schedule_id,report_id,local_time::text AS local_time,cadence,local_weekday,tenant_time_zone,next_run_at,enabled FROM reports.schedules WHERE tenant_id=$1 AND owner_id=$2 ORDER BY created_at',[current.tenantId,current.userId]);});
    return reply.send({schedules:rows.rows.map((row)=>({scheduleId:row.schedule_id,reportId:row.report_id,localTime:row.local_time.slice(0,5),cadence:row.cadence,weekday:row.local_weekday,timeZone:row.tenant_time_zone,nextRunAt:row.next_run_at.toISOString(),enabled:row.enabled}))});
  });
  app.post<{Body:{reportId?:string;localTime?:string;cadence?:string;weekday?:number}}>('/api/me/schedules',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const {reportId,localTime,cadence='daily',weekday}=request.body??{};if(typeof reportId!=='string'||typeof localTime!=='string'||!['daily','weekly'].includes(cadence)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(localTime)||(cadence==='weekly'&&(!Number.isInteger(weekday)||weekday!<1||weekday!>7))||(cadence==='daily'&&weekday!==undefined))return reply.code(400).send({error:'invalid_schedule'});
    const row=await withTenant(options.pool,current.tenantId,async(client)=>{
      await client.query("SELECT set_config('app.principal_id',$1,true)",[current.userId]);
      const tenant=await client.query<{time_zone:string}>('SELECT time_zone FROM core.tenants WHERE tenant_id=$1',[current.tenantId]);const timeZone=tenant.rows[0]?.time_zone;if(!timeZone)throw new Error('tenant_not_found');
      let nextRunAt:Date;try{nextRunAt=nextScheduleInstant({after:new Date(),cadence:cadence as 'daily'|'weekly',timeZone,localTime,...(weekday===undefined?{}:{weekday})});}catch(error){if(error instanceof Error&&error.message==='schedule_local_time_does_not_exist')throw error;throw new Error('invalid_schedule');}
      return client.query<{schedule_id:string;next_run_at:Date}>(
        `WITH owned AS(SELECT report_id FROM reports.definitions WHERE tenant_id=$1 AND report_id=$2 AND owner_id=$3)
         INSERT INTO reports.schedules(tenant_id,report_id,owner_id,local_time,next_run_at,cadence,tenant_time_zone,local_weekday) SELECT $1,o.report_id,$3,$4::time,$5::timestamptz,$6,$7,$8 FROM owned o
         ON CONFLICT(tenant_id,report_id) DO UPDATE SET local_time=EXCLUDED.local_time,next_run_at=EXCLUDED.next_run_at,cadence=EXCLUDED.cadence,tenant_time_zone=EXCLUDED.tenant_time_zone,local_weekday=EXCLUDED.local_weekday,enabled=true
         RETURNING schedule_id,next_run_at`,[current.tenantId,reportId,current.userId,localTime,nextRunAt,cadence,timeZone,weekday??null]);
    });
    if(!row.rowCount)return reply.code(404).send({error:'report_not_found'});
    const timeZone=(await withTenant(options.pool,current.tenantId,client=>client.query<{time_zone:string}>('SELECT time_zone FROM core.tenants WHERE tenant_id=$1',[current.tenantId]))).rows[0]!.time_zone;
    return reply.code(201).send({scheduleId:row.rows[0]!.schedule_id,reportId,localTime,cadence,weekday:weekday??null,timeZone,nextRunAt:row.rows[0]!.next_run_at.toISOString()});
  });
  app.delete<{Params:{scheduleId:string}}>('/api/me/schedules/:scheduleId',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>{await client.query("SELECT set_config('app.principal_id',$1,true)",[current.userId]);return client.query('UPDATE reports.schedules SET enabled=false WHERE tenant_id=$1 AND schedule_id=$2 AND owner_id=$3',[current.tenantId,request.params.scheduleId,current.userId]);});
    if(!result.rowCount)return reply.code(404).send({error:'schedule_not_found'});return reply.send({disabled:true});
  });
  app.get<{Params:{runId:string};Querystring:{after?:string}}>('/api/runs/:runId/events',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const owner=await withTenant(options.pool,current.tenantId,async(client)=>client.query('SELECT 1 FROM runs.runs WHERE tenant_id=$1 AND run_id=$2 AND principal_id=$3',[current.tenantId,request.params.runId,current.userId]));
    if(!owner.rowCount)return reply.code(404).send({error:'run_not_found'});
    const lastId=request.headers['last-event-id'];const cursor=typeof lastId==='string'?lastId:request.query.after??'0';
    if(!/^\d+$/.test(cursor)||Number(cursor)>Number.MAX_SAFE_INTEGER)return reply.code(400).send({error:'invalid_event_cursor'});
    return reply.send({events:await eventsAfter(options.pool,current.tenantId,request.params.runId,Number(cursor))});
  });

  app.get('/api/sources',async(request,reply)=>{
    if(!await authenticatedSession(request))return reply.code(401).send({error:'unauthorized'});
    return reply.send({sources:availableConnectorSources()});
  });
  app.get('/api/agents',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>{
      const groups=await client.query<{group_id:string;version:number;connection_id:string;connector_type:string;agent_id:string}>('SELECT g.source_group_id AS group_id,g.version,c.connection_id,c.connector_type,c.connector_agent_id AS agent_id FROM registry.source_groups g JOIN registry.source_group_members m ON m.tenant_id=g.tenant_id AND m.source_group_id=g.source_group_id AND m.group_version=g.version AND m.valid_to IS NULL JOIN registry.connections c ON c.tenant_id=m.tenant_id AND c.connection_id=m.connection_id WHERE g.tenant_id=$1 ORDER BY g.source_group_id,c.connection_id',[current.tenantId]);
      const governed=await client.query<{governed_id:string;name:string;owner_id:string;version:number;approved_by:string|null}>('SELECT d.governed_id,d.name,d.owner_id,v.version,a.approved_by FROM registry.governed_definitions d JOIN registry.governed_versions v USING(tenant_id,governed_id) LEFT JOIN registry.governed_approvals a USING(tenant_id,governed_id,version) WHERE d.tenant_id=$1 ORDER BY d.governed_id,v.version',[current.tenantId]);
      const agents=await client.query<{agent_id:string;agent_type:string;status:string;owner_id:string|null;active_version:number}>('SELECT agent_id,agent_type,status,owner_id,active_version FROM registry.agents WHERE tenant_id=$1 ORDER BY created_at',[current.tenantId]);
      // For the Agents screen: what the ID agent found, and when each governed agent last ran (counts and times only).
      const ids=(await client.query<{fields:number;matches:number;paths:number}>(`SELECT
          (SELECT count(*) FROM graph.id_fields f WHERE f.tenant_id=$1 AND f.active)::int AS fields,
          (SELECT count(DISTINCT path_id) FROM graph.id_path_steps p WHERE p.tenant_id=$1)::int AS paths,
          (SELECT count(*) FROM graph.relationships r WHERE r.tenant_id=$1 AND r.relationship_type='SAME_AS')::int AS matches`,[current.tenantId])).rows[0]!;
      const lastRuns=new Map((await client.query<{governed_id:string;at:Date}>('SELECT governed_id,max(pinned_at) AS at FROM runs.governed_run_pins WHERE tenant_id=$1 GROUP BY governed_id',[current.tenantId])).rows.map(row=>[row.governed_id,row.at.toISOString()]));
      return{groups:groups.rows.map(row=>({groupId:row.group_id,version:row.version,connectionId:row.connection_id,connectorType:row.connector_type,agentId:row.agent_id})),governed:governed.rows.map(row=>({governedId:row.governed_id,name:row.name,ownerId:row.owner_id,version:row.version,approvedBy:row.approved_by,lastRunAt:lastRuns.get(row.governed_id)??null})),agents:agents.rows,idAgent:ids};
    });return reply.send(result);
  });
  app.get('/api/evaluation',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    return reply.send(await withTenant(options.pool,current.tenantId,async(client)=>{
      // Evaluation cases belong to one person; their policy compares app.principal_id (see the c4 evaluation test).
      await client.query("SELECT set_config('app.principal_id',$1,true)",[current.userId]);
      const result=await client.query<{question_hash:string}>("SELECT encode(question_hash,'hex') AS question_hash FROM memory.evaluation_cases WHERE tenant_id=$1 ORDER BY created_at",[current.tenantId]);return{count:result.rowCount??0,questionIds:result.rows.map(row=>row.question_hash)};}));
  });
  registerCollectionRoutes(app, options.pool, authenticatedSession);
  app.get('/api/connections',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>client.query(
      `SELECT c.connection_id,c.connector_type,c.status,c.source_ref,c.display_name,c.connector_agent_id,c.dbt_import,c.write_capable_reason,w.display_name AS warehouse_name,
        lj.state AS last_job_state,lj.updated_at AS last_job_at,lj.failure_code AS last_job_failure,lj.failed_count AS last_job_failed,lj.limited_count AS last_job_limited,
        (SELECT max(d.updated_at) FROM profiler.jobs d WHERE d.tenant_id=c.tenant_id AND d.connection_id=c.connection_id AND d.state IN ('COMPLETED','PARTIAL')) AS last_completed_at,
        -- Decision 87: a night skipped because the window closed, when nothing has run since.
        (SELECT ns.last_skipped_at FROM profiler.nightly_schedules ns WHERE ns.tenant_id=c.tenant_id AND ns.connection_id=c.connection_id
           AND ns.last_skipped_at IS NOT NULL AND ns.last_skipped_at>coalesce(lj.created_at,'-infinity'::timestamptz)) AS nightly_skipped_at,
        CASE WHEN c.connector_type='tableau' THEN (SELECT jsonb_build_object('importedAt',e.captured_at,'datasources',(e.safe_metadata->>'datasources')::int,'worksheets',(e.safe_metadata->>'worksheets')::int)
          FROM graph.evidence e WHERE e.tenant_id=c.tenant_id AND e.evidence_type='tableau_workbook' AND e.safe_metadata->>'connection_id'=c.connection_id::text ORDER BY e.captured_at DESC LIMIT 1) END AS tableau_import
       FROM registry.connections c LEFT JOIN registry.connections w ON w.tenant_id=c.tenant_id AND c.source_ref='warehouse:'||w.connection_id::text
       LEFT JOIN LATERAL (SELECT state,created_at,updated_at,failure_code,failed_count,limited_count FROM profiler.jobs j WHERE j.tenant_id=c.tenant_id AND j.connection_id=c.connection_id ORDER BY created_at DESC LIMIT 1) lj ON true
       WHERE c.tenant_id=$1 ORDER BY c.created_at DESC`,[current.tenantId]));
    // Decision 88: each connection's open new-object alerts, for the connector card and the Profile page.
    const held=await openNewObjects(options.pool,current.tenantId);
    // Decision 89: after a dbt project's warehouse changed, its card says how many sources the new warehouse does not expose.
    const changed=result.rows.filter(row=>row.connector_type==='dbt'&&row.dbt_import?.warehouseChangedAt).map(row=>row.connection_id as string);
    const notFound=changed.length?await dbtSourcesNotFound(current.tenantId,changed):new Map<string,string[]>();
    return reply.send({connections:result.rows.map((row)=>({
      connectionId:row.connection_id,
      connectorType:row.connector_type,
      writeCapableLogin:row.write_capable_reason??null,
      displayName:row.display_name,
      status:row.status,
      agentId:row.connector_agent_id,
      lastJobState:row.last_job_state,lastJobAt:row.last_job_at,lastJobFailure:row.last_job_failure,lastJobFailed:row.last_job_failed,lastJobLimited:row.last_job_limited,lastCompletedAt:row.last_completed_at,nightlySkippedAt:row.nightly_skipped_at??null,
      dbtImport:row.dbt_import,warehouseName:row.warehouse_name,tableauImport:row.tableau_import??null,
      warehouseChange:changed.includes(row.connection_id)?{changedAt:row.dbt_import.warehouseChangedAt,sourcesNotFound:(notFound.get(row.connection_id)??[]).length,modelsNeedingManifest:Number(row.dbt_import.modelsNeedingManifest??0)}:null,
      newObjects:held.filter(item=>item.connectionId===row.connection_id).map(item=>({findingId:item.findingId,schema:item.schema,status:item.status,newSchema:item.newSchema,objects:item.objects,tables:item.tables,views:item.views,functions:item.functions,procedures:item.procedures,foundAt:item.foundAt})),
    }))});
  });
  app.get('/api/analytic/sources',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{connection_id:string;connector_type:string}>(
      `SELECT c.connection_id,c.connector_type FROM registry.connections c JOIN registry.capabilities cap ON cap.tenant_id=c.tenant_id AND cap.capability_id='analytic.read'
       WHERE c.tenant_id=$1 AND c.status='active' AND cap.enabled AND cap.effect_class='READ' AND cap.active_version=1
       AND EXISTS(SELECT 1 FROM core.entitlements e WHERE e.tenant_id=c.tenant_id AND e.principal_id=$2 AND e.capability_id='analytic.read' AND e.allowed AND (e.resource_id IS NULL OR e.resource_id=c.connection_id::text))
       ORDER BY c.created_at`,[current.tenantId,current.userId]));
    return reply.send({sources:result.rows.map(row=>({id:row.connection_id,type:row.connector_type}))});
  });
  app.post<{Params:{groupId:string;connectionId:string}}>('/api/groups/:groupId/members/:connectionId',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    try{return reply.send(await moveConnectionToGroup(options.pool,{tenantId:current.tenantId,connectionId:request.params.connectionId,targetGroupId:request.params.groupId,actor:'person'}));}
    catch(error){const code=error instanceof Error?error.message:'group_move_failed';if(code==='connection_not_found'||code==='source_group_not_found')return reply.code(404).send({error:code});throw error;}
  });
  app.post<{Body:{name?:string;question?:string;sourceIds?:string[];governedId?:string;planId?:string}}>('/api/governed-agents',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const {name,question,sourceIds,governedId}=request.body??{};
    // A governed agent made from a saved question pins that question's validated typed steps, so it runs step by step
    // with no model at run time (CLAUDE.md section 7).
    if(typeof request.body?.planId==='string'){
      if(typeof name!=='string'||!name.trim()||name.length>120||!/^[0-9a-f-]{36}$/i.test(request.body.planId))return reply.code(400).send({error:'invalid_governed_draft'});
      const memory=await getPersonalMemory(options.pool,{tenantId:current.tenantId,principalId:current.userId});
      if(!memory.savedPlanIds.includes(request.body.planId))return reply.code(404).send({error:'saved_question_not_found'});
      const saved=(await withTenant(options.pool,current.tenantId,client=>client.query<{plan:{question:string;steps:Array<{source_id:string;inputs:Record<string,unknown>}>}}>(
        `SELECT p.plan FROM runs.analytic_plans p JOIN runs.runs r USING(tenant_id,run_id) WHERE p.tenant_id=$1 AND r.principal_id=$2 AND p.plan->>'plan_id'=$3`,[current.tenantId,current.userId,request.body!.planId]))).rows[0];
      if(!saved||!saved.plan.steps.every(step=>'query_intent' in step.inputs))return reply.code(409).send({error:'saved_question_has_no_typed_plan'});
      const pinned=await withTenant(options.pool,current.tenantId,client=>client.query<{source_id:string;agent_id:string;group_id:string;group_version:number}>(
        `SELECT connection_id AS source_id,connector_agent_id AS agent_id,source_group_id AS group_id,source_group_version AS group_version FROM registry.connections WHERE tenant_id=$1 AND status='active' AND connection_id=ANY($2::uuid[])`,[current.tenantId,saved.plan.steps.map(step=>step.source_id)]));
      const ordered=saved.plan.steps.map(step=>pinned.rows.find(row=>row.source_id===step.source_id));
      if(ordered.some(row=>!row))return reply.code(403).send({error:'source_not_active_or_available'});
      const plan=await createAnalyticPlan({question:saved.plan.question,runId:randomUUID(),queryIntents:saved.plan.steps.map(step=>parseQueryIntent(step.inputs.query_intent)),sources:ordered.map(row=>({sourceId:row!.source_id,agentId:row!.agent_id,groupId:row!.group_id,groupVersion:row!.group_version}))});
      return reply.code(201).send(await createGovernedDraft(options.pool,{tenantId:current.tenantId,principalId:current.userId,name:name.trim(),plan:plan as unknown as Record<string,unknown>}));
    }
    if(typeof name!=='string'||!name.trim()||typeof question!=='string'||!question.trim()||!Array.isArray(sourceIds)||!sourceIds.length||sourceIds.some((id)=>typeof id!=='string'||! /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)))return reply.code(400).send({error:'invalid_governed_draft'});
    const sources=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{source_id:string;agent_id:string;group_id:string;group_version:number}>(
      `SELECT connection_id AS source_id,connector_agent_id AS agent_id,source_group_id AS group_id,source_group_version AS group_version
       FROM registry.connections WHERE tenant_id=$1 AND status='active' AND connection_id=ANY($2::uuid[])`,[current.tenantId,sourceIds]));
    if(sources.rowCount!==new Set(sourceIds).size)return reply.code(403).send({error:'source_not_active_or_available'});
    try{const plan=await createAnalyticPlan({question,runId:randomUUID(),sources:sources.rows.map((source)=>({sourceId:source.source_id,agentId:source.agent_id,groupId:source.group_id,groupVersion:source.group_version}))});const draft=await createGovernedDraft(options.pool,{tenantId:current.tenantId,principalId:current.userId,name,plan, ...(governedId?{governedId}:{})});return reply.code(201).send(draft);}
    catch(error){const code=error instanceof Error?error.message:'governed_draft_failed';if(['governed_definition_not_found','governed_definition_forbidden'].includes(code))return reply.code(404).send({error:code});if(code.startsWith('invalid_'))return reply.code(400).send({error:code});throw error;}
  });
  app.post<{Params:{governedId:string};Body:{version?:number}}>('/api/governed-agents/:governedId/approve',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!Number.isInteger(request.body?.version)||request.body!.version!<1)return reply.code(400).send({error:'invalid_governed_version'});
    try{return reply.send(await approveGovernedVersion(options.pool,{tenantId:current.tenantId,principalId:current.userId,governedId:request.params.governedId,version:request.body!.version!}));}
    catch(error){const code=error instanceof Error?error.message:'governed_approval_failed';if(code==='governed_self_approval_not_allowed')return reply.code(403).send({error:code});if(code==='governed_version_not_found')return reply.code(404).send({error:code});throw error;}
  });
  app.post<{Params:{governedId:string};Body:{version?:number}}>('/api/governed-agents/:governedId/runs',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!Number.isInteger(request.body?.version)||request.body!.version!<1)return reply.code(400).send({error:'invalid_governed_version'});
    try{
      const approved=await getApprovedGovernedVersion(options.pool,{tenantId:current.tenantId,governedId:request.params.governedId,version:request.body!.version!});
      const plan=AnalyticPlanSchema.parse({...approved.plan,run_id:randomUUID(),plan_hash:'0'.repeat(64)});
      plan.plan_hash=await hashPlan({...plan,plan_hash:''});
      const run=await startAnalyticRun(options.pool,{tenantId:current.tenantId,principalId:current.userId,plan,governed:{governedId:request.params.governedId,version:approved.version}});
      return reply.code(201).send({...run,governedId:request.params.governedId,version:approved.version});
    }catch(error){const code=error instanceof Error?error.message:'governed_run_failed';if(['governed_version_not_found','governed_version_not_approved'].includes(code))return reply.code(404).send({error:code});if(code==='principal_not_entitled')return reply.code(403).send({error:code});if(code==='governed_plan_mismatch'||code.startsWith('analytic_plan'))return reply.code(400).send({error:code});throw error;}
  });
  app.post<{Body:{draftConnectionId?:string;sourceId?:string;connectorType?:string;displayName?:string;warehouseConnectionId?:string;snowflake?:Partial<SnowflakeCredential>;databricks?:Partial<DatabricksCredential>;credential?:{host?:string;port?:number;database?:string;username?:string;password?:string;sslMode?:string;trustServerCertificate?:boolean}}}>('/api/connections',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const source=request.body?.sourceId?availableConnectorSources().find((item)=>item.id===request.body?.sourceId):undefined;
    if(request.body?.sourceId&&!source)return reply.code(400).send({error:'connector_source_not_found'});
    const connectorType=source?.type??request.body?.connectorType;
    if(connectorType!=='postgres'&&connectorType!=='sql_server'&&connectorType!=='snowflake'&&connectorType!=='databricks'&&connectorType!=='excel'&&connectorType!=='dbt'&&connectorType!=='tableau')return reply.code(400).send({error:'connector_type_unsupported'});
    if(unavailable.has(connectorType))return reply.code(403).send({error:'not_available_yet'});
    const displayName=(request.body?.displayName??source?.name??'').trim();if(displayName.length<1||displayName.length>120)return reply.code(400).send({error:'connection_name_invalid'});
    if(source){const draft=await createConnectionDraft(options.pool,{tenantId:current.tenantId,connectorType:source.type as ConnectorType,sourceRef:source.id});await withTenant(options.pool,current.tenantId,client=>client.query('UPDATE registry.connections SET display_name=$3 WHERE tenant_id=$1 AND connection_id=$2',[current.tenantId,draft.connectionId,displayName]));return reply.code(201).send({connectionId:draft.connectionId,status:'draft',connectorType:source.type,sourceName:displayName});}
    if(connectorType==='dbt'){
      // A dbt project is read from its uploaded artifacts and linked to the warehouse connection it builds into.
      const warehouseId=request.body?.warehouseConnectionId;
      if(typeof warehouseId!=='string'||!/^[0-9a-f-]{36}$/i.test(warehouseId))return reply.code(400).send({error:'dbt_warehouse_required'});
      const draft=await withTenant(options.pool,current.tenantId,async(client)=>{
        const warehouse=await client.query("SELECT 1 FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2 AND status='active' AND connector_type IN ('postgres','sql_server','snowflake','databricks')",[current.tenantId,warehouseId]);
        if(!warehouse.rowCount)return null;
        return (await client.query<{connection_id:string}>("INSERT INTO registry.connections(tenant_id,connector_type,status,display_name,source_ref) VALUES($1,'dbt','draft',$2,$3) RETURNING connection_id",[current.tenantId,displayName,`warehouse:${warehouseId}`])).rows[0]!;
      });
      if(!draft)return reply.code(400).send({error:'dbt_warehouse_not_found'});
      return reply.code(201).send({connectionId:draft.connection_id,status:'draft',connectorType,sourceName:displayName});
    }
    if(connectorType==='tableau'){
      // A Tableau workbook is read from its uploaded .twb and linked to the warehouse its data sources read (S8).
      const warehouseId=request.body?.warehouseConnectionId;
      if(typeof warehouseId!=='string'||!/^[0-9a-f-]{36}$/i.test(warehouseId))return reply.code(400).send({error:'tableau_warehouse_required'});
      const draft=await withTenant(options.pool,current.tenantId,async(client)=>{
        const warehouse=await client.query("SELECT 1 FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2 AND status='active' AND connector_type IN ('postgres','sql_server','snowflake','databricks')",[current.tenantId,warehouseId]);
        if(!warehouse.rowCount)return null;
        return (await client.query<{connection_id:string}>("INSERT INTO registry.connections(tenant_id,connector_type,status,display_name,source_ref) VALUES($1,'tableau','draft',$2,$3) RETURNING connection_id",[current.tenantId,displayName,`warehouse:${warehouseId}`])).rows[0]!;
      });
      if(!draft)return reply.code(400).send({error:'tableau_warehouse_not_found'});
      return reply.code(201).send({connectionId:draft.connection_id,status:'draft',connectorType,sourceName:displayName});
    }
    if(connectorType==='excel'){
      const draft=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{connection_id:string}>("INSERT INTO registry.connections(tenant_id,connector_type,status,display_name) VALUES($1,'excel','draft',$2) RETURNING connection_id",[current.tenantId,displayName]));
      return reply.code(201).send({connectionId:draft.rows[0]!.connection_id,status:'draft',connectorType,sourceName:displayName});
    }
    if(connectorType==='databricks'){
      // Decision 73: workspace host, SQL warehouse HTTP path, catalog, optional schema scope, and a personal access token
      // or OAuth machine-to-machine client. Encrypted at rest, never returned.
      const given=request.body?.databricks;const problem=databricksCredentialProblem(given);if(problem)return reply.code(400).send({error:problem});
      const secret:DatabricksCredential={host:given!.host!,httpPath:given!.httpPath!,catalog:given!.catalog!,schemas:given!.schemas?.length?given!.schemas:null,authMethod:given!.authMethod!,...(given!.authMethod==='pat'?{token:given!.token!}:{clientId:given!.clientId!,clientSecret:given!.clientSecret!})};
      const encrypted=encryptConnectionSecret(secret);
      const id=await saveDraft(current.tenantId,'databricks',displayName,encrypted,request.body?.draftConnectionId);
      return reply.code(201).send({connectionId:id,status:'draft',connectorType,sourceName:displayName});
    }
    if(connectorType==='snowflake'){
      // Decision 73: account, warehouse, database, optional role, user, and a key pair (default) or password. Encrypted
      // at rest, never returned.
      const given=request.body?.snowflake;const problem=snowflakeCredentialProblem(given);if(problem)return reply.code(400).send({error:problem});
      const secret:SnowflakeCredential={account:given!.account!,warehouse:given!.warehouse!,database:given!.database!,role:given!.role||null,username:given!.username!,authMethod:given!.authMethod!,...(given!.authMethod==='password'?{password:given!.password!}:{privateKey:given!.privateKey!,...(given!.passphrase?{passphrase:given!.passphrase}:{})})};
      const encrypted=encryptConnectionSecret(secret);
      const id=await saveDraft(current.tenantId,'snowflake',displayName,encrypted,request.body?.draftConnectionId);
      return reply.code(201).send({connectionId:id,status:'draft',connectorType,sourceName:displayName});
    }
    const input=request.body?.credential;
    if(connectorType==='sql_server'){
      if(!input?.host||input.host.length>253||!Number.isInteger(input.port)||input.port!<1||input.port!>65535||!input.database||input.database.length>128||!input.username||input.username.length>128||!input.password||input.password.length>1024||typeof input.trustServerCertificate!=='boolean')return reply.code(400).send({error:'sqlserver_credentials_invalid'});
      if(input.trustServerCertificate&&!['localhost','127.0.0.1','::1'].includes(input.host.toLowerCase()))return reply.code(400).send({error:'sqlserver_certificate_override_local_only'});
    }else{
      const sslMode=input?.sslMode??'require';
      if(!input?.host||input.host.length>253||!Number.isInteger(input.port)||input.port!<1||input.port!>65535||!input.database||input.database.length>63||!input.username||input.username.length>128||!input.password||input.password.length>1024||!['disable','require','verify-full'].includes(sslMode))return reply.code(400).send({error:'postgres_credentials_invalid'});
    }
    const encrypted=connectorType==='sql_server'
      ?encryptConnectionSecret({host:input!.host!,port:input!.port!,database:input!.database!,username:input!.username!,password:input!.password!,trustServerCertificate:input!.trustServerCertificate!})
      :encryptConnectionSecret({host:input!.host!,port:input!.port!,database:input!.database!,username:input!.username!,password:input!.password!,sslMode:input!.sslMode??'require'});
    const draft={id:await saveDraft(current.tenantId,connectorType,displayName,encrypted,request.body?.draftConnectionId)};
    return reply.code(201).send({connectionId:draft.id,status:'draft',connectorType,sourceName:displayName});
  });
  // Decision 89: the Manage panel. Viewing needs a session; every change needs the tenant admin right and is audited.
  const tenantAdmin=async(tenantId:string,userId:string)=>Boolean((await withTenant(options.pool,tenantId,client=>client.query("SELECT 1 FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='tenant.admin' AND allowed AND resource_id IS NULL LIMIT 1",[tenantId,userId]))).rowCount);
  /** What may change in Manage: the password, key, user and role. Anything that names the source (host, port, account,
   *  warehouse, database, catalog) would make it a different source carrying the old history. */
  const CREDENTIAL_FIELDS:Record<string,string[]>={postgres:['username','password'],sql_server:['username','password'],
    snowflake:['username','role','authMethod','password','privateKey','passphrase'],databricks:['authMethod','token','clientId','clientSecret']};
  const IDENTITY_FIELDS:Record<string,string[]>={postgres:['host','port','database','username','sslMode'],sql_server:['host','port','database','username'],
    snowflake:['account','warehouse','database','role','username','authMethod'],databricks:['host','httpPath','catalog','authMethod','clientId']};
  const storedSecret=async(tenantId:string,connectionId:string)=>{
    const row=(await withTenant(options.pool,tenantId,client=>client.query<{connector_type:string;status:string;display_name:string;source_ref:string|null;ciphertext:Buffer|null;nonce:Buffer|null;auth_tag:Buffer|null}>(
      `SELECT c.connector_type,c.status,c.display_name,c.source_ref,s.ciphertext,s.nonce,s.auth_tag FROM registry.connections c
       LEFT JOIN LATERAL (SELECT ciphertext,nonce,auth_tag FROM registry.connection_secrets WHERE tenant_id=c.tenant_id AND connection_id=c.connection_id ORDER BY secret_version DESC LIMIT 1) s ON true
       WHERE c.tenant_id=$1 AND c.connection_id=$2`,[tenantId,connectionId]))).rows[0];
    if(!row)return null;
    const secret=row.ciphertext&&row.nonce&&row.auth_tag&&CREDENTIAL_FIELDS[row.connector_type]&&!row.source_ref
      ?decryptConnectionSecret<Record<string,unknown>>({version:1,ciphertext:row.ciphertext.toString('base64'),nonce:row.nonce.toString('base64'),authTag:row.auth_tag.toString('base64')}):null;
    return {...row,secret};
  };
  // Decision 89 amended (7 Dec 2026): the warehouse a dbt or Tableau connection is built on, and the warehouses it could
  // move to (active connections of a type it can read).
  const WAREHOUSE_TYPES:Record<'dbt'|'tableau',string[]>={dbt:['postgres','sql_server','snowflake','databricks'],tableau:['postgres','sql_server','snowflake','databricks']};
  async function manageWarehouse(client:PoolClient,tenantId:string,connectionId:string,type:'dbt'|'tableau'){
    const current=(await client.query<{id:string|null;name:string|null;type:string|null}>(
      `SELECT w.connection_id AS id,coalesce(nullif(w.display_name,''),w.connector_type) AS name,w.connector_type AS type FROM registry.connections c
       LEFT JOIN registry.connections w ON w.tenant_id=c.tenant_id AND 'warehouse:'||w.connection_id::text=c.source_ref WHERE c.tenant_id=$1 AND c.connection_id=$2`,[tenantId,connectionId])).rows[0];
    const choices=(await client.query<{id:string;name:string;type:string}>(
      `SELECT connection_id AS id,coalesce(nullif(display_name,''),connector_type) AS name,connector_type AS type FROM registry.connections
       WHERE tenant_id=$1 AND status='active' AND connector_type=ANY($2::text[]) ORDER BY 2`,[tenantId,WAREHOUSE_TYPES[type]])).rows;
    return {current:current?.id?{id:current.id,name:current.name,type:current.type}:null,choices:choices.filter(choice=>choice.id!==current?.id)};
  }
  app.get<{Params:{connectionId:string}}>('/api/connections/:connectionId/manage',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.connectionId))return reply.code(404).send({error:'connection_not_found'});
    const found=await storedSecret(current.tenantId,request.params.connectionId);if(!found||found.status!=='active')return reply.code(404).send({error:'connection_not_found'});
    // The source's identity without any secret: names only, so a person can see what this connection points at.
    const identity=found.secret?Object.fromEntries((IDENTITY_FIELDS[found.connector_type]??[]).filter(key=>found.secret![key]!==undefined&&found.secret![key]!==null&&found.secret![key]!=='').map(key=>[key,found.secret![key]])):null;
    const scope=await withTenant(options.pool,current.tenantId,async client=>{
      const counts=(await client.query<{profiled:number;list_only:number;excluded:number;inaccessible:number}>(
        `SELECT count(*) FILTER (WHERE scope_mode='profile' AND state<>'INACCESSIBLE')::int AS profiled,count(*) FILTER (WHERE scope_mode='list_only')::int AS list_only,
           count(*) FILTER (WHERE scope_mode='exclude')::int AS excluded,count(*) FILTER (WHERE state='INACCESSIBLE')::int AS inaccessible
         FROM profiler.job_objects WHERE tenant_id=$1 AND job_id=(SELECT job_id FROM profiler.jobs WHERE tenant_id=$1 AND connection_id=$2 AND state IN ('COMPLETED','PARTIAL') AND phase IS NOT NULL ORDER BY created_at DESC LIMIT 1)`,
        [current.tenantId,request.params.connectionId])).rows[0];
      const policy=(await client.query<{policy:{newObjects?:string}}>('SELECT policy FROM registry.connection_controls WHERE tenant_id=$1 AND connection_id=$2',[current.tenantId,request.params.connectionId])).rows[0]?.policy;
      return {profiled:counts?.profiled??0,listOnly:counts?.list_only??0,excluded:counts?.excluded??0,inaccessible:counts?.inaccessible??0,holdNewObjects:(policy?.newObjects??'rules')!=='rules'};
    });
    const admin=await tenantAdmin(current.tenantId,current.userId);
    // Decision 99: who can ask about this source. The member list is sent only to those who may change it.
    const askAccess=(ASKABLE_TYPES as readonly string[]).includes(found.connector_type)?await withTenant(options.pool,current.tenantId,async client=>{
      const mode=(await client.query<{ask_access:AskAccessMode}>('SELECT ask_access FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2',[current.tenantId,request.params.connectionId])).rows[0]?.ask_access??'workspace';
      const ownerId=await sourceOwner(client,current.tenantId,request.params.connectionId);const canChange=admin||ownerId===current.userId;
      const chosen=await askers(client,current.tenantId,request.params.connectionId);
      return {mode,ownerId,canChange,canAsk:chosen.includes(current.userId),askers:canChange?chosen:[],members:canChange?await workspaceMembers(client,current.tenantId):[]};
    }):null;
    return reply.send({connectionId:request.params.connectionId,displayName:found.display_name,connectorType:found.connector_type,identity,
      credentialFields:found.secret?CREDENTIAL_FIELDS[found.connector_type]:[],admin,scope,askAccess,
      warehouse:['dbt','tableau'].includes(found.connector_type)?await withTenant(options.pool,current.tenantId,client=>manageWarehouse(client,current.tenantId,request.params.connectionId,found.connector_type as 'dbt'|'tableau')):null});
  });
  // Decision 99 (K44): who can ask about a source, set by a workspace admin or the source's owner. It grants asking
  // only; every change is an activity event with who gained and lost access.
  app.put<{Params:{connectionId:string};Body:{mode?:unknown;members?:unknown}}>('/api/connections/:connectionId/ask-access',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const mode=request.body?.mode;const chosen=request.body?.members??[];
    if((mode!=='workspace'&&mode!=='selected')||!Array.isArray(chosen)||chosen.length>1000||chosen.some(id=>typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)))return reply.code(400).send({error:'ask_access_invalid'});
    const admin=await tenantAdmin(current.tenantId,current.userId);
    const result=await withTenant(options.pool,current.tenantId,async client=>{
      const row=(await client.query<{status:string;connector_type:string}>('SELECT status,connector_type FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2 FOR UPDATE',[current.tenantId,request.params.connectionId])).rows[0];
      if(!row||row.status!=='active')return {error:'connection_not_found',status:404} as const;
      const ownerId=await sourceOwner(client,current.tenantId,request.params.connectionId);
      if(!admin&&ownerId!==current.userId)return {error:'ask_access_change_not_allowed',status:403} as const;
      // dbt and BI connections are read for lineage, never asked about, so they have no such setting.
      if(!(ASKABLE_TYPES as readonly string[]).includes(row.connector_type))return {error:'ask_access_not_applicable',status:400} as const;
      const members=new Set((await workspaceMembers(client,current.tenantId)).map(member=>member.userId));
      const picked=[...new Set(chosen as string[])];
      if(picked.some(id=>!members.has(id)))return {error:'ask_access_member_unknown',status:400} as const;
      const changed=await setAskAccess(client,{tenantId:current.tenantId,connectionId:request.params.connectionId,mode,chosen:mode==='selected'?picked:[],ownerId});
      await client.query("INSERT INTO core.activity_events(tenant_id,event_type,principal_id,connector_id,connector_type,safe_details) VALUES($1,'source_ask_access_changed',$2,$3,$4,$5::jsonb)",
        [current.tenantId,current.userId,request.params.connectionId,row.connector_type,JSON.stringify({mode,added:changed.added,removed:changed.removed})]);
      return {mode,askers:await askers(client,current.tenantId,request.params.connectionId),...changed};
    });
    if('status' in result&&typeof result.status==='number')return reply.code(result.status).send({error:result.error});
    return reply.send(result);
  });
  app.patch<{Params:{connectionId:string};Body:{displayName?:string}}>('/api/connections/:connectionId',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.connectionId))return reply.code(404).send({error:'connection_not_found'});
    const name=typeof request.body?.displayName==='string'?request.body.displayName.trim():'';
    if(!name||name.length>120)return reply.code(400).send({error:'invalid_connection_name'});
    if(!await tenantAdmin(current.tenantId,current.userId))return reply.code(403).send({error:'tenant_admin_required'});
    const renamed=await withTenant(options.pool,current.tenantId,async client=>{
      const updated=await client.query("UPDATE registry.connections SET display_name=$3 WHERE tenant_id=$1 AND connection_id=$2 AND status='active' RETURNING connection_id",[current.tenantId,request.params.connectionId,name]);
      if(!updated.rowCount)return false;
      await client.query("INSERT INTO core.activity_events(tenant_id,event_type,principal_id,connector_id) VALUES($1,'connection_renamed',$2,$3)",[current.tenantId,current.userId,request.params.connectionId]);
      return true;
    });
    return renamed?reply.send({connectionId:request.params.connectionId,displayName:name}):reply.code(404).send({error:'connection_not_found'});
  });
  app.post<{Params:{connectionId:string};Body:{change?:Record<string,unknown>;connectAnyway?:boolean}}>('/api/connections/:connectionId/credentials',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.connectionId))return reply.code(404).send({error:'connection_not_found'});
    if(!await tenantAdmin(current.tenantId,current.userId))return reply.code(403).send({error:'tenant_admin_required'});
    const found=await storedSecret(current.tenantId,request.params.connectionId);
    if(!found||found.status!=='active')return reply.code(404).send({error:'connection_not_found'});
    if(!found.secret)return reply.code(400).send({error:'connection_has_no_credentials'});
    const change=request.body?.change;const allowed=CREDENTIAL_FIELDS[found.connector_type]!;
    if(!change||typeof change!=='object'||!Object.keys(change).length)return reply.code(400).send({error:'invalid_credential_change'});
    if(Object.keys(change).some(key=>!allowed.includes(key)))return reply.code(400).send({error:'connection_identity_fixed'});
    if(Object.values(change).some(value=>typeof value!=='string'||value.length>20_000))return reply.code(400).send({error:'invalid_credential_change'});
    const merged:Record<string,unknown>={...found.secret,...change};
    // Switching how Snowflake or Databricks signs in drops the other method's secret.
    if(found.connector_type==='snowflake'){if(merged.authMethod==='password'){delete merged.privateKey;delete merged.passphrase;}else delete merged.password;if(merged.role==='')merged.role=null;}
    if(found.connector_type==='databricks'){if(merged.authMethod==='pat'){delete merged.clientId;delete merged.clientSecret;}else delete merged.token;}
    const problem=found.connector_type==='snowflake'?snowflakeCredentialProblem(merged as Parameters<typeof snowflakeCredentialProblem>[0])
      :found.connector_type==='databricks'?databricksCredentialProblem(merged as Parameters<typeof databricksCredentialProblem>[0])
      :!merged.username||String(merged.username).length>128||!merged.password||String(merged.password).length>1024?'invalid_credential_change':null;
    if(problem)return reply.code(400).send({error:problem});
    // Nothing is saved unless the connection test passes with the new credential.
    let connector:ReadOnlyConnector|undefined;let checked:ConnectionTestResult;
    try{connector=await connectorForConnection(current.tenantId,request.params.connectionId,merged);checked=await connector.test();}
    catch(error){await connector?.close?.().catch(()=>undefined);return testFailed(error,reply,request.params.connectionId);}
    await connector.close?.().catch(()=>undefined);
    if(!checked.ok)return reply.code(400).send({error:'connection_test_failed'});
    if(!checked.readOnly&&request.body?.connectAnyway!==true)return reply.code(409).send({error:'connection_write_capable_unconfirmed',writeAccess:checked.writeAccess});
    const encrypted=encryptConnectionSecret(merged);
    await withTenant(options.pool,current.tenantId,async client=>{
      await client.query(`INSERT INTO registry.connection_secrets(tenant_id,connection_id,secret_version,ciphertext,nonce,auth_tag)
        SELECT $1,$2,coalesce(max(secret_version),0)+1,$3,$4,$5 FROM registry.connection_secrets WHERE tenant_id=$1 AND connection_id=$2`,
        [current.tenantId,request.params.connectionId,Buffer.from(encrypted.ciphertext,'base64'),Buffer.from(encrypted.nonce,'base64'),Buffer.from(encrypted.authTag,'base64')]);
      await client.query(`UPDATE registry.connections SET write_capable_reason=$3,write_capable_accepted_by=$4,write_capable_accepted_at=CASE WHEN $3::text IS NULL THEN NULL ELSE clock_timestamp() END WHERE tenant_id=$1 AND connection_id=$2`,
        [current.tenantId,request.params.connectionId,checked.readOnly?null:checked.writeAccess?.reason??'write_capable',checked.readOnly?null:current.userId]);
      await client.query("INSERT INTO core.activity_events(tenant_id,event_type,principal_id,connector_id) VALUES($1,'connection_credentials_replaced',$2,$3)",[current.tenantId,current.userId,request.params.connectionId]);
    });
    // The cached connector still holds the old credential.
    const key=JSON.stringify([current.tenantId,request.params.connectionId]);const cached=postgresConnectors.get(key);postgresConnectors.delete(key);await (cached?.connector as {close?:()=>Promise<void>}|undefined)?.close?.().catch(()=>undefined);
    return reply.send({status:'replaced',readOnly:checked.readOnly});
  });
  app.post<{Params:{connectionId:string}}>('/api/connections/:connectionId/test',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const draft=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{status:string}>('SELECT status FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2',[current.tenantId,request.params.connectionId]));
    if(draft.rows[0]?.status!=='draft')return reply.code(404).send({error:'connection_draft_not_found'});
    try{return reply.send(await (await connectorForConnection(current.tenantId,request.params.connectionId)).test());}catch(error){return testFailed(error,reply,request.params.connectionId);}
  });
  // The add flow's scope step: the source's catalog (names and types only, read from the information schema; nothing is
  // profiled, sampled or stored) so the person chooses what to profile before activation.
  app.get<{Params:{connectionId:string}}>('/api/connections/:connectionId/catalog',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.connectionId))return reply.code(404).send({error:'connection_not_found'});
    const row=(await withTenant(options.pool,current.tenantId,client=>client.query<{status:string;connector_type:string}>('SELECT status,connector_type FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2',[current.tenantId,request.params.connectionId]))).rows[0];
    if(!row||!['draft','active'].includes(row.status)||!['postgres','sql_server','snowflake','databricks','excel'].includes(row.connector_type))return reply.code(404).send({error:'connection_not_found'});
    try{
      const found=await (await connectorForConnection(current.tenantId,request.params.connectionId)).discover({mode:'profile'});
      const objects=[...found.objects.map(object=>({qualifiedName:object.qualifiedName,type:object.type})),...found.listOnlyObjects,...found.excludedObjects]
        .sort((a,b)=>a.qualifiedName.localeCompare(b.qualifiedName));
      return reply.send({objects});
    }catch(error){return testFailed(error,reply,request.params.connectionId);}
  });
  // Decision 57: activation creates the connection and its agent, queues the discovery profile and returns at once. The
  // profile runs in the worker; the Profile page shows its progress. A repeated or concurrent activation (a double click,
  // a retry after a slow network) returns the same connection and job, never an error.
  app.post<{Params:{connectionId:string};Body:{scope?:Array<{qualifiedName:string;objectType:string;scopeMode:'profile'|'list_only'|'exclude'}>;connectAnyway?:boolean}}>('/api/connections/:connectionId/activate',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.connectionId))return reply.code(404).send({error:'connection_not_found'});
    const read=()=>withTenant(options.pool,current.tenantId,async(client)=>(await client.query<{source_ref:string|null;connector_type:string;display_name:string;status:string;agent_id:string|null}>('SELECT source_ref,connector_type,display_name,status,connector_agent_id AS agent_id FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2',[current.tenantId,request.params.connectionId])).rows[0]);
    const activeResult=async(row:{display_name:string;agent_id:string|null})=>{
      const job=await withTenant(options.pool,current.tenantId,async(client)=>await latestDiscovery(client,current.tenantId,request.params.connectionId)??await queueDiscovery(client,current.tenantId,request.params.connectionId));
      return {connectionId:request.params.connectionId,agentId:row.agent_id,sourceName:row.display_name,jobId:job.jobId,jobState:job.state};
    };
    const row=await read();
    if(!row||!['postgres','sql_server','snowflake','databricks','excel'].includes(row.connector_type))return reply.code(404).send({error:'connection_not_found'});
    if(row.status==='active')return reply.send(await activeResult(row));
    if(row.status!=='draft')return reply.code(409).send({error:'connection_retired'});
    let checked:ConnectionTestResult;try{checked=await (await connectorForConnection(current.tenantId,request.params.connectionId)).test();if(!checked.ok)return reply.code(400).send({error:'connection_test_failed'});}catch(error){return testFailed(error,reply,request.params.connectionId);}
    // Decision 75: a login that can create, change or own objects is connected only after the person chose "Connect anyway".
    if(!checked.readOnly&&request.body?.connectAnyway!==true)return reply.code(409).send({error:'connection_write_capable_unconfirmed',writeAccess:checked.writeAccess});
    const scope=request.body?.scope??[];
    let activated:{connectionId:string;agentId:string};
    try{activated=await activateConnection(options.pool,{tenantId:current.tenantId,principalId:current.userId,connectorType:row.connector_type as 'postgres'|'sql_server'|'snowflake'|'databricks'|'excel',connectionId:request.params.connectionId,...(row.source_ref?{sourceRef:row.source_ref}:{}),scope,...(checked.readOnly?{}:{writeCapable:checked.writeAccess})});}
    catch(error){
      // Another request activated it while this one was testing the connection: answer with that result.
      if(error instanceof Error&&error.message==='connection_draft_invalid'){const now=await read();if(now?.status==='active')return reply.send(await activeResult(now));}
      if(error instanceof Error&&error.message==='connector_allowance_exceeded')return reply.code(409).send({error:'connector_allowance_exceeded'});
      throw error;
    }
    await withTenant(options.pool,current.tenantId,async(client)=>{
      await client.query("INSERT INTO registry.capabilities(tenant_id,capability_id,active_version,effect_class,effect_safety,enabled) VALUES($1,'analytic.read',1,'READ','not_applicable',true) ON CONFLICT(tenant_id,capability_id) DO UPDATE SET enabled=true,effect_class='READ',effect_safety='not_applicable'",[current.tenantId]);
      await client.query("INSERT INTO registry.capability_versions(tenant_id,capability_id,version,input_schema,output_schema) VALUES($1,'analytic.read',1,'{}'::jsonb,'{}'::jsonb) ON CONFLICT DO NOTHING",[current.tenantId]);
      // Decision 99: the owner may ask, and everyone else too while the source is shared with the whole workspace.
      await grantOnActivation(client,current.tenantId,activated.connectionId,current.userId);
    });
    const job=await withTenant(options.pool,current.tenantId,client=>queueDiscovery(client,current.tenantId,activated.connectionId));
    return reply.send({connectionId:activated.connectionId,agentId:activated.agentId,sourceName:row.display_name,jobId:job.jobId,jobState:job.state});
  });
  // Bug 6: run (or retry) the profile of an active connection in the background. An open job is returned, never doubled.
  app.post<{Params:{connectionId:string}}>('/api/connections/:connectionId/profile-jobs',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.connectionId))return reply.code(404).send({error:'connection_not_found'});
    const job=await withTenant(options.pool,current.tenantId,async(client)=>{
      const row=(await client.query<{status:string;connector_type:string}>('SELECT status,connector_type FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2',[current.tenantId,request.params.connectionId])).rows[0];
      if(!row||row.status!=='active'||!['postgres','sql_server','snowflake','databricks','excel'].includes(row.connector_type))return null;
      return queueDiscovery(client,current.tenantId,request.params.connectionId);
    });
    if(!job)return reply.code(404).send({error:'connection_not_found'});
    return reply.code(202).send({jobId:job.jobId,jobState:job.state});
  });
  app.post<{Params:{connectionId:string};Body:{jobType?:'profile'|'nightly'}}>('/api/connections/:connectionId/discover',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const connection=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{source_ref:string|null;status:string}>(
      'SELECT source_ref,status FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2',[current.tenantId,request.params.connectionId]));
    const row=connection.rows[0];if(!row||row.status!=='active')return reply.code(404).send({error:'active_connection_not_found'});
    if(request.body?.jobType&&!['profile','nightly'].includes(request.body.jobType))return reply.code(400).send({error:'invalid_job_type'});
    // K10: checked up front (a missing workbook file is answered at once), then queued for the worker; never run in the request.
    try{await connectorForConnection(current.tenantId,request.params.connectionId);}
    catch(error){if(error instanceof Error&&error.message==='artifact_file_missing')return reply.code(409).send(WORKBOOK_FILE_MISSING);throw error;}
    const job=await withTenant(options.pool,current.tenantId,client=>queueProfileJob(client,current.tenantId,request.params.connectionId,request.body?.jobType??'profile'));
    return reply.code(202).send({jobId:job.jobId,jobState:job.state,jobType:job.jobType,queued:job.queued});
  });
  app.get<{Params:{connectionId:string}}>('/api/connections/:connectionId/profile',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>client.query(PROFILE_JOB_SQL,[current.tenantId,request.params.connectionId]));
    // Each object in one bucket (7 Dec 2026: 32 unreadable objects showed as both listed only and not accessible):
    // listed only and excluded are what scope says for objects this login can read; not accessible stays its own count.
    const job=result.rows[0] as {job_id?:string}|undefined;
    const buckets=job?.job_id?(await withTenant(options.pool,current.tenantId,client=>client.query<{list_only_count:number;excluded_count:number}>(
      `SELECT count(*) FILTER (WHERE scope_mode='list_only' AND state<>'INACCESSIBLE')::int AS list_only_count,count(*) FILTER (WHERE scope_mode='exclude' AND state<>'INACCESSIBLE')::int AS excluded_count
       FROM profiler.job_objects WHERE tenant_id=$1 AND job_id=$2`,[current.tenantId,job.job_id]))).rows[0]:undefined;
    const classifications=await withTenant(options.pool,current.tenantId,client=>client.query<{qualified_name:string;display_name:string;sensitivity_tags:string[];sensitivity_evidence:unknown;object_name:string;object_type:'table'|'view';built_on:string[]}>(
      // Each field with its object (a view if the source defines it as one) so the Profile page can group by object.
      `SELECT a.qualified_name,left(a.qualified_name,length(a.qualified_name)-length(p.field_name))||coalesce(p.display_name,p.field_name) AS display_name,p.sensitivity_tags,p.sensitivity_evidence,
         d.qualified_name AS object_name,CASE WHEN EXISTS(SELECT 1 FROM graph.definitions v WHERE v.tenant_id=a.tenant_id AND v.source_id=a.source_id AND v.qualified_name=d.qualified_name AND v.kind IN ('view','materialized_view')) THEN 'view' ELSE 'table' END AS object_type,
         -- The tables a view is built on, from its parsed lineage (current table-level flow edges, either direction).
         ARRAY(SELECT DISTINCT o.qualified_name FROM graph.relationships r JOIN graph.assets o ON o.tenant_id=r.tenant_id AND o.asset_id=CASE WHEN r.to_asset_id=d.asset_id THEN r.from_asset_id ELSE r.to_asset_id END
           WHERE r.tenant_id=a.tenant_id AND r.relationship_type='DERIVES_FROM' AND r.granularity='dataset' AND (r.to_asset_id=d.asset_id OR r.from_asset_id=d.asset_id)
             AND EXISTS(SELECT 1 FROM graph.assertions x WHERE x.tenant_id=r.tenant_id AND x.relationship_id=r.relationship_id AND x.valid_to IS NULL)) AS built_on
       FROM graph.assets a JOIN LATERAL(SELECT sensitivity_tags,sensitivity_evidence,display_name,field_name FROM profiler.field_profiles WHERE tenant_id=a.tenant_id AND asset_id=a.asset_id ORDER BY profile_version DESC LIMIT 1) p ON true
       CROSS JOIN LATERAL(SELECT c.from_asset_id FROM graph.relationships c WHERE c.tenant_id=a.tenant_id AND c.family='structural' AND c.relationship_type='CONTAINS' AND c.to_asset_id=a.asset_id LIMIT 1) c
       JOIN graph.assets d ON d.tenant_id=a.tenant_id AND d.asset_id=c.from_asset_id
       WHERE a.tenant_id=$1 AND a.source_id=$2 AND a.asset_type='field' AND a.active AND cardinality(p.sensitivity_tags)>0 ORDER BY d.qualified_name,a.qualified_name`,[current.tenantId,request.params.connectionId]));
    // The page says when the last profile completed, even when a later nightly run failed or was skipped.
    const completed=result.rows[0]?await withTenant(options.pool,current.tenantId,client=>client.query<{at:Date|null}>("SELECT max(updated_at) AS at FROM profiler.jobs WHERE tenant_id=$1 AND connection_id=$2 AND state IN ('COMPLETED','PARTIAL')",[current.tenantId,request.params.connectionId])):null;
    // Decision 88: the connection's open new-object alerts, read with the profile so the banner is never older than the page.
    const newObjects=(await openNewObjects(options.pool,current.tenantId,request.params.connectionId)).map(item=>({findingId:item.findingId,schema:item.schema,status:item.status,newSchema:item.newSchema,objects:item.objects,tables:item.tables,views:item.views,functions:item.functions,procedures:item.procedures,foundAt:item.foundAt}));
    return reply.send({profile:result.rows[0]?{...result.rows[0],...buckets,last_completed_at:completed?.rows[0]?.at??null}:null,classifications:classifications.rows,newObjects});
  });
  registerDictionaryRoutes(app,{pool:options.pool,session:authenticatedSession,connector:connectorForConnection});
  app.get<{Params:{connectionId:string}}>('/api/connections/:connectionId/dictionary',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>client.query(
      DICTIONARY_SQL,[current.tenantId,request.params.connectionId]));
    const tables=result.rows as Array<{qualified_name:string;fields:Array<{name:string;description:string|null}>}>;const columns=tables.flatMap(table=>table.fields);let routines:Routine[]=[];try{routines=await (await connectorForConnection(current.tenantId,request.params.connectionId)).routines?.()??[];}catch{/* A metadata-only test connector may not expose source routines. */}return reply.send({tables:result.rows,routines,summary:{tableCount:tables.length,columnCount:columns.length,documentedColumnCount:columns.filter(field=>field.description).length,coverage:columns.length?columns.filter(field=>field.description).length/columns.length:0}});
  });
  app.get<{Params:{connectionId:string};Querystring:{format?:string;object?:string}}>('/api/connections/:connectionId/dictionary/export',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const format=request.query.format;if(format!=='markdown'&&format!=='docx')return reply.code(400).send({error:'unsupported_export_format'});
    const {tables,name,descriptions}=await withTenant(options.pool,current.tenantId,async(client)=>({descriptions:await sourceDescriptions(client,current.tenantId,request.params.connectionId),tables:(await client.query<{qualified_name:string;fields:Array<{name:string;label:string|null;dataType:string|null;tags:string[]|null;nullRate:string|number|null;distinctCount:string|number|null;description:string|null}>}>(DICTIONARY_SQL,[current.tenantId,request.params.connectionId])).rows,
      name:(await client.query<{name:string}>("SELECT coalesce(nullif(display_name,''),connector_type) AS name FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2",[current.tenantId,request.params.connectionId])).rows[0]?.name}));
    if(!name)return reply.code(404).send({error:'connection_not_found'});
    // object= exports one table (the Dictionary header card's Export buttons); without it, the whole source.
    const chosen=typeof request.query.object==='string'?tables.filter(table=>table.qualified_name===request.query.object):tables;
    if(typeof request.query.object==='string'&&!chosen.length)return reply.code(404).send({error:'object_not_found'});
    const rendered=await renderDictionary({sourceName:name,generatedAt:new Date().toISOString().slice(0,10),tables:chosen.map(table=>({name:table.qualified_name,description:descriptions?.get(table.qualified_name)??null,columns:table.fields.sort((a,b)=>a.name.localeCompare(b.name)).map(field=>({name:field.name,label:field.label,dataType:field.dataType,tags:field.tags??[],nullRate:field.nullRate===null?null:Number(field.nullRate),distinctCount:field.distinctCount===null?null:Number(field.distinctCount),description:field.description}))}))},format);
    return reply.type(rendered.contentType).header('content-disposition',`attachment; filename="${rendered.filename}"`).header('x-content-sha256',rendered.contentHash).send(rendered.bytes);
  });
  app.post<{Params:{connectionId:string};Body:{format:'csv'|'xlsx';filename:string;contentBase64:string}}>('/api/connections/:connectionId/dictionary/import',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const {format,filename,contentBase64}=request.body??{};if(!['csv','xlsx'].includes(format)||typeof filename!=='string'||filename.length>255||typeof contentBase64!=='string'||contentBase64.length>7_000_000)return reply.code(400).send({error:'dictionary_upload_invalid'});
    let rows;try{rows=await parseDictionaryFile({format,bytes:Buffer.from(contentBase64,'base64')});}catch(error){return reply.code(400).send({error:error instanceof Error?error.message:'dictionary_file_invalid'});}
    const source=await withTenant(options.pool,current.tenantId,client=>client.query<{qualified_name:string;field_names:string[]}>(`SELECT d.qualified_name,array_agg(f.qualified_name) AS field_names FROM graph.assets d JOIN graph.relationships r ON r.tenant_id=d.tenant_id AND r.from_asset_id=d.asset_id AND r.relationship_type='CONTAINS' JOIN graph.assets f ON f.tenant_id=r.tenant_id AND f.asset_id=r.to_asset_id WHERE d.tenant_id=$1 AND d.source_id=$2 AND d.asset_type='dataset' AND d.active GROUP BY d.qualified_name`,[current.tenantId,request.params.connectionId]));
    const resolved:Array<{table:string;column:string;description:string}>=[];
    for(const row of rows){const matches=source.rows.filter(item=>item.qualified_name===row.table||item.qualified_name.endsWith(`.${row.table}`));if(matches.length!==1)return reply.code(400).send({error:'dictionary_table_unknown_or_ambiguous'});const field=matches[0]!.field_names.find(name=>name.endsWith(`.${row.column}`));if(!field)return reply.code(400).send({error:'dictionary_column_unknown'});resolved.push({table:matches[0]!.qualified_name,column:row.column,description:row.description});}
    await withTenant(options.pool,current.tenantId,async(client)=>{for(const row of resolved)await client.query(`INSERT INTO graph.dictionary_descriptions(tenant_id,source_id,table_name,column_name,description,origin) VALUES($1,$2,$3,$4,$5,'imported') ON CONFLICT(tenant_id,source_id,table_name,column_name) DO UPDATE SET description=EXCLUDED.description,origin='imported',imported_at=clock_timestamp()`,[current.tenantId,request.params.connectionId,row.table,row.column,row.description]);
      // Which file was imported, when and by whom, for the Dictionary's landing summary (decision 53).
      await client.query(`INSERT INTO graph.dictionary_imports(tenant_id,source_id,file_name,imported_by,table_count,column_count) VALUES($1,$2,$3,$4,$5,$6)`,[current.tenantId,request.params.connectionId,filename.replace(/[\\/]/g,'_').slice(0,255)||'dictionary',current.userId,new Set(resolved.map(row=>row.table)).size,resolved.filter(row=>row.column).length]);});
    return reply.send({imported:resolved.length,filename});
  });
  app.get<{Params:{connectionId:string};Querystring:{possible?:string}}>('/api/connections/:connectionId/er',async(request,reply)=>{
    // possible=true also returns inferred references at or below 0.90 confidence, flagged low_confidence (decision 38).
    const possible=request.query.possible==='true';
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>{
      const relationships=await client.query(
      `SELECT r.relationship_type,r.granularity,f.qualified_name AS from_name,t.qualified_name AS to_name,coalesce(left(f.qualified_name,length(f.qualified_name)-length(fp.field_name))||coalesce(fp.display_name,fp.field_name),f.qualified_name) AS from_label,coalesce(left(t.qualified_name,length(t.qualified_name)-length(tp.field_name))||coalesce(tp.display_name,tp.field_name),t.qualified_name) AS to_label,a.evidence_method,a.review_status,a.verification,a.confidence_score,a.explanation,a.evidence_ids,(a.evidence_method='inferred' AND a.confidence_score<=0.90) AS low_confidence
       FROM graph.relationships r JOIN graph.assets f ON f.tenant_id=r.tenant_id AND f.asset_id=r.from_asset_id
       JOIN graph.assets t ON t.tenant_id=r.tenant_id AND t.asset_id=r.to_asset_id
       JOIN LATERAL(SELECT evidence_method,review_status,verification,confidence_score,explanation,evidence_ids FROM graph.assertions assertion
         WHERE assertion.tenant_id=r.tenant_id AND assertion.relationship_id=r.relationship_id AND assertion.valid_to IS NULL AND assertion.review_status NOT IN ('rejected','stale','disputed')
           AND (assertion.evidence_method='declared' OR (assertion.evidence_method='inferred' AND (assertion.confidence_score>0.90 OR $3::boolean)))
         ORDER BY CASE WHEN evidence_method='declared' THEN 0 ELSE 1 END,confidence_score DESC,captured_at DESC LIMIT 1)a ON true
       LEFT JOIN LATERAL(SELECT display_name,field_name FROM profiler.field_profiles WHERE tenant_id=f.tenant_id AND asset_id=f.asset_id ORDER BY profile_version DESC LIMIT 1)fp ON true
       LEFT JOIN LATERAL(SELECT display_name,field_name FROM profiler.field_profiles WHERE tenant_id=t.tenant_id AND asset_id=t.asset_id ORDER BY profile_version DESC LIMIT 1)tp ON true
       WHERE r.tenant_id=$1 AND (f.source_id=$2 AND t.source_id=$2) AND f.active AND t.active AND r.family='structural' AND r.relationship_type='REFERENCES' ORDER BY r.relationship_type,f.qualified_name,t.qualified_name`,
      [current.tenantId,request.params.connectionId,possible]);
      const tables=await client.query(`SELECT dataset.asset_id,dataset.qualified_name,version.structural_attributes->>'object_type' AS object_type,
          coalesce(jsonb_agg(jsonb_build_object('name',field.qualified_name,'label',coalesce(profile.display_name,split_part(field.qualified_name,'.',-1)),'data_type',profile.data_type,'is_nullable',profile.is_nullable) ORDER BY field.qualified_name) FILTER(WHERE field.asset_id IS NOT NULL),'[]'::jsonb) AS columns
        FROM graph.assets dataset JOIN LATERAL(SELECT structural_attributes FROM graph.asset_versions WHERE tenant_id=dataset.tenant_id AND asset_id=dataset.asset_id ORDER BY version DESC LIMIT 1)version ON true
        LEFT JOIN graph.relationships contains ON contains.tenant_id=dataset.tenant_id AND contains.from_asset_id=dataset.asset_id AND contains.relationship_type='CONTAINS'
        LEFT JOIN graph.assets field ON field.tenant_id=contains.tenant_id AND field.asset_id=contains.to_asset_id
        LEFT JOIN LATERAL(SELECT data_type,is_nullable,display_name FROM profiler.field_profiles WHERE tenant_id=field.tenant_id AND asset_id=field.asset_id ORDER BY profile_version DESC LIMIT 1)profile ON true
        WHERE dataset.tenant_id=$1 AND dataset.source_id=$2 AND dataset.asset_type='dataset' AND dataset.active
        GROUP BY dataset.asset_id,dataset.qualified_name,version.structural_attributes ORDER BY dataset.qualified_name`,[current.tenantId,request.params.connectionId]);
      return {relationships:relationships.rows,tables:tables.rows};
    });
    return reply.send(result);
  });
  app.get<{Querystring:{q?:string}}>('/api/catalogue/search',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const query=request.query.q?.trim();if(!query)return reply.code(400).send({error:'query_required'});
    const result=await withTenant(options.pool,current.tenantId,async(client)=>client.query<{qualified_name:string}>(
      `SELECT DISTINCT dataset.qualified_name FROM graph.assets dataset
       LEFT JOIN graph.relationships r ON r.tenant_id=dataset.tenant_id AND r.from_asset_id=dataset.asset_id AND r.relationship_type='CONTAINS'
       LEFT JOIN graph.assets field ON field.tenant_id=r.tenant_id AND field.asset_id=r.to_asset_id
       WHERE dataset.tenant_id=$1 AND dataset.asset_type='dataset' AND dataset.active=true
         AND (dataset.qualified_name ILIKE $2 OR field.qualified_name ILIKE $2)
       ORDER BY dataset.qualified_name LIMIT 100`,[current.tenantId,`%${query}%`]));
    return reply.send({query,matches:result.rows.map(row=>row.qualified_name),modelRequests:0});
  });
  app.get<{Params:{connectionId:string}}>('/api/connections/:connectionId/scope',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    return reply.send({scope:await readConnectionScope(options.pool,current.tenantId,request.params.connectionId)});
  });
  app.put<{Params:{connectionId:string};Body:{rules?:Array<{qualifiedName:string;objectType:string;scopeMode:'profile'|'list_only'|'exclude'}>}}>('/api/connections/:connectionId/scope',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    await saveConnectionScope(options.pool,current.tenantId,request.params.connectionId,request.body?.rules??[]);
    return reply.send({saved:true});
  });
  // Decision 89 (second PR, as approved by Yashaswi on 8 Dec 2026): change a dbt or Tableau connection's warehouse. In one
  // write transaction the connection points at the new warehouse, its lineage against the old one becomes inactive (never
  // deleted) and the change is audited. dbt relinks from its stored import with the existing relink step, no upload: a
  // source the new warehouse does not expose stays an open gap. Tableau needs the workbook in the same step, because a
  // data source's connection type, database and tables are recorded only in the .twb (the graph keeps edges only for
  // tables the old warehouse had). If anything fails, nothing changes.
  app.post<{Params:{connectionId:string};Body:{warehouseConnectionId?:unknown;workbook?:unknown}}>('/api/connections/:connectionId/warehouse',{bodyLimit:60*1024*1024},async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!await tenantAdmin(current.tenantId,current.userId))return reply.code(403).send({error:'admin_required'});
    const target=request.body?.warehouseConnectionId;
    if(typeof target!=='string'||!/^[0-9a-f-]{36}$/i.test(target))return reply.code(400).send({error:'warehouse_required'});
    const row=(await withTenant(options.pool,current.tenantId,client=>client.query<{connector_type:'dbt'|'tableau';source_ref:string|null;display_name:string}>(
      "SELECT connector_type,source_ref,display_name FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2 AND status='active' AND connector_type IN ('dbt','tableau')",[current.tenantId,request.params.connectionId]))).rows[0];
    if(!row||!row.source_ref?.startsWith('warehouse:'))return reply.code(404).send({error:'connection_not_found'});
    const oldWarehouse=row.source_ref.slice('warehouse:'.length);
    if(target===oldWarehouse)return reply.code(400).send({error:'warehouse_unchanged'});
    const names=(await withTenant(options.pool,current.tenantId,client=>client.query<{connection_id:string;connector_type:string;status:string;name:string}>(
      "SELECT connection_id,connector_type,status,coalesce(nullif(display_name,''),connector_type) AS name FROM registry.connections WHERE tenant_id=$1 AND connection_id=ANY($2::uuid[])",[current.tenantId,[target,oldWarehouse]]))).rows;
    const next=names.find(item=>item.connection_id===target&&item.status==='active');
    if(!next||!WAREHOUSE_TYPES[row.connector_type].includes(next.connector_type))return reply.code(400).send({error:'warehouse_not_usable'});
    const previousName=names.find(item=>item.connection_id===oldWarehouse)?.name??'the previous warehouse';
    // The switch happens only while the connection is still built on the warehouse read above: its row lock makes a
    // second change at the same time wait, find the warehouse already changed, and roll back with nothing changed.
    const switchOver=async(client:PoolClient)=>{
      const moved=await client.query("UPDATE registry.connections SET source_ref='warehouse:'||$3::text WHERE tenant_id=$1 AND connection_id=$2 AND status='active' AND source_ref='warehouse:'||$4::text",[current.tenantId,request.params.connectionId,target,oldWarehouse]);
      if(moved.rowCount!==1)throw new Error('warehouse_changed_meanwhile');
      await client.query("INSERT INTO core.activity_events(tenant_id,event_type,principal_id,connector_id,safe_details) VALUES($1,'connection_warehouse_changed',$2,$3,$4::jsonb)",
        [current.tenantId,current.userId,request.params.connectionId,JSON.stringify({from:oldWarehouse,to:target})]);
    };
    try{
      if(row.connector_type==='dbt'){
        const relinked=await withTenant(options.pool,current.tenantId,async client=>{await switchOver(client);
          return relinkDbtProjectToWarehouse(client,{tenantId:current.tenantId,connectionId:request.params.connectionId,oldWarehouseId:oldWarehouse,newWarehouseId:target,previousName,nextName:next.name});});
        const sourcesNotFound=(await dbtSourcesNotFound(current.tenantId,[request.params.connectionId])).get(request.params.connectionId)??[];
        return reply.send({connectionId:request.params.connectionId,warehouseConnectionId:target,relinked:{dependencies:relinked.dependencies,sourcesNotFound,modelsNeedingManifest:relinked.modelsNeedingManifest}});
      }
      const workbook=request.body?.workbook;
      if(typeof workbook!=='string'||!workbook.length)return reply.code(400).send({error:'tableau_workbook_required'});
      readTableauWorkbook(workbook);
      const secret=(await withTenant(options.pool,current.tenantId,client=>client.query<{ciphertext:Buffer;nonce:Buffer;auth_tag:Buffer}>('SELECT ciphertext,nonce,auth_tag FROM registry.connection_secrets WHERE tenant_id=$1 AND connection_id=$2 ORDER BY secret_version DESC LIMIT 1',[current.tenantId,target]))).rows[0];
      const warehouseDatabase=secret?decryptConnectionSecret<{database?:string}>({version:1,ciphertext:secret.ciphertext.toString('base64'),nonce:secret.nonce.toString('base64'),authTag:secret.auth_tag.toString('base64')}).database??null:null;
      const imported=await importTableauWorkbook(options.pool,{tenantId:current.tenantId,tableauConnectionId:request.params.connectionId,warehouseConnectionId:target,warehouseType:next.connector_type,workbookName:row.display_name,workbook,warehouseDatabase,
        inTransaction:async client=>{await switchOver(client);await retireWarehouseLineage(client,{tenantId:current.tenantId,connectionId:request.params.connectionId,connectorType:'tableau',oldWarehouseId:oldWarehouse});}});
      return reply.send({connectionId:request.params.connectionId,warehouseConnectionId:target,imported});
    }catch(error){
      const code=error instanceof Error?error.message:'warehouse_change_failed';
      if(code==='warehouse_changed_meanwhile')return reply.code(409).send({error:code});
      if(['dbt_import_has_no_dependencies','tableau_workbook_invalid','tableau_workbook_too_large','tableau_twbx_unsupported','tableau_workbook_has_no_datasources','tableau_warehouse_unsupported'].includes(code))return reply.code(400).send({error:code});
      throw error;
    }
  });
  /** Decision 89: per dbt project, the declared sources that no current lineage links to the model they feed in the
   * warehouse the project is built on (they stay open gaps until that warehouse exposes them). */
  async function dbtSourcesNotFound(tenantId:string,connectionIds:string[]):Promise<Map<string,string[]>>{
    const result=await withTenant(options.pool,tenantId,client=>client.query<{connection_id:string;sources:string[]}>(
      `SELECT c.connection_id,array_agg(DISTINCT d->>'source' ORDER BY d->>'source') AS sources
       FROM registry.connections c CROSS JOIN LATERAL jsonb_array_elements(coalesce(c.dbt_import->'sourceDependencies','[]'::jsonb)) d
       WHERE c.tenant_id=$1 AND c.connection_id=ANY($2::uuid[]) AND c.connector_type='dbt' AND c.source_ref LIKE 'warehouse:%'
         AND NOT EXISTS (SELECT 1 FROM graph.assets s JOIN graph.relationships r ON r.tenant_id=s.tenant_id AND r.from_asset_id=s.asset_id AND r.family='data_flow' AND r.granularity='dataset'
           JOIN graph.assertions a ON a.tenant_id=r.tenant_id AND a.relationship_id=r.relationship_id AND a.valid_to IS NULL
           JOIN graph.assets m ON m.tenant_id=r.tenant_id AND m.asset_id=r.to_asset_id AND m.qualified_name=d->>'model' AND m.source_id IN (c.connection_id,substr(c.source_ref,11)::uuid)
           WHERE s.tenant_id=c.tenant_id AND s.source_id=substr(c.source_ref,11)::uuid AND s.qualified_name=d->>'source')
       GROUP BY c.connection_id`,[tenantId,connectionIds]));
    return new Map(result.rows.map(item=>[item.connection_id,item.sources]));
  }
  app.post<{Params:{connectionId:string};Body:{manifest?:unknown;catalog?:unknown}}>('/api/connections/:connectionId/dbt-artifacts',{bodyLimit:60*1024*1024},async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const row=(await withTenant(options.pool,current.tenantId,client=>client.query<{status:string;source_ref:string|null;warehouse_type:string|null}>(
      `SELECT c.status,c.source_ref,w.connector_type AS warehouse_type FROM registry.connections c LEFT JOIN registry.connections w ON w.tenant_id=c.tenant_id AND 'warehouse:'||w.connection_id::text=c.source_ref AND w.status='active'
       WHERE c.tenant_id=$1 AND c.connection_id=$2 AND c.connector_type='dbt'`,[current.tenantId,request.params.connectionId]))).rows[0];
    if(!row||!row.source_ref?.startsWith('warehouse:')||!['draft','active'].includes(row.status))return reply.code(404).send({error:'dbt_connection_not_found'});
    if(!row.warehouse_type)return reply.code(409).send({error:'dbt_warehouse_not_active'});
    try{
      // Both files are checked before anything is activated or written.
      readDbtArtifacts(request.body?.manifest??null,request.body?.catalog??null);
      if(row.status==='draft')await activateConnection(options.pool,{tenantId:current.tenantId,principalId:current.userId,connectorType:'dbt',connectionId:request.params.connectionId,sourceRef:row.source_ref});
      const imported=await importDbtArtifacts(options.pool,{tenantId:current.tenantId,dbtConnectionId:request.params.connectionId,warehouseConnectionId:row.source_ref.slice('warehouse:'.length),warehouseType:row.warehouse_type,manifest:request.body?.manifest,catalog:request.body?.catalog});
      return reply.send({connectionId:request.params.connectionId,status:'active',imported});
    }catch(error){
      const code=error instanceof Error?error.message:'dbt_import_failed';
      if(['dbt_manifest_invalid','dbt_catalog_invalid','dbt_manifest_has_no_models','dbt_warehouse_unsupported'].includes(code))return reply.code(400).send({error:code});
      if(code==='connector_allowance_exceeded')return reply.code(409).send({error:code});
      throw error;
    }
  });
  app.post<{Params:{connectionId:string};Body:{workbook?:unknown}}>('/api/connections/:connectionId/tableau-workbook',{bodyLimit:25*1024*1024},async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const row=(await withTenant(options.pool,current.tenantId,client=>client.query<{status:string;source_ref:string|null;display_name:string;warehouse_type:string|null}>(
      `SELECT c.status,c.source_ref,c.display_name,w.connector_type AS warehouse_type FROM registry.connections c LEFT JOIN registry.connections w ON w.tenant_id=c.tenant_id AND 'warehouse:'||w.connection_id::text=c.source_ref AND w.status='active'
       WHERE c.tenant_id=$1 AND c.connection_id=$2 AND c.connector_type='tableau'`,[current.tenantId,request.params.connectionId]))).rows[0];
    if(!row||!row.source_ref?.startsWith('warehouse:')||!['draft','active'].includes(row.status))return reply.code(404).send({error:'tableau_connection_not_found'});
    if(!row.warehouse_type)return reply.code(409).send({error:'tableau_warehouse_not_active'});
    const workbook=request.body?.workbook;
    if(typeof workbook!=='string'||!workbook.length)return reply.code(400).send({error:'tableau_workbook_required'});
    try{
      // The workbook is read in full before anything is activated or written; the file itself is not kept.
      readTableauWorkbook(workbook);
      if(row.status==='draft')await activateConnection(options.pool,{tenantId:current.tenantId,principalId:current.userId,connectorType:'tableau',connectionId:request.params.connectionId,sourceRef:row.source_ref});
      // The warehouse's database name is compared in memory with each data source's, so a workbook on another database
      // is never traced into this warehouse. Only that one field of the read credential is used; nothing is stored.
      const warehouseId=row.source_ref.slice('warehouse:'.length);
      const secret=(await withTenant(options.pool,current.tenantId,client=>client.query<{ciphertext:Buffer;nonce:Buffer;auth_tag:Buffer}>('SELECT ciphertext,nonce,auth_tag FROM registry.connection_secrets WHERE tenant_id=$1 AND connection_id=$2 ORDER BY secret_version DESC LIMIT 1',[current.tenantId,warehouseId]))).rows[0];
      const warehouseDatabase=secret?decryptConnectionSecret<{database?:string}>({version:1,ciphertext:secret.ciphertext.toString('base64'),nonce:secret.nonce.toString('base64'),authTag:secret.auth_tag.toString('base64')}).database??null:null;
      const imported=await importTableauWorkbook(options.pool,{tenantId:current.tenantId,tableauConnectionId:request.params.connectionId,warehouseConnectionId:warehouseId,warehouseType:row.warehouse_type,workbookName:row.display_name,workbook,warehouseDatabase});
      return reply.send({connectionId:request.params.connectionId,status:'active',imported});
    }catch(error){
      const code=error instanceof Error?error.message:'tableau_import_failed';
      if(['tableau_workbook_invalid','tableau_workbook_too_large','tableau_twbx_unsupported','tableau_workbook_has_no_datasources','tableau_warehouse_unsupported'].includes(code))return reply.code(400).send({error:code});
      if(code==='connector_allowance_exceeded')return reply.code(409).send({error:code});
      throw error;
    }
  });
  app.post<{Params:{connectionId:string}}>('/api/connections/:connectionId/workbooks',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!options.artifactStore)return reply.code(503).send({error:'artifact_store_unavailable'});
    if(!Buffer.isBuffer(request.body)||request.body.length===0)return reply.code(400).send({error:'workbook_body_required'});
    const settings=await withTenant(options.pool,current.tenantId,async client=>(await client.query<{connect_timeout_ms:number|null}>(
      "SELECT connect_timeout_ms FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2 AND connector_type='excel' AND status IN ('draft','active')",
      [current.tenantId,request.params.connectionId])).rows[0]);
    if(!settings)return reply.code(404).send({error:'excel_connection_not_found'});
    let sheets;try{sheets=await createExcelConnector({connectTimeoutMs:connectionConnectTimeout(settings.connect_timeout_ms),id:request.params.connectionId,name:'Workbook',workbook:request.body}).describe();}catch(error){const code=error instanceof Error?error.message:'excel_workbook_not_xlsx';if(code==='source_unreachable')return reply.code(408).send({error:code});return reply.code(400).send({error:code.startsWith('excel_')?code:'excel_workbook_not_xlsx'});}
    try{const result=await storeWorkbook(options.pool,options.artifactStore,{tenantId:current.tenantId,connectionId:request.params.connectionId,bytes:request.body});return reply.code(201).send({...result,sheets});}
    catch(error){if(error instanceof Error&&error.message==='excel_connection_not_found')return reply.code(404).send({error:error.message});throw error;}
  });
  app.get<{Params:{connectionId:string;artifactId:string}}>('/api/connections/:connectionId/workbooks/:artifactId',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!options.artifactStore)return reply.code(503).send({error:'artifact_store_unavailable'});
    let bytes:Buffer;
    try{bytes=await readWorkbook(options.pool,options.artifactStore,{tenantId:current.tenantId,connectionId:request.params.connectionId,artifactId:request.params.artifactId});}
    catch(error){const code=error instanceof Error?error.message:'';if(code==='artifact_file_missing')return reply.code(409).send(WORKBOOK_FILE_MISSING);if(code==='workbook_not_found')return reply.code(404).send({error:code});throw error;}
    return reply.type('application/octet-stream').send(bytes);
  });
  app.delete<{Params:{connectionId:string}}>('/api/connections/:connectionId',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    // Remove is on the Manage panel, which is tenant admin only (decision 89); any member could remove a connection.
    if(!await tenantAdmin(current.tenantId,current.userId))return reply.code(403).send({error:'tenant_admin_required'});
    if(!/^[0-9a-f-]{36}$/i.test(request.params.connectionId))return reply.code(404).send({error:'connection_not_found'});
    try{await retireConnection(options.pool,options.artifactStore,{tenantId:current.tenantId,connectionId:request.params.connectionId,principalId:current.userId});}
    catch(error){if(error instanceof Error&&error.message==='active_connection_not_found')return reply.code(404).send({error:'connection_not_found'});throw error;}
    return reply.code(204).send();
  });
  app.get('/api/findings',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    return reply.send(await listFindings(options.pool,current.tenantId));
  });
  app.post<{Params:{findingId:string};Body:{decision?:string}}>('/api/findings/:findingId/decision',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const decision=request.body?.decision;if((decision!=='approved'&&decision!=='rejected')||!/^[0-9a-f-]{36}$/i.test(request.params.findingId))return reply.code(400).send({error:'invalid_finding_decision'});
    try{return reply.send(await decideFinding(options.pool,{tenantId:current.tenantId,principalId:current.userId,findingId:request.params.findingId,decision}));}
    catch(error){if(error instanceof Error&&error.message==='finding_not_open')return reply.code(409).send({error:'finding_not_open'});throw error;}
  });
  // Decision 88: the answer to one new-object alert (Keep, List only, Exclude; or Add to scope and profile, List only, Ignore).
  app.post<{Params:{findingId:string};Body:{choice?:string}}>('/api/findings/:findingId/new-objects',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    const choice=request.body?.choice;
    if(!['keep','list_only','exclude','profile','ignore'].includes(choice??'')||!/^[0-9a-f-]{36}$/i.test(request.params.findingId))return reply.code(400).send({error:'invalid_new_objects_choice'});
    try{return reply.send(await decideNewObjects(options.pool,{tenantId:current.tenantId,principalId:current.userId,findingId:request.params.findingId,choice:choice as NewObjectsChoice}));}
    catch(error){const code=error instanceof Error?error.message:'';
      if(code==='finding_not_open')return reply.code(409).send({error:code});
      if(code==='tenant_admin_required')return reply.code(403).send({error:code});
      if(code==='new_objects_too_many_to_decide'||code==='new_objects_choice_not_offered')return reply.code(409).send({error:code});
      throw error;}
  });
  app.get('/api/notifications',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    return reply.send({notifications:await getNotifications(options.pool,current.tenantId,current.userId)});
  });
  app.post<{Params:{notificationId:string}}>('/api/notifications/:notificationId/read',async(request,reply)=>{
    const current=await authenticatedSession(request);if(!current)return reply.code(401).send({error:'unauthorized'});
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.params.notificationId))return reply.code(404).send({error:'notification_not_found'});
    const updated=await markNotificationRead(options.pool,current.tenantId,current.userId,request.params.notificationId);
    // Not this person's notification (or none by that id): say so, as every other route with an id does.
    return updated?reply.send({updated}):reply.code(404).send({error:'notification_not_found'});
  });
  registerControlsRoutes(app,options.pool,authenticatedSession);
  return app;
}

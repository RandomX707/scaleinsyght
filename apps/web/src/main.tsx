import { CollectionToolbar, collectionViews, scopeLineage, useCollectionSelection, useCollections } from './collections.js';
import { ConnectorControls, ControlChanges } from './connector-controls.js';
import React, { useEffect, useRef, useState } from 'react';
import { DictionaryPage } from './dictionary.js';
import { GroupedAnswer, TrustBadges, describeRequest, planSummary, recogniseFormRequest, refusalCopy, type FormRequest, type Previous } from './home-answer.js';
import { AgentsScreen } from './agents.js';
import { layoutErGrid } from './er-layout.js';
import { here, readBack, type Back, type Navigate } from './back.js';
import { Badge, Button, EmptyState, FileInput, Input, Logo, Modal, PoweredBy, Select, Table, Textarea, answerTitle, plural, runProgressLabel, runStatusLabel, ConnectorIcon, ConnectorName, connectorLabel } from '@scaleinsyght/ui';
import { createRoot } from 'react-dom/client';
// Inter and JetBrains Mono are served with the app (SIL Open Font License 1.1, decision 67), not loaded from Google
// Fonts, so the app works in private networks and calls no third party on page load. Only the weights used; each
// file lists every subset with unicode-range, so browsers fetch only the subsets a page needs.
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './style.css';
import './phase1.css';
import './phase3.css';
import './phase5.css';
import './shell.css';
import './lineage.css';
import { LineageAnswer, LineageGraph, type Impact, type LineageGraphData } from './lineage-graph.js';
import { IdTrace, type IdEntity } from './id-trace.js';
import { FindingsPanel, type Findings } from './findings.js';
import { NightWindowCard } from './night-window.js';
import { groupSensitiveFields } from './sensitive-groups.js';
import { ConnectorGrantsPanel } from './connector-grants-panel.js';
import { hiddenObjectsNote } from './connector-grants.js';
import { ManageConnectionPanel } from './manage-connection.js';
import { LoginIntro, LoginOrbit } from './login-hero.js';
import './login-hero.css';
import { NewObjectsBanner, type NewObjectsAlert, type NewObjectsChoice } from './new-objects.js';
import { errorCopy } from './error-copy.js';
import { ScopeStep, scopeRules, type CatalogObject } from './scope-step.js';
import type { Mode as ScopeMode } from './connector-controls.js';
import { groupNotifications, type NotificationGroup, type NotificationItem } from './notifications.js';
import { ErFullScreen } from './er-full.js';
import { profileHeadline, profileProgress, profileStatus, type ProfileJob } from './profile-progress.js';

type Usage = { period?: { from: string; to: string }; active_users: number; active_connectors: { by_type: Record<string, number> }; allowance?: { users: number | null; connectors: number }; model_usage:{input_tokens:number;output_tokens:number;cost_usd:number;daily_cost_cap_usd:number|null;daily_user_cost_cap_usd:number|null;today_cost_usd:number;today_user_cost_usd:number|null} };
type NavGroups = { workspace: boolean; platform: boolean; recent: boolean };
type Connection = { connectionId: string; connectorType: string; displayName: string; status: string; agentId: string | null; lastJobState: string | null; lastJobAt?: string | null; lastJobFailure?: string | null; lastJobFailed?: number | null; lastJobLimited?: number | null; lastCompletedAt?: string | null; nightlySkippedAt?: string | null; warehouseName?: string | null; dbtImport?: {importedAt:string;models:number;tests:number} | null; warehouseChange?: {changedAt:string;sourcesNotFound:number;modelsNeedingManifest:number} | null; tableauImport?: {importedAt:string;datasources:number;worksheets:number} | null; writeCapableLogin?: string | null ; newObjects?: NewObjectsAlert[] };
type Notification = NotificationItem;
type GraphReport = { asset_id: string; name: string; tool: string | null; safe_path: string | null; lineage_assertions: number; built_on: string[]; lineage: { status: 'none' | 'gap' | 'probable' | 'complete'; gaps: number; probable: number } };
type ErRelationship = { relationship_type: string; granularity: string; from_name: string; to_name: string; from_label?: string; to_label?: string; evidence_method: string; review_status: string; verification: string; confidence_score:number|null; explanation:string|null; evidence_ids:string[]; low_confidence?:boolean };
type ErTable={qualified_name:string;object_type:string|null;more_links?:number;columns:Array<{name:string;label?:string;data_type:string|null;is_nullable:boolean|null}>};
type ConversationSummary={conversationId:string;title:string;updatedAt:string;turnCount:number};

function uiCopy(value:string) {
  return value.replace(/\binsyght_reader\b/gi,'read-only connector').replace(/\bsi_(?:app|worker|migrate)\b/gi,'application role').replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi,'').replace(/\s{2,}/g,' ').trim();
}
function displayAssetName(value:string) { return value; }
/** Decision 75: why a tested login is not read-only, in plain words. */
const WRITE_ACCESS_REASONS:Record<string,string>={administrative_role:'The role is an administrative role.',write_privileges:'The role holds privileges to insert, update, delete or create objects.',owns_objects:'The login owns objects in this catalog.'};
function initials(name:string|undefined) { return name?.trim().split(/\s+/).filter(Boolean).slice(0,2).map(part=>part[0]?.toUpperCase()).join('')??''; }
function adapterDisplayName(value:string) { return uiCopy(value); }
function connectorTypeLabel(type:string) {
  const labels: Record<string,string> = {
    postgres:'PostgreSQL', sql_server:'SQL Server', mssql:'SQL Server', snowflake:'Snowflake', databricks:'Databricks',
    excel:'Excel workbook', dbt:'dbt project', tableau:'Tableau', power_bi:'Power BI',
  };
  return labels[type.toLowerCase()] ?? 'Connected source';
}
function connectionDisplayName(connection:Connection) { return connection.displayName || 'Connected source'; }

function LineageWorkspace(props: { path: string; navigate: Navigate; connections?: Connection[] }) {
  const [message]=useState(''); const [error,setError]=useState('');
  const [lineageGraph,setLineageGraph]=useState<LineageGraphData|null>(null);
  const [erRelationships,setErRelationships]=useState<ErRelationship[]>([]);const [showPossible,setShowPossible]=useState(false);const [erTables,setErTables]=useState<ErTable[]>([]);
  // ER explorer at scale (spec 2.8): one table and its neighbours, never the whole catalog.
  const [erFocus,setErFocus]=useState<string>(()=>new URLSearchParams(location.search).get('focus')??'');const [erDepth,setErDepth]=useState(1);const [erHidden,setErHidden]=useState(0);
  const [erQuery,setErQuery]=useState('');const [erMatches,setErMatches]=useState<Array<{name:string;links:number}>>([]);
  // The profile panel below the diagram (prototype): the focus table until another is chosen.
  const [erSelected,setErSelected]=useState('');const [erProfile,setErProfile]=useState<ErProfile|null>(null);
  const view=props.path.startsWith('/er')?'er':props.path.includes('/ids')?'ids':'lineage';
  const collectionState = useCollections(api, view === 'lineage');
  const inventory = collectionState.data?.connections;
  const views = collectionViews(collectionState.data?.collections ?? [], inventory?.map(connection => connection.id) ?? []);
  const { selected: collectionId, collection, select: setCollectionId } = useCollectionSelection(collectionState, views);
  const scoped = lineageGraph && collection && inventory
    ? scopeLineage(lineageGraph, collection.connectionIds, new Set(inventory.map(connection => connection.id))) : null;
  const graphConnections = collection
    ? inventory?.filter(connection => collection.connectionIds.includes(connection.id)) : inventory;
  useEffect(()=>{if(view!=='lineage')return;void api<LineageGraphData>('/api/lineage/graph').then(setLineageGraph).catch(reason=>setError(reason instanceof Error?reason.message:'Lineage could not be loaded.'));},[view]);
  const [idEntities,setIdEntities]=useState<IdEntity[]|null>(null);
  useEffect(()=>{if(view!=='ids')return;void api<{entities:IdEntity[]}>('/api/ids/entities').then(result=>setIdEntities(result.entities)).catch(reason=>setError(reason instanceof Error?reason.message:'Identifiers could not be loaded.'));},[view]);
  const erConnection=new URLSearchParams(location.search).get('connection')??'';
  // Full-screen ER view (2 Dec 2026): a source with more tables than the neighbourhood view draws (40) opens in it;
  // a smaller source opens in the neighbourhood view, with the full-screen view one click away. Close returns here.
  const [erFull,setErFull]=useState<boolean|null>(null);
  useEffect(()=>{if(view!=='er'||!erConnection)return;setErFull(null);let live=true;void api<{tables:unknown[]}>(`/api/connections/${encodeURIComponent(erConnection)}/er/overview`).then(result=>{if(live)setErFull(current=>current??result.tables.length>ER_FULL_SCREEN_FROM);}).catch(()=>{if(live)setErFull(false);});return()=>{live=false;};},[view,erConnection]);
  useEffect(()=>{if(view!=='er'||!erConnection)return;const query=new URLSearchParams({depth:String(erDepth),...(erFocus?{focus:erFocus}:{}),...(showPossible?{possible:'true'}:{})});void api<{focus:string;hiddenTables:number;relationships:ErRelationship[];tables:ErTable[]}>(`/api/connections/${encodeURIComponent(erConnection)}/er/neighbourhood?${query}`).then(result=>{setErRelationships(result.relationships);setErTables([...result.tables].sort((a,b)=>Number(b.qualified_name===result.focus)-Number(a.qualified_name===result.focus)||a.qualified_name.localeCompare(b.qualified_name)));setErHidden(result.hiddenTables);if(!erFocus)setErFocus(result.focus);}).catch(reason=>setError(reason instanceof Error?reason.message:'Entity relationships could not be loaded.'));},[view,erConnection,showPossible,erFocus,erDepth]);
  useEffect(()=>{if(view!=='er'||!erConnection||!erQuery.trim()){setErMatches([]);return;}const timer=setTimeout(()=>{void api<{tables:Array<{name:string;links:number}>}>(`/api/connections/${encodeURIComponent(erConnection)}/er/tables?q=${encodeURIComponent(erQuery.trim())}`).then(result=>setErMatches(result.tables)).catch(()=>setErMatches([]));},250);return()=>clearTimeout(timer);},[view,erConnection,erQuery]);
  function focusEr(table:string){setErFocus(table);setErDepth(1);setErQuery('');setErMatches([]);}
  const erTableFor=(name:string)=>erTables.map(table=>table.qualified_name).sort((a,b)=>b.length-a.length).find(table=>name===table||name.startsWith(`${table}.`));
  const erLinks=erRelationships.map(item=>{const from=erTableFor(item.from_name),to=erTableFor(item.to_name);return from&&to?{from,to,fromColumn:item.from_name,toColumn:item.to_name,type:item.relationship_type,evidence:item.evidence_method,confidence:item.confidence_score,lowConfidence:item.low_confidence===true,explanation:item.explanation,fromField:item.from_label??item.from_name,toField:item.to_label??item.to_name}:null;}).filter((item):item is NonNullable<typeof item>=>Boolean(item));
  const erGrid=layoutErGrid(erTables.map(table=>({name:table.qualified_name,columns:table.columns.map(column=>column.name)})),erLinks.map((link,index)=>({key:`${link.fromColumn}-${link.toColumn}-${index}`,fromTable:link.from,fromColumn:link.fromColumn,toTable:link.to,toColumn:link.toColumn})),erFocus);
  const erProfileTable=erSelected&&erTables.some(table=>table.qualified_name===erSelected)?erSelected:erFocus;
  useEffect(()=>{if(view!=='er'||!erConnection||!erProfileTable){setErProfile(null);return;}let live=true;void api<ErProfile>(`/api/connections/${encodeURIComponent(erConnection)}/dictionary/object?name=${encodeURIComponent(erProfileTable)}`).then(result=>{if(live)setErProfile(result);}).catch(()=>{if(live)setErProfile(null);});return()=>{live=false;};},[view,erConnection,erProfileTable]);
  return <section className="phase3-workspace"><div className="page-heading"><div><p className="eyebrow">{view==='er'?'Relationships':'Data connections'}</p><h1>{view==='er'?'ER explorer':view==='ids'?'ID trace':'Lineage'}</h1></div></div>
    {(view==='lineage'||view==='ids')&&<nav className="phase3-tabs" aria-label="Lineage workspace views"><a href="/lineage" aria-current={view==='lineage'?'page':undefined} onClick={event=>{event.preventDefault();props.navigate('/lineage');}}>Lineage</a><a href="/lineage/ids" aria-current={view==='ids'?'page':undefined} onClick={event=>{event.preventDefault();props.navigate('/lineage/ids');}}>ID trace</a></nav>}
    {view==='ids'&&(idEntities?<IdTrace entities={idEntities} lookup={async value=>(await api<{matches:Array<{assetId:string;field:string;sourceName:string}>}>('/api/ids/lookup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({value})})).matches}/>:<p role="status">Loading identifiers…</p>)}
    {error&&<p className="error" role="alert">{error}</p>}{message&&<p role="status">{message}</p>}
    {view==='lineage'&&<><CollectionToolbar state={collectionState} views={views} connections={inventory?.length ?? 0} selected={collectionId} onSelect={setCollectionId}/>
      <div id="lineage-collection-panel">
      {scoped && <div className="collection-outside" key={collection?.id}>
        <p role="status">{plural(scoped.outside.length, 'link')} to connections outside this collection.</p>
        {scoped.outside.length > 0 && <details><summary>Show outside links</summary><ul>
          {scoped.outside.map(link => <li key={link.relationshipId}>
            {link.fromLabel} {link.probableCopy?.direction === 'unknown' ? '↔' : '→'} {link.toLabel}
            {' · '}{link.probableCopy ? 'Probable copy' : link.methods.join(', ')}
          </li>)}
        </ul></details>}
      </div>}
      {lineageGraph?<LineageGraph key={collection ? `${collection.id}:${collection.connectionIds.join(',')}` : 'all'} data={scoped?.data ?? lineageGraph}
        {...(graphConnections && { connections: graphConnections })} {...(scoped && { continuation: scoped.boundary })} onAsk={question=>props.navigate(`/?ask=${encodeURIComponent(question)}`,{back:{label:'Lineage',url:here()}})} onOpenDictionary={sourceId=>props.navigate(`/dictionary?connection=${sourceId}`,{back:{label:'Lineage',url:here()}})} onCopyAction={async(relationshipId,action)=>{const result=await api<{relationshipId:string|null}>(`/api/lineage/probable-copies/${encodeURIComponent(relationshipId)}/${action}`,{method:'POST'});setLineageGraph(await api<LineageGraphData>('/api/lineage/graph'));return result.relationshipId;}} loadImpact={assetId=>api<Impact>(`/api/lineage/${encodeURIComponent(assetId)}/impact`)}/>:<p role="status">Loading lineage…</p>}</div></>}
    {view==='er'&&erFull&&erConnection&&<ErFullScreen connectionId={erConnection} request={api} possible={showPossible} onPossible={setShowPossible} onClose={()=>setErFull(false)}
      title={(()=>{const erSource=props.connections?.find(item=>item.connectionId===erConnection);return erSource?<p className="page-source"><ConnectorName type={erSource.connectorType} size="md"><b>{connectionDisplayName(erSource)}</b> · {connectorLabel(erSource.connectorType)}</ConnectorName></p>:null;})()}/>}
    {view==='er'&&<article className="er-explorer"><div className="page-heading"><div><h2>Entity relationships</h2>{(()=>{const erSource=props.connections?.find(item=>item.connectionId===erConnection);return erSource?<p className="page-source"><ConnectorName type={erSource.connectorType} size="md"><b>{connectionDisplayName(erSource)}</b> · {connectorLabel(erSource.connectorType)}</ConnectorName></p>:null;})()}<p>{showPossible?'Declared foreign keys, inferred links above 0.90 confidence, and possible links below it, marked low confidence.':'Declared foreign keys and inferred links above 0.90 confidence.'}</p></div><div className="er-heading-actions"><Button size="small" variant="primary" onClick={()=>setErFull(true)}>Full-screen diagram</Button><label className="er-possible-toggle"><Input type="checkbox" checked={showPossible} onChange={event=>setShowPossible(event.target.checked)}/>Show possible relationships</label><strong>{erRelationships.length} relationships</strong></div></div>
      <div className="er-toolbar"><label className="er-search">Find a table<Input type="search" aria-label="Find a table" placeholder="Search tables" value={erQuery} onChange={event=>setErQuery(event.target.value)}/>{erMatches.length>0&&<ul className="er-matches" role="listbox" aria-label="Matching tables">{erMatches.map(match=><li key={match.name}><Button variant="ghost" size="small" className="er-match" role="option" aria-selected={match.name===erFocus} onClick={()=>focusEr(match.name)}><span>{match.name}</span><small>{match.links} {match.links===1?'link':'links'}</small></Button></li>)}</ul>}</label>
        <p>Showing <strong>{erFocus||'…'}</strong> and {erDepth===1?'its direct neighbours':'neighbours two steps away'}{erHidden?`; ${erHidden} more ${erHidden===1?'table is':'tables are'} linked but not drawn, search to open them`:''}.</p>
        {erDepth===1?<Button size="small" onClick={()=>setErDepth(2)}>Expand neighbours</Button>:<Button size="small" onClick={()=>setErDepth(1)}>Direct neighbours only</Button>}</div>
      {erGrid.nodes.length?<><div className="er-canvas-scroll"><div className="er-canvas" style={{width:erGrid.width,height:erGrid.height}}><svg className="er-links" viewBox={`0 0 ${erGrid.width} ${erGrid.height}`} role="img" aria-label="Entity relationship links"><defs><marker id="er-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" /></marker></defs>{erGrid.paths.map(path=>{const link=erLinks[path.index]!;const kind=link.lowConfidence?'possible':link.evidence==='inferred'?'inferred':'declared';return <g key={path.key} className={`er-link er-link--${kind}`}><path d={path.d} markerEnd="url(#er-arrow)"/>{kind!=='declared'&&<text x={path.labelX} y={path.labelY}>{kind==='possible'?`Low confidence · ${link.confidence??0}`:`${link.confidence??0} confidence`}</text>}<title>{link.fromField} to {link.toField} · {link.evidence} · {link.confidence??1} · {link.explanation??'Declared by the source schema'}</title></g>;})}</svg>{erGrid.nodes.map(node=>{const table=erTables.find(item=>item.qualified_name===node.name)!;const columnFor=(name:string)=>table.columns.find(column=>column.name===name);return <article className={`er-node er-node--${table.object_type==='view'?'view':'table'}${node.name===erProfileTable?' is-selected':''}`} key={node.name} style={{left:node.x,top:node.y,height:node.height}}><h3><Button variant="ghost" size="small" className="er-node-title" aria-pressed={node.name===erProfileTable} title={`Show the profile of ${node.name} below`} onClick={()=>setErSelected(node.name)}>{node.name}</Button></h3><div className="er-node-tags">{node.name===erFocus&&<Badge tone="good">Focus</Badge>}<Badge tone={table.object_type==='view'?'primary':'muted'}>{table.object_type==='view'?'View':'Table'}</Badge></div><ul>{node.shown.map(name=>{const column=columnFor(name);return <li key={name}><span>{column?.label??name.split('.').at(-1)??name}</span><small>{column?.data_type??'Unknown type'}</small></li>;})}</ul>{node.hidden>0&&<small className="er-more">+{node.hidden} more columns</small>}<div className="er-node-actions">{node.name!==erFocus&&(table.more_links??0)>0&&<Button variant="ghost" size="small" onClick={()=>focusEr(node.name)}>Focus here · {table.more_links} more {table.more_links===1?'link':'links'}</Button>}</div></article>;})}</div></div><div className="er-legend"><span><i className="er-legend-declared"/>Declared</span><span><i className="er-legend-inferred"/>Inferred · confidence shown</span>{showPossible&&<span><i className="er-legend-possible"/>Possible · low confidence, not used in answers</span>}</div><ErProfilePanel profile={erProfile} table={erProfileTable} onAsk={()=>props.navigate(`/?ask=${encodeURIComponent(`How many rows per month in ${erProfileTable.split('.').at(-1)}?`)}`,{back:{label:`ER diagram · ${erProfileTable.split('.').at(-1)}`,url:here()}})} onOpen={()=>props.navigate(`/dictionary?connection=${erConnection}&object=${encodeURIComponent(erProfileTable)}`,{back:{label:`ER diagram · ${erProfileTable.split('.').at(-1)}`,url:here()}})}/><Table caption="Relationship evidence" headers={['From','To','Method','Confidence','Evidence']} rows={erLinks.map(link=>[link.fromField,link.toField,link.lowConfidence?'Inferred · low confidence':link.evidence,String(link.confidence??1),link.explanation??'Declared by the source schema'])}/></>:<EmptyState title="No entity relationships yet" description="Profile a connected source to discover declared and probable table relationships." action={<Button onClick={()=>props.navigate('/connectors')}>View connectors</Button>}/>}</article>}
  </section>;
}

/** The neighbourhood view draws at most 40 tables (ER_NEIGHBOUR_LIMIT in apps/api/src/dictionary.ts). */
const ER_FULL_SCREEN_FROM=40;
type ErProfile={name:string;stats:{rows:number|null;rowsEstimated?:boolean;lastProfiled:string|null}|null;columns:Array<{name:string;label:string|null;dataType:string|null;key:boolean;tags:string[];statsWithheld:boolean;nullRate:number|null;distinctCount:number|null;statisticsEstimated?:boolean;distinctFromSample?:boolean}>};
/** The profile of the chosen table, below the diagram (prototype V.explorer), from the Dictionary's object detail. */
function ErProfilePanel(props:{profile:ErProfile|null;table:string;onAsk:()=>void;onOpen:()=>void}){
  const profile=props.profile;if(!props.table)return null;
  return <section className="er-profile" aria-label={`Profile of ${props.table}`}><div className="er-profile-head"><div><h2>Profile · <span className="mono">{props.table}</span></h2>
    {profile?.stats&&<p className="faint">{profile.stats.rows===null?'Row count not measured':`${profile.stats.rowsEstimated?'About ':''}${profile.stats.rows.toLocaleString('en-US')} rows`}{profile.stats.lastProfiled?` · last profiled ${new Date(profile.stats.lastProfiled).toLocaleString('en-GB',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})}`:''}</p>}</div>
    <div className="er-profile-actions"><Button size="small" onClick={props.onAsk}>Ask about this table</Button><Button size="small" onClick={props.onOpen}>Open in Dictionary</Button></div></div>
    {!profile?<p role="status">Loading profile…</p>:<Table caption={`Columns of ${props.table}`} headers={['Column','Nulls','Distinct','Notes']} rows={profile.columns.map(column=>[
      <code key="c">{column.name}</code>,
      column.statsWithheld?'Withheld':column.nullRate===null?'—':<span key="n" className="er-nulls"><span className="er-nullbar" aria-hidden="true"><i style={{width:`${Math.min(100,column.nullRate*100)}%`}}/></span>{`${column.statisticsEstimated?'≈ ':''}${(column.nullRate*100).toLocaleString('en-US',{maximumFractionDigits:1})}%`}</span>,
      column.statsWithheld?'Withheld':column.distinctCount===null?'—':column.distinctFromSample?`${column.distinctCount.toLocaleString('en-US')} in a sample`:`${column.statisticsEstimated?'≈ ':''}${column.distinctCount.toLocaleString('en-US')}`,
      [column.key?'Key':'',column.tags.length?`Tagged ${column.tags.join(', ')}`:'',column.label&&column.label!==column.name?`Shown as ${column.label}`:''].filter(Boolean).join(' · ')||'—'])}/>}
    <p className="faint">Values in tagged columns are never sampled, stored or sent to the AI model, so their statistics are withheld.</p></section>;
}

type TagEvidence={tag:string;detection:'declared'|'inferred';reason:string};
type Classification={qualified_name:string;display_name?:string;sensitivity_tags:string[];sensitivity_evidence?:TagEvidence[]|null;object_name?:string;object_type?:'table'|'view';built_on?:string[]};
function describeTags(tags:string[],evidence?:TagEvidence[]|null){return tags.map(tag=>{const item=evidence?.find(entry=>entry.tag===tag);return item?.detection==='inferred'?`${uiCopy(tag)} (inferred: ${item.reason})`:uiCopy(tag);}).join(', ');}
class ApiError extends Error { constructor(message:string, readonly code?:string, readonly body?:Record<string,unknown>) { super(message); } }
type GroupSummary={groupCount:number;highest:{label:string;value:number};lowest:{label:string;value:number};spread:number;ties:Array<{value:number;labels:string[]}>};
type SourceChoice={question:string;options:Array<{sourceId:string;name:string}>};
const formatNumber=(value:number)=>value.toLocaleString('en-US',{maximumFractionDigits:2});
const listNames=(names:string[])=>names.length<=1?names.join(''):`${names.slice(0,-1).join(', ')} and ${names.at(-1)}`;
export function groupMeasureLabel(question: string): string {
  const text = question.trim().replace(/[?.!]+$/, '');
  const subject = text.match(/^(?:how many |(?:count|number) of )?(.+?) (?:per|by|for each)\b/i)?.[1]
    ?? text.match(/\b(?:fewest|most|least) (.+)$/i)?.[1];
  if (!subject) return answerTitle(text);
  return subject.charAt(0).toUpperCase() + subject.slice(1);
}

// Each source carries its connector's logo when its type is known (decision 82); the sentence's text is unchanged.
function AnswerSources(props:{run:AnalyticRun;name:(sourceId:string)=>string;type:(nameOrId:string)=>string|undefined}) {
  const selection=(props.run.modelProvenance?.find(call=>call.purpose==='plan')?.typedPlan as {source_selection?:{used:Array<{name:string;reason:string}>;unused:Array<{name:string;reason:string}>}}|undefined)?.source_selection;
  const used=selection?.used??[...new Set(props.run.plan.steps.map(step=>step.source_id))].map(id=>({name:props.name(id),reason:'',id}));
  const labelled=(item:{name:string;reason:string;id?:string})=>{const text=item.reason?`${item.name} (${item.reason})`:item.name;const type=props.type(item.id??item.name);return type?<ConnectorName type={type}>{text}</ConnectorName>:text;};
  return <p className="answer-sources"><strong>{used.length>1?'Sources used':'Source used'}:</strong> {used.map((item,index)=><React.Fragment key={`${item.name}-${index}`}>{index>0&&'; '}{labelled(item)}</React.Fragment>)}{selection?.unused.length?<span className="answer-sources-unused"> · Not used: {selection.unused.map(item=>`${item.name} (${item.reason})`).join('; ')}</span>:null}</p>;
}
/** Decision 97: features this deployment does not offer yet (null while loading). */
function useNotYetAvailable():Set<string>|null{
  const [items,setItems]=useState<Set<string>|null>(null);
  useEffect(()=>{let current=true;void fetch('/api/availability').then(response=>response.ok?response.json() as Promise<{notYetAvailable?:string[]}>:{notYetAvailable:[]}).then(result=>{if(current)setItems(new Set(result.notYetAvailable??[]));}).catch(()=>{if(current)setItems(new Set());});return()=>{current=false;};},[]);
  return items;
}
async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (response.status === 401) throw new Error('unauthorized');
  if (!response.ok) {
    const result = await response.json().catch(() => ({})) as { error?: string } & Record<string,unknown>;
    if(result.error==='workbook_file_missing')throw new ApiError('Workbook file not found, upload it again.',result.error,result);
    if(result.error==='analytic_query_unsupported')throw new ApiError('I can’t answer that question with the available sources and query types.',result.error,result);
    throw new ApiError(errorCopy(result.error),result.error,result);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // The workspace comes from the link (?tenant=), else the one last signed in to on this browser, else is typed in.
  const [tenantId,setTenantId]=useState(()=>{const fromLink=new URLSearchParams(location.search).get('tenant');if(fromLink)return fromLink;try{return localStorage.getItem('si-login-tenant')??'';}catch{return '';}});
  const [organization,setOrganization]=useState(tenantId);
  const [ssoOpen,setSsoOpen]=useState(false);
  // v1 readiness A3: single sign-on is offered only for a workspace whose identity provider is set up and enabled.
  const [ssoAvailable,setSsoAvailable]=useState(false);
  useEffect(()=>{
    const workspace=tenantId.trim();setSsoAvailable(false);if(!workspace)return;
    let current=true;const timer=setTimeout(()=>{void fetch(`/api/auth/sso?tenant=${encodeURIComponent(workspace)}`).then(response=>response.ok?response.json() as Promise<{available?:boolean}>:{available:false}).then(result=>{if(current)setSsoAvailable(result.available===true);}).catch(()=>{if(current)setSsoAvailable(false);});},250);
    return()=>{current=false;clearTimeout(timer);};
  },[tenantId]);
  const [error, setError] = useState('');
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setError('');
    try {
      await api('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantId: tenantId.trim(), email, password }) });
      if(tenantId.trim())try{localStorage.setItem('si-login-tenant',tenantId.trim());}catch{ /* Login remains successful when browser storage is disabled. */ }
      location.assign('/');
    } catch (error) {
      // Decision 96: after too many attempts the server says how long to wait; anything else stays the same message.
      setError(error instanceof ApiError && error.code==='too_many_attempts' && typeof error.body?.message==='string' ? error.body.message : 'Email or password is incorrect.');
    }
  }
  return <main className="login login-hero"><LoginIntro /><LoginOrbit /><div className="login-side"><form onSubmit={submit}><div className="login-brand"><Logo /><span>insyght</span></div><p className="login-product">Scale Data Hub</p><h1>Sign in</h1><p>Connect your data, and your agents do the rest.</p><label>Workspace<Input aria-label="Workspace" autoComplete="organization" required spellCheck={false} placeholder="your-workspace" value={tenantId} onChange={event => setTenantId(event.target.value)} /></label><label>Work email<Input aria-label="Email" autoComplete="username" type="email" required value={email} onChange={event => setEmail(event.target.value)} /></label><label>Password<Input autoComplete="current-password" type="password" required value={password} onChange={event => setPassword(event.target.value)} /></label>{error && <p role="alert" className="error">{error}</p>}<Button variant="primary" type="submit">Sign in<span aria-hidden="true" className="login-arrow">→</span></Button>{ssoAvailable&&<><div className="login-divider">or</div><Button type="button" onClick={()=>{setOrganization(tenantId.trim());setSsoOpen(true);}}>Continue with single sign-on</Button></>}<p className="muted login-invite">New here? Access is by invitation from your workspace admin.</p></form><PoweredBy /></div>{ssoOpen&&<Modal title="Continue with single sign-on" open onClose={()=>setSsoOpen(false)}><p>Enter the organization workspace code provided by your administrator.</p><label>Organization workspace<Input aria-label="Organization workspace" value={organization} onChange={event=>setOrganization(event.target.value)} /></label><Button variant="primary" disabled={!organization.trim()} onClick={()=>location.assign(`/api/auth/oidc/${encodeURIComponent(organization)}/start`)}>Continue</Button></Modal>}</main>;
}


function InvitesPage(){
  const [email,setEmail]=useState('');const [inviteUrl,setInviteUrl]=useState('');const [expiresAt,setExpiresAt]=useState('');const [message,setMessage]=useState('');
  async function create(event:React.FormEvent){event.preventDefault();setMessage('');try{const result=await api<{inviteUrl:string;expiresAt:string}>('/api/tenant/invites',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email})});setInviteUrl(result.inviteUrl);setExpiresAt(result.expiresAt);}catch(reason){setMessage(reason instanceof Error?reason.message:'Invite could not be created.');}}
  return <section className="page-section"><div className="page-heading"><div><h1>Invite members</h1><p>Create a single-use link that expires after 24 hours. Send it to the invited person.</p></div></div><form onSubmit={event=>void create(event)}><label>Email<Input aria-label="Email" type="email" required value={email} onChange={event=>setEmail(event.target.value)}/></label><Button variant="primary" type="submit">Create invite link</Button></form>{inviteUrl&&<div><label>Copyable invite link<Input aria-label="Copyable invite link" type="password" autoComplete="off" readOnly value={inviteUrl} onFocus={event=>event.currentTarget.select()}/></label><p>Expires {new Date(expiresAt).toLocaleString()}</p><Button onClick={()=>void navigator.clipboard.writeText(inviteUrl)}>Copy invite link</Button></div>}{message&&<p role="alert">{uiCopy(message)}</p>}</section>;
}

function InviteAcceptPage(){
  const query=new URLSearchParams(location.search);const tenantId=query.get('tenant')??'';const token=query.get('token')??'';
  const [displayName,setDisplayName]=useState('');const [password,setPassword]=useState('');const [accepted,setAccepted]=useState(false);const [error,setError]=useState('');
  async function accept(event:React.FormEvent){event.preventDefault();setError('');try{await api('/api/auth/invites/accept',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({tenantId,token,displayName,password})});setAccepted(true);}catch(reason){setError(reason instanceof Error?reason.message:'Invitation could not be accepted.');}}
  if(accepted)return <main className="login"><section><h1>Workspace access ready</h1><p>Your account is ready. Sign in to continue.</p><Button variant="primary" onClick={()=>location.assign(`/login?tenant=${encodeURIComponent(tenantId)}`)}>Go to sign in</Button></section><PoweredBy/></main>;
  return <main className="login"><form onSubmit={event=>void accept(event)}><div className="login-brand"><Logo/><span>insyght</span></div><p className="login-product">Scale Data Hub</p><h1>Accept invitation</h1><p>Set your name and password to join this workspace.</p><label>Your name<Input aria-label="Your name" required maxLength={120} value={displayName} onChange={event=>setDisplayName(event.target.value)}/></label><label>Create a password<Input aria-label="Create a password" type="password" minLength={12} required value={password} onChange={event=>setPassword(event.target.value)}/></label>{error&&<p role="alert" className="error">{uiCopy(error)}</p>}<Button variant="primary" type="submit" disabled={!tenantId||!token}>Accept invitation</Button></form><PoweredBy/></main>;
}

/** The collapsed sidebar is remembered per browser; a narrow screen starts collapsed when nothing is stored. */
const NAV_SECTIONS: Array<{ id: 'workspace' | 'platform'; label: string; items: Array<{ href: string; label: string; icon: string; current: (path: string) => boolean }> }> = [
  { id: 'workspace', label: 'Workspace', items: [
    { href: '/', label: 'Home', icon: '⌂', current: (path) => path === '/' },
    { href: '/connectors', label: 'Connectors', icon: '♧', current: (path) => path.startsWith('/connectors') },
    { href: '/dictionary', label: 'Dictionary', icon: '▤', current: (path) => path.startsWith('/dictionary') },
    { href: '/lineage', label: 'Lineage', icon: '⌘', current: (path) => path.startsWith('/lineage') || path.startsWith('/er') },
  ] },
  { id: 'platform', label: 'Platform', items: [
    { href: '/agents', label: 'Agents', icon: '♙', current: (path) => path.startsWith('/agents') },
    { href: '/bi-reports', label: 'BI reports', icon: '▧', current: (path) => path.startsWith('/bi-reports') },
    // Hub integrations is not in the sidebar until phase 4 is reviewed: it came from the phase 4 spec, which is
    // "approved by agent, pending review", and CLAUDE.md 10.2's sidebar does not list it. The /hub route stays.
    { href: '/approval-matrix', label: 'Approval matrix', icon: '✓', current: (path) => path.startsWith('/approval-matrix') },
    { href: '/controls', label: 'Controls', icon: '⚙', current: (path) => path.startsWith('/controls') },
  ] },
];

function loadCollapsed(): boolean {
  try { const stored = localStorage.getItem('nav-collapsed'); if (stored !== null) return stored === 'true'; } catch { /* storage unavailable */ }
  return typeof window !== 'undefined' && window.innerWidth <= 760;
}

function loadGroups(): NavGroups {
  try { return { workspace: localStorage.getItem('nav-workspace') !== 'false', platform: localStorage.getItem('nav-platform') !== 'false', recent: localStorage.getItem('nav-recent') !== 'false' }; }
  catch { return { workspace: true, platform: true, recent: true }; }
}

/** Decision 88: the answer to one new-object alert. */
async function decideHeldObjects(findingId:string,choice:NewObjectsChoice){await api(`/api/findings/${findingId}/new-objects`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({choice})});}

function ConnectorsPage(props: { connections: Connection[]; reload: () => Promise<void>; navigate: Navigate }) {
  // The list is fetched when the page opens and, while any profile is queued or running, every few seconds, so a card
  // never shows a job state the Profile page has already moved past (finding 2: "Profile queued" after it completed).
  const {reload}=props;
  const collectionState = useCollections(api);
  const open=props.connections.some(connection=>connection.lastJobState==='QUEUED'||connection.lastJobState==='RUNNING');
  useEffect(()=>{void reload().catch(()=>undefined);},[reload]);
  useEffect(()=>{if(!open)return;const timer=setInterval(()=>void reload().catch(()=>undefined),5_000);return()=>clearInterval(timer);},[open,reload]);
  const [connectionId,setConnectionId]=useState('');
  const [starting,setStarting]=useState(false);const startingRef=useRef(false);
  // Bug 6: run a profile of an active connection in the background, and remove a connection (history kept, agent retired).
  const [removing,setRemoving]=useState<Connection|null>(null);const [managing,setManaging]=useState<Connection|null>(null);
  async function runProfileNow(id:string){setError('');try{await api(`/api/connections/${id}/profile-jobs`,{method:'POST'});await props.reload();props.navigate(`/profile/${id}`);}catch(reason){setError(reason instanceof Error?reason.message:'The profile could not be started.');}}
  async function removeConnection(id:string){setError('');try{await api(`/api/connections/${id}`,{method:'DELETE'});setRemoving(null);await props.reload();}catch(reason){setRemoving(null);setError(reason instanceof Error?reason.message:'The connection could not be removed.');}}
  const [dbtReplacement,setDbtReplacement]=useState<Connection|null>(null);
  const [tableauReplacement,setTableauReplacement]=useState<Connection|null>(null);
  const [tableauFile,setTableauFile]=useState<{file:File|null;warehouseId:string}>({file:null,warehouseId:''});
  const notYet=useNotYetAvailable();
  const [connectorType,setConnectorType]=useState<'postgres'|'sql_server'|'snowflake'|'databricks'|'excel'|'dbt'|'tableau'>('postgres');const [workbook,setWorkbook]=useState<File|null>(null);
  const [dbtFiles,setDbtFiles]=useState<{manifest:File|null;catalog:File|null;warehouseId:string}>({manifest:null,catalog:null,warehouseId:''});
  const [stage,setStage]=useState<'closed'|'form'|'write_warning'|'scope'|'complete'>('closed');
  // Decision 75: why the tested login is not read-only, and whether the person chose "Connect anyway".
  const [writeAccess,setWriteAccess]=useState<string|null>(null);
  // The scope step lists the source's catalog before activation; nothing outside "Profile and query" is profiled.
  const [catalog,setCatalog]=useState<{state:'loading'|'ready'|'failed';objects:CatalogObject[];error?:string}>({state:'loading',objects:[]});
  const [scopeModes,setScopeModes]=useState<Record<string,ScopeMode>>({});
  const loadCatalog=React.useCallback((id:string)=>{setCatalog({state:'loading',objects:[]});setScopeModes({});void api<{objects:CatalogObject[]}>(`/api/connections/${id}/catalog`).then(result=>setCatalog({state:'ready',objects:result.objects})).catch(reason=>setCatalog({state:'failed',objects:[],error:reason instanceof Error?reason.message:'The catalog could not be read.'}));},[]);
  useEffect(()=>{if(stage==='scope'&&connectionId)loadCatalog(connectionId);},[stage,connectionId,loadCatalog]);
  const [message,setMessage]=useState('');const [error,setError]=useState('');
  const [credential,setCredential]=useState({displayName:'',host:'',port:'5432',database:'',username:'',password:'',sslMode:'require',trustServerCertificate:false});
  const [snowflake,setSnowflake]=useState({account:'',warehouse:'',database:'',role:'',username:'',authMethod:'key_pair' as 'key_pair'|'password',privateKey:'',passphrase:'',password:''});
  const [databricks,setDatabricks]=useState({host:'',httpPath:'',catalog:'',schemas:'',authMethod:'pat' as 'pat'|'oauth_m2m',token:'',clientId:'',clientSecret:''});
  const visibleConnections=props.connections.filter(connection=>connection.status==='active').sort((a,b)=>Number(Boolean(b.lastJobState))-Number(Boolean(a.lastJobState)));
  const collections = collectionState.data?.collections ?? [];
  const allGroups = collectionViews(collections, visibleConnections.map(connection => connection.connectionId));
  // The Collection dropdown: All shows every heading; a collection (or Ungrouped) shows only its own.
  const { selected: collectionId, select: setCollectionId } = useCollectionSelection(collectionState, allGroups);
  const connectorGroups = collectionId === 'all' ? allGroups : allGroups.filter(group => group.id === collectionId);
  async function createDraft(event:React.FormEvent){event.preventDefault();setError('');setMessage('');if(connectorType==='excel'){await uploadWorkbook();return;}if(connectorType==='dbt'){await importDbt();return;}if(connectorType==='tableau'){await importTableau();return;}try{const created=await api<{connectionId:string}>('/api/connections',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...(connectionId?{draftConnectionId:connectionId}:{}),...(connectorType==='snowflake'?{connectorType,displayName:credential.displayName,snowflake:{...snowflake,role:snowflake.role||null}}:connectorType==='databricks'?{connectorType,displayName:credential.displayName,databricks:{host:databricks.host.trim(),httpPath:databricks.httpPath.trim(),catalog:databricks.catalog.trim(),schemas:databricks.schemas.split(',').map(item=>item.trim()).filter(Boolean),authMethod:databricks.authMethod,...(databricks.authMethod==='pat'?{token:databricks.token}:{clientId:databricks.clientId.trim(),clientSecret:databricks.clientSecret})}}:{connectorType,displayName:credential.displayName,credential:{...credential,port:Number(credential.port)}})})});setConnectionId(created.connectionId);const tested=await api<{ok:boolean;readOnly:boolean;writeAccess?:{reason:string}}>(`/api/connections/${created.connectionId}/test`,{method:'POST'});if(!tested.ok)throw new Error('connection_test_failed');if(!tested.readOnly&&tested.writeAccess){setWriteAccess(tested.writeAccess.reason);setStage('write_warning');return;}if(!tested.readOnly)throw new Error('The supplied login must be read-only.');setWriteAccess(null);setStage('scope');}catch(reason){setError(reason instanceof Error?reason.message:'Connection test failed. Check the host and read-only credentials.');}}
  async function importDbt(){
    if(!dbtReplacement&&!dbtFiles.warehouseId){setError('Choose the warehouse connection this dbt project builds into.');return;}
    if(!dbtFiles.manifest||!dbtFiles.catalog){setError('Choose both manifest.json and catalog.json from the dbt target folder.');return;}
    let manifest:unknown;let catalog:unknown;
    try{manifest=JSON.parse(await dbtFiles.manifest.text());catalog=JSON.parse(await dbtFiles.catalog.text());}catch{setError('Both files must be the JSON files dbt writes to its target folder.');return;}
    try{
      const created=dbtReplacement??await api<{connectionId:string}>('/api/connections',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({connectorType:'dbt',displayName:credential.displayName,warehouseConnectionId:dbtFiles.warehouseId})});setConnectionId(created.connectionId);
      const result=await api<{imported:{models:number;tableEdges:number;columnEdges:number;gaps:number;modelsNotInWarehouse:string[]}}>(`/api/connections/${created.connectionId}/dbt-artifacts`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({manifest,catalog})});
      const imported=result.imported;
      setMessage(`Imported ${plural(imported.models,'model')}: ${plural(imported.tableEdges,'table link')} declared by dbt, ${plural(imported.columnEdges,'column link')} parsed from the compiled SQL, and ${plural(imported.gaps,'missing link')}.${imported.modelsNotInWarehouse.length?` Not found in the warehouse connection: ${imported.modelsNotInWarehouse.join(', ')}.`:''}`);
      setStage('complete');await props.reload();
    }catch(reason){setError(reason instanceof Error?reason.message:'The dbt project could not be imported.');}
  }
  async function importTableau(){
    if(!tableauReplacement&&!tableauFile.warehouseId){setError('Choose the warehouse connection the workbook reads.');return;}
    const file=tableauFile.file;
    if(!file){setError('Choose the Tableau workbook (.twb) to upload.');return;}
    if(file.name.toLowerCase().endsWith('.twbx')){setError('Packaged workbooks (.twbx) are not read yet. In Tableau, save the workbook as a .twb file and upload that.');return;}
    if(!file.name.toLowerCase().endsWith('.twb')){setError('Upload a Tableau workbook saved as .twb.');return;}
    try{
      const created=tableauReplacement??await api<{connectionId:string}>('/api/connections',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({connectorType:'tableau',displayName:credential.displayName,warehouseConnectionId:tableauFile.warehouseId})});setConnectionId(created.connectionId);
      const result=await api<{imported:{datasources:number;worksheets:number;columnEdges:number;reportEdges:number;gaps:number}}>(`/api/connections/${created.connectionId}/tableau-workbook`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({workbook:await file.text()})});
      const imported=result.imported;
      setMessage(`Imported ${plural(imported.worksheets,'worksheet')} from ${plural(imported.datasources,'data source')}: ${plural(imported.columnEdges,'column link')}, ${plural(imported.reportEdges,'worksheet field')} and ${plural(imported.gaps,'missing link')}. Custom SQL and formulas were read for lineage and not stored.`);
      setStage('complete');await props.reload();
    }catch(reason){setError(reason instanceof Error?reason.message:'The Tableau workbook could not be imported.');}
  }
  async function uploadWorkbook(){
    if(!workbook){setError('Choose an .xlsx workbook to upload.');return;}
    if(!workbook.name.toLowerCase().endsWith('.xlsx')){setError('Upload an Excel workbook saved as .xlsx.');return;}
    try{
      const created=await api<{connectionId:string}>('/api/connections',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({connectorType:'excel',displayName:credential.displayName})});setConnectionId(created.connectionId);
      const uploaded=await api<{sheets:Array<{sheetName:string;rowCount:number;columnCount:number}>}>(`/api/connections/${created.connectionId}/workbooks`,{method:'POST',headers:{'content-type':'application/octet-stream'},body:await workbook.arrayBuffer()});
      await api(`/api/connections/${created.connectionId}/test`,{method:'POST'});
      setMessage(`Workbook checked: ${uploaded.sheets.length.toLocaleString('en-US')} ${uploaded.sheets.length===1?'sheet':'sheets'} (${uploaded.sheets.map(sheet=>`${sheet.sheetName}, ${sheet.rowCount.toLocaleString('en-US')} rows`).join('; ')}).`);setStage('scope');
    }catch(reason){setError(reason instanceof Error?reason.message:'The workbook could not be uploaded.');}
  }
  // Decision 57: activation returns once the agent is created; profiling runs in the background and the Profile page
  // shows its progress. A second click while the first is in flight does nothing.
  async function activate(){if(startingRef.current)return;startingRef.current=true;setStarting(true);setError('');try{await api<{connectionId:string;jobId:string}>(`/api/connections/${connectionId}/activate`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({scope:scopeRules(catalog.objects,scopeModes),...(writeAccess?{connectAnyway:true}:{})})});await props.reload();close();props.navigate(`/profile/${connectionId}`);}catch(reason){setError(reason instanceof Error?reason.message:'Profiling could not be started. Check the connection and try again.');}finally{startingRef.current=false;setStarting(false);}}
  function close(){setDbtReplacement(null);setTableauReplacement(null);setStage('closed');setConnectionId('');setError('');setWriteAccess(null);}
  return <section className="connectors-page"><div className="page-heading"><div><p className="eyebrow">Data sources</p><h1>Connectors</h1><p>Connect sources and manage the profiles that keep your answers current.</p></div><Button variant="primary" onClick={()=>{setStage('form');setError('');setMessage('');}}>＋ Add connector</Button></div>
    <CollectionToolbar state={collectionState} views={allGroups} connections={visibleConnections.length} selected={collectionId} onSelect={setCollectionId}/>
    {error&&stage==='closed'&&!dbtReplacement&&!tableauReplacement&&<p role="alert" className="error">{error}</p>}
    {visibleConnections.length===0?<EmptyState title="No sources connected" description="Connect a read-only source to start building your catalog and profile." action={<Button variant="primary" onClick={()=>setStage('form')}>Add connector</Button>}/>:<>{connectorGroups.map(group => <section className="collection-group" key={group.id} aria-label={group.name}><h2>{group.name}</h2><div className="cards connector-grid">{visibleConnections.filter(connection => group.connectionIds.includes(connection.connectionId)).map(connection=><article className="connector-card" key={connection.connectionId}><div className="connector-card-head"><ConnectorIcon type={connection.connectorType} decorative/><div><h2>{connectionDisplayName(connection)}</h2><small>{connectorTypeLabel(connection.connectorType)}</small></div><Badge tone="good">Connected</Badge></div>{(() => {
      const memberships = collections.filter(item => item.connectionIds.includes(connection.connectionId));
      return memberships.length > 1 ? <p className="faint">Collections · {memberships.map(item => item.name).join(', ')}</p> : null;
    })()}{connection.connectorType==='tableau'?<><p className="faint">Reads workbook metadata only</p><p>Warehouse: {connection.warehouseName??'Unavailable'}</p>
    <dl className="connector-facts"><dt>Found</dt><dd>{connection.tableauImport?plural(connection.tableauImport.worksheets,'worksheet'):'Not imported'}</dd><dt>Scope</dt><dd>{connection.tableauImport?plural(connection.tableauImport.datasources,'data source'):'—'}</dd><dt>Last import</dt><dd>{connection.tableauImport?new Date(connection.tableauImport.importedAt).toLocaleString():'Import date unavailable'}</dd></dl>
    <div className="actions"><Button size="small" onClick={()=>props.navigate('/bi-reports')}>Reports</Button>
    <Button size="small" onClick={()=>props.navigate('/lineage')}>View lineage</Button>
    <Button size="small" onClick={()=>{setTableauReplacement(connection);setTableauFile({file:null,warehouseId:''});setError('');}}>Upload new workbook</Button>
    <Button size="small" onClick={()=>setManaging(connection)}>Manage</Button></div></>:connection.connectorType==='dbt'?<><p>Warehouse: {connection.warehouseName??'Unavailable'}</p>
    <p>Last import: {connection.dbtImport?new Date(connection.dbtImport.importedAt).toLocaleString():'Import date unavailable'}</p>
    {connection.dbtImport&&<p>{plural(connection.dbtImport.models,'model')} · {plural(connection.dbtImport.tests,'test')}</p>}
    {/* Decision 89: after a warehouse change, what the stored import could not link in the new warehouse; uploading a manifest built for it is optional. */}
    {connection.warehouseChange&&(connection.warehouseChange.sourcesNotFound>0||connection.warehouseChange.modelsNeedingManifest>0)&&<div className="warehouse-change-note">
      {connection.warehouseChange.sourcesNotFound>0&&<p>{connection.warehouseChange.sourcesNotFound===1?'1 source wasn’t':`${connection.warehouseChange.sourcesNotFound.toLocaleString()} sources weren’t`} found in the new warehouse.</p>}
      {connection.warehouseChange.modelsNeedingManifest>0&&<p className="faint">Column lineage for {plural(connection.warehouseChange.modelsNeedingManifest,'model')} needs a manifest built for it.</p>}
      <Button size="small" onClick={()=>{setDbtReplacement(connection);setDbtFiles({manifest:null,catalog:null,warehouseId:''});setError('');}}>Upload a manifest built for it</Button></div>}
    <div className="actions"><Button size="small" onClick={()=>{setDbtReplacement(connection);setDbtFiles({manifest:null,catalog:null,warehouseId:''});setError('');}}>Upload new manifest</Button>
    <Button size="small" onClick={()=>props.navigate('/lineage')}>View lineage</Button>
    <Button size="small" onClick={()=>setManaging(connection)}>Manage</Button></div></>:(()=>{const status=profileStatus({state:connection.lastJobState,at:connection.lastJobAt??null,failure:connection.lastJobFailure??null,failed:connection.lastJobFailed??null,limited:connection.lastJobLimited??null,completedAt:connection.lastCompletedAt??null,nightlySkippedAt:connection.nightlySkippedAt??null});
      return <><div className="connector-card-status"><Badge tone={connection.agentId?'good':'muted'}>{connection.agentId?'Agent created':'Connection active'}</Badge><Badge tone={status.tone}>{status.badge}</Badge>{connection.writeCapableLogin&&<Badge tone="warn">Write-capable login</Badge>}</div><p>{status.line}</p>{(connection.newObjects?.length??0)>0&&<p className="new-objects-summary"><Badge tone="warn">{plural(connection.newObjects!.length,'new-object alert')}</Badge> · <a href={`/profile/${connection.connectionId}`} onClick={event=>{event.preventDefault();props.navigate(`/profile/${connection.connectionId}`,{back:{label:'Connectors',url:'/connectors'}});}}>Review</a></p>}<div className="actions"><Button size="small" onClick={()=>props.navigate(`/profile/${connection.connectionId}`,{back:{label:'Connectors',url:'/connectors'}})}>Profile</Button><Button size="small" onClick={()=>props.navigate(`/dictionary?connection=${connection.connectionId}`,{back:{label:'Connectors',url:'/connectors'}})}>Dictionary</Button><Button size="small" onClick={()=>props.navigate(`/er?connection=${connection.connectionId}`,{back:{label:'Connectors',url:'/connectors'}})}>ER diagram</Button>
        {status.canRun&&<Button size="small" onClick={()=>void runProfileNow(connection.connectionId)}>Run profile now</Button>}<Button size="small" onClick={()=>setManaging(connection)}>Manage</Button></div></>;})()}</article>)}</div></section>)}</>}
    {managing&&<ManageConnectionPanel connectionId={managing.connectionId} api={api} errorText={uiCopy} onClose={()=>setManaging(null)} onChanged={props.reload}
      onRemove={()=>{const target=managing;setManaging(null);setRemoving(target);}} openControls={()=>{const target=managing;setManaging(null);props.navigate(`/controls?connection=${encodeURIComponent(target.connectionId)}`,{back:{label:'Connectors',url:'/connectors'}});}}/>}
    {removing&&<Modal title={`Remove ${connectionDisplayName(removing)}?`} open onClose={()=>setRemoving(null)}><p>Its agent is retired and it is no longer profiled or queried. Its stored credentials are deleted. Everything already learned about it is kept as history and stays visible for past dates; nothing in the source is changed.</p>
      <div className="actions"><Button onClick={()=>setRemoving(null)}>Cancel</Button><Button variant="primary" onClick={()=>void removeConnection(removing.connectionId)}>Remove connection</Button></div></Modal>}
    {dbtReplacement&&stage==='closed'&&<Modal title="Upload new manifest" open onClose={close}><form onSubmit={event=>{event.preventDefault();void importDbt();}}>
      <label>manifest.json<FileInput label="manifest.json" accept=".json" onChange={event=>setDbtFiles(files=>({...files,manifest:event.target.files?.[0]??null}))}/></label>
      <label>catalog.json<FileInput label="catalog.json" accept=".json" onChange={event=>setDbtFiles(files=>({...files,catalog:event.target.files?.[0]??null}))}/></label>
      {error&&<p role="alert">{error}</p>}<Button type="submit">Upload</Button></form></Modal>}
    {tableauReplacement&&stage==='closed'&&<Modal title="Upload new workbook" open onClose={close}><form onSubmit={event=>{event.preventDefault();void importTableau();}}>
      <label>Tableau workbook (.twb)<FileInput label="Tableau workbook (.twb)" accept=".twb" onChange={event=>{setError('');const file=event.target.files?.[0]??null;setTableauFile(files=>({...files,file}));}}/></label>
      <p>Links the new workbook no longer shows are closed and kept in history.</p>
      {error&&<p role="alert" className="error">{uiCopy(error)}</p>}<Button type="submit">Upload</Button></form></Modal>}
    {stage==='form'&&<Modal title={connectorType==='excel'?'Add an Excel workbook':connectorType==='dbt'?'Add a dbt project':connectorType==='tableau'?'Add a Tableau workbook':`Add a ${connectorType==='postgres'?'PostgreSQL':connectorType==='snowflake'?'Snowflake':connectorType==='databricks'?'Databricks':'SQL Server'} source`} open onClose={close}><form onSubmit={event=>void createDraft(event)}><label>Source type<Select aria-label="Source type" value={connectorType} onChange={event=>{const value=event.target.value as 'postgres'|'sql_server'|'snowflake'|'databricks'|'excel'|'dbt'|'tableau';setConnectorType(value);setError('');if(value==='postgres'||value==='sql_server')setCredential({...credential,port:value==='sql_server'?'1433':'5432'});}}><option value="postgres">PostgreSQL</option><option value="sql_server">SQL Server</option><option value="snowflake" disabled={notYet?.has('snowflake')??true}>{notYet?.has('snowflake')===false?'Snowflake':'Snowflake (Not available yet)'}</option><option value="databricks" disabled={notYet?.has('databricks')??true}>{notYet?.has('databricks')===false?'Databricks':'Databricks (Not available yet)'}</option><option value="excel">Excel workbook</option><option value="dbt">dbt project</option><option value="tableau">Tableau workbook</option></Select><ConnectorIcon type={connectorType} className="source-type-icon" decorative/></label><label>Connection name<Input aria-label="Connection name" required maxLength={120} value={credential.displayName} onChange={event=>setCredential({...credential,displayName:event.target.value})}/></label>{connectorType==='tableau'?<><label>Warehouse connection<Select aria-label="Warehouse connection" required value={tableauFile.warehouseId} onChange={event=>setTableauFile({...tableauFile,warehouseId:event.target.value})}><option value="">Choose the database the workbook reads</option>{visibleConnections.filter(connection=>connection.connectorType==='postgres'||connection.connectorType==='sql_server'||connection.connectorType==='snowflake'||connection.connectorType==='databricks').map(connection=><option key={connection.connectionId} value={connection.connectionId}>{connection.displayName||connection.connectorType}</option>)}</Select></label><label>Tableau workbook (.twb)<FileInput label="Tableau workbook (.twb)" accept=".twb" onChange={event=>{setError('');setTableauFile({...tableauFile,file:event.currentTarget.files?.[0]??null});}}/></label><p>Data sources, field mappings, calculated fields and worksheets are read to trace each worksheet to its columns. Custom SQL and formulas are read for lineage and not stored; the file itself is not kept.</p>{error&&<p role="alert" className="error">{uiCopy(error)}</p>}<div className="actions"><Button type="button" onClick={close}>Cancel</Button><Button variant="primary" type="submit">Upload and import</Button></div></>:connectorType==='dbt'?<><label>Warehouse connection<Select aria-label="Warehouse connection" required value={dbtFiles.warehouseId} onChange={event=>setDbtFiles({...dbtFiles,warehouseId:event.target.value})}><option value="">Choose the database dbt builds into</option>{visibleConnections.filter(connection=>connection.connectorType==='postgres'||connection.connectorType==='sql_server'||connection.connectorType==='snowflake'||connection.connectorType==='databricks').map(connection=><option key={connection.connectionId} value={connection.connectionId}>{connection.displayName||connection.connectorType}</option>)}</Select></label><label>manifest.json<FileInput label="manifest.json" accept=".json,application/json" onChange={event=>setDbtFiles({...dbtFiles,manifest:event.currentTarget.files?.[0]??null})}/></label><label>catalog.json<FileInput label="catalog.json" accept=".json,application/json" onChange={event=>setDbtFiles({...dbtFiles,catalog:event.currentTarget.files?.[0]??null})}/></label><p>Upload the two files dbt writes to its target folder after <code>dbt docs generate</code>. Models, dependencies and column types are read; compiled SQL is parsed for column lineage and is not stored.</p>{error&&<p role="alert" className="error">{uiCopy(error)}</p>}<div className="actions"><Button type="button" onClick={close}>Cancel</Button><Button variant="primary" type="submit">Upload and import</Button></div></>:connectorType==='excel'?<><label>Workbook file<FileInput label="Workbook file" accept=".xlsx" onChange={event=>setWorkbook(event.currentTarget.files?.[0]??null)}/></label><p>Each sheet with a header row becomes a table. The file is encrypted for your workspace and is never changed.</p>{error&&<p role="alert" className="error">{uiCopy(error)}</p>}<div className="actions"><Button type="button" onClick={close}>Cancel</Button><Button variant="primary" type="submit">Upload and test</Button></div></>:connectorType==='snowflake'?<><label>Account<Input aria-label="Account" required placeholder="orgname-accountname" value={snowflake.account} onChange={event=>setSnowflake({...snowflake,account:event.target.value})}/></label><label>Warehouse<Input aria-label="Warehouse" required value={snowflake.warehouse} onChange={event=>setSnowflake({...snowflake,warehouse:event.target.value})}/></label><label>Database<Input aria-label="Database" required value={snowflake.database} onChange={event=>setSnowflake({...snowflake,database:event.target.value})}/></label><label>Role (optional)<Input aria-label="Role (optional)" value={snowflake.role} onChange={event=>setSnowflake({...snowflake,role:event.target.value})}/></label><label>Username<Input aria-label="Username" required value={snowflake.username} onChange={event=>setSnowflake({...snowflake,username:event.target.value})}/></label><label>Authentication<Select aria-label="Authentication" value={snowflake.authMethod} onChange={event=>setSnowflake({...snowflake,authMethod:event.target.value as 'key_pair'|'password'})}><option value="key_pair">Key pair</option><option value="password">Password</option></Select></label>{snowflake.authMethod==='key_pair'?<><label>Private key (PEM)<Textarea aria-label="Private key (PEM)" required rows={4} value={snowflake.privateKey} onChange={event=>setSnowflake({...snowflake,privateKey:event.target.value})}/></label><label>Key passphrase (optional)<Input aria-label="Key passphrase (optional)" type="password" value={snowflake.passphrase} onChange={event=>setSnowflake({...snowflake,passphrase:event.target.value})}/></label></>:<label>Password<Input aria-label="Password" type="password" required value={snowflake.password} onChange={event=>setSnowflake({...snowflake,password:event.target.value})}/></label>}<p>Use a role that can read the selected database but cannot create, update, or delete records. Profiling runs on this warehouse and uses its credits.</p><ConnectorGrantsPanel type="snowflake" names={{database:snowflake.database,role:snowflake.role,warehouse:snowflake.warehouse}}/>{error&&<p role="alert" className="error">{uiCopy(error)}</p>}<div className="actions"><Button type="button" onClick={close}>Cancel</Button><Button variant="primary" type="submit">Test connection</Button></div></>:connectorType==='databricks'?<><label>Server hostname<Input aria-label="Server hostname" required placeholder="adb-1234567890123456.7.azuredatabricks.net" value={databricks.host} onChange={event=>setDatabricks({...databricks,host:event.target.value})}/></label><label>HTTP path<Input aria-label="HTTP path" required placeholder="/sql/1.0/warehouses/abc123" value={databricks.httpPath} onChange={event=>setDatabricks({...databricks,httpPath:event.target.value})}/></label><label>Catalog<Input aria-label="Catalog" required placeholder="main or hive_metastore" value={databricks.catalog} onChange={event=>setDatabricks({...databricks,catalog:event.target.value})}/></label><label>Schemas (optional)<Input aria-label="Schemas (optional)" placeholder="Leave empty for every schema, or list them: sales, finance" value={databricks.schemas} onChange={event=>setDatabricks({...databricks,schemas:event.target.value})}/></label><label>Authentication<Select aria-label="Authentication" value={databricks.authMethod} onChange={event=>setDatabricks({...databricks,authMethod:event.target.value as 'pat'|'oauth_m2m'})}><option value="pat">Personal access token</option><option value="oauth_m2m">OAuth machine-to-machine</option></Select></label>{databricks.authMethod==='pat'?<label>Access token<Input aria-label="Access token" type="password" autoComplete="off" required value={databricks.token} onChange={event=>setDatabricks({...databricks,token:event.target.value})}/></label>:<><label>Client ID<Input aria-label="Client ID" required value={databricks.clientId} onChange={event=>setDatabricks({...databricks,clientId:event.target.value})}/></label><label>Client secret<Input aria-label="Client secret" type="password" autoComplete="off" required value={databricks.clientSecret} onChange={event=>setDatabricks({...databricks,clientSecret:event.target.value})}/></label></>}<p>Use a principal that can read the selected catalog but cannot create, change or own anything in it. Profiling runs on this SQL warehouse and uses its compute.</p><ConnectorGrantsPanel type="databricks" names={{catalog:databricks.catalog,login:databricks.authMethod==='oauth_m2m'?databricks.clientId:''}}/>{error&&<p role="alert" className="error">{uiCopy(error)}</p>}<div className="actions"><Button type="button" onClick={close}>Cancel</Button><Button variant="primary" type="submit">Test connection</Button></div></>:<><label>Host<Input aria-label="Host" required value={credential.host} onChange={event=>setCredential({...credential,host:event.target.value})}/></label><label>Port<Input aria-label="Port" type="number" required value={credential.port} onChange={event=>setCredential({...credential,port:event.target.value})}/></label><label>Database<Input aria-label="Database" required value={credential.database} onChange={event=>setCredential({...credential,database:event.target.value})}/></label><label>Username<Input aria-label="Username" required value={credential.username} onChange={event=>setCredential({...credential,username:event.target.value})}/></label><label>Password<Input aria-label="Password" type="password" required value={credential.password} onChange={event=>setCredential({...credential,password:event.target.value})}/></label>{connectorType==='postgres'?<label>SSL mode<Select aria-label="SSL mode" value={credential.sslMode} onChange={event=>setCredential({...credential,sslMode:event.target.value})}><option value="require">Require</option><option value="verify-full">Verify full</option><option value="disable">Disable</option></Select></label>:<label className="checkbox-label"><Input type="checkbox" aria-label="Trust server certificate" checked={credential.trustServerCertificate} onChange={event=>setCredential({...credential,trustServerCertificate:event.target.checked})}/>Trust server certificate (local test source only)</label>}<p>Use credentials that can read the selected database but cannot create, update, or delete records.</p>{(connectorType==='postgres'||connectorType==='sql_server')&&<ConnectorGrantsPanel type={connectorType} names={{database:credential.database,login:credential.username}}/>}{error&&<p role="alert" className="error">{uiCopy(error)}</p>}<div className="actions"><Button type="button" onClick={close}>Cancel</Button><Button variant="primary" type="submit">Test connection</Button></div></>}</form></Modal>}
    {stage==='write_warning'&&<Modal title="This login can create or change objects" open onClose={close}><p>This role can create or change objects. Scale Insyght only reads, and every statement goes through the SQL guard, but a read-only role is safer.</p><p>{WRITE_ACCESS_REASONS[writeAccess??'']??'It holds more than read access.'} Connecting anyway is recorded on the connection, and its card and Controls show “Write-capable login”.</p><div className="actions"><Button type="button" onClick={close}>Cancel</Button><Button variant="primary" type="button" onClick={()=>setStage('scope')}>Connect anyway</Button></div></Modal>}
    {stage==='scope'&&<Modal title="Choose scope" open onClose={close}>{message&&<p role="status">{message}</p>}<p>Choose what to profile. Out-of-scope objects are never sampled or queried; list-only objects are recorded by name and type only. You can change this later in Controls.</p>{catalog.state==='loading'&&<p className="scope-step__loading" aria-live="polite">Reading the catalog…</p>}{catalog.state==='failed'&&<><p role="alert" className="error">{uiCopy(catalog.error??'')}</p><div><Button size="small" onClick={()=>loadCatalog(connectionId)}>Try again</Button></div></>}{catalog.state==='ready'&&(catalog.objects.length?<ScopeStep objects={catalog.objects} modes={scopeModes} onChange={setScopeModes}/>:<p>No tables or views were found that this login can see.</p>)}{error&&<p role="alert" className="error">{uiCopy(error)}</p>}<div className="actions"><Button onClick={close}>Cancel</Button><Button variant="primary" disabled={starting||catalog.state!=='ready'} aria-busy={starting} onClick={()=>void activate()}>{starting?'Starting…':catalog.objects.filter(object=>(scopeModes[object.qualifiedName]??'profile')==='profile').length?'Start profiling':'Connect and list names only'}</Button></div></Modal>}
    {stage==='complete'&&<Modal title={connectorType==='dbt'||dbtReplacement?'dbt project imported':connectorType==='tableau'||tableauReplacement?'Tableau workbook imported':'Discovery complete'} open onClose={close}><p role="status">{message}</p><div className="actions"><Button onClick={close}>Close</Button></div></Modal>}
  </section>;
}
function ProfilePage(props: { connectionId: string; navigate: Navigate; connection?: Connection | undefined; reloadConnections?: () => Promise<void> }) {
  const [profile, setProfile] = useState<Record<string, unknown> | null>(null);
  const [classifications,setClassifications]=useState<Classification[]>([]);
  // Decision 88: open new-object alerts, read with the profile itself (7 Dec 2026: the banner showed the app's older list).
  const [alerts,setAlerts]=useState<NewObjectsAlert[]>([]);
  const [loading,setLoading]=useState(true);const [loadError,setLoadError]=useState('');const [round,setRound]=useState(0);const [starting,setStarting]=useState(false);
  // Shows the job's real state (bug 6): loaded once, then polled only while a job is queued or running, so the page
  // never flips between "being prepared" and "not available". A load error is shown and retried, never hidden.
  useEffect(() => { let cancelled=false;let timer:ReturnType<typeof setTimeout>|undefined;
    const load=()=>{void api<{profile:Record<string,unknown>|null;classifications:Classification[];newObjects?:NewObjectsAlert[]}>(`/api/connections/${props.connectionId}/profile`).then(result=>{if(cancelled)return;setLoadError('');setClassifications(result.classifications);setAlerts(result.newObjects??[]);setProfile(result.profile);setLoading(false);
      const state=String(result.profile?.state??'');if(state==='QUEUED'||state==='RUNNING')timer=setTimeout(load,1500);})
      .catch(reason=>{if(cancelled)return;setLoading(false);setLoadError(reason instanceof Error?reason.message:'The profile could not be loaded.');timer=setTimeout(load,5000);});};
    load();return()=>{cancelled=true;if(timer)clearTimeout(timer);}; }, [props.connectionId,round]);
  async function runNow(){setStarting(true);setLoadError('');try{await api(`/api/connections/${props.connectionId}/profile-jobs`,{method:'POST'});setRound(value=>value+1);}catch(reason){setLoadError(reason instanceof Error?reason.message:'The profile could not be started.');}finally{setStarting(false);}}
  const progress=profile?profileProgress(profile as ProfileJob):null;
  const canRun=!props.connection||['postgres','sql_server','snowflake','databricks','excel'].includes(props.connection.connectorType);
  const listed=Number(profile?.listed_count??0),profiled=progress?.running?Number(profile?.profiled_count??0):Number(profile?.dataset_count??0),percent=progress?.percent??0;
  return <section className="profile-page"><div className="page-heading"><div><p className="eyebrow">Connector profile</p><h1>Profile</h1><p>See what was discovered, profiled, and made available for analysis.</p>{props.connection&&<p className="page-source"><ConnectorName type={props.connection.connectorType} size="md"><b>{connectionDisplayName(props.connection)}</b> · {connectorLabel(props.connection.connectorType)}</ConnectorName></p>}</div></div>{props.connection&&<NewObjectsBanner sourceName={connectionDisplayName(props.connection)} items={alerts} decide={async(findingId,choice)=>{await decideHeldObjects(findingId,choice);await props.reloadConnections?.();setRound(value=>value+1);}}/>}{profile ? <><div className="profile-last-row"><p className="profile-last" role="status">{profileHeadline(profile as ProfileJob)}</p>{canRun&&<Button size="small" disabled={starting||!!progress?.running} aria-busy={starting} onClick={()=>void runNow()}>{starting?'Starting…':'Run profile now'}</Button>}</div><article className="profile-overview"><div className={`profile-ring${progress?.running?' is-running':progress?.failed?' is-failed':''}`} role="img" aria-label={progress?.running?`Profiling, ${percent}% done`:progress?.failed?'Profiling stopped':'Profiling complete'} style={{'--ring-progress':`${percent}%`} as React.CSSProperties}><div><strong>{percent}%</strong><span>{progress?.running?'profiling':progress?.failed?'stopped':'complete'}</span></div></div>
      {progress?.running&&<ol className="profile-steps" aria-label="Profiling steps" aria-live="polite">{progress.steps.map(step=><li key={step.label.split(':')[0]} className={`is-${step.state}`}><span aria-hidden="true">{step.state==='done'?'✓':step.state==='failed'?'!':''}</span>{step.label}<span className="sr-only">{step.state==='done'?' (done)':step.state==='now'?' (in progress)':step.state==='failed'?' (stopped)':''}</span></li>)}</ol>}{progress?.message&&<div className="profile-failure"><p role="alert" className="error">{progress.message}</p></div>}{progress?.notes.length?<ul className="profile-notes">{progress.notes.map(note=><li key={note}>{note}</li>)}</ul>:null}<div className="profile-stats"><div><span>Objects listed</span><strong>{listed.toLocaleString()}</strong></div><div><span>Objects profiled</span><strong>{profiled.toLocaleString()}</strong></div><div><span>Fields profiled</span><strong>{Number(profile.field_count??0).toLocaleString()}</strong></div><div><span>Not accessible</span><strong>{Number(profile.inaccessible_count??0).toLocaleString()}</strong></div></div><p className="profile-totals-note">Objects are tables and views, including those this login cannot read. Functions and procedures are counted in the Dictionary, on the Custom tab.</p>{props.connection&&hiddenObjectsNote(props.connection.connectorType)&&<p className="profile-totals-note">{hiddenObjectsNote(props.connection.connectorType)}</p>}</article><div className="profile-categories"><article><span className="category-dot good"/><div><b>Ready for analysis</b><p>Objects are profiled and available to answers.</p></div><strong>{profiled.toLocaleString()}</strong></article><article><span className="category-dot warn"/><div><b>Listed only</b><p>Names and types are available; values are not read.</p></div><strong>{Number(profile.list_only_count??Math.max(0,listed-profiled-Number(profile.inaccessible_count??0))).toLocaleString()}</strong></article><article><span className="category-dot bad"/><div><b>Not accessible</b><p>These objects could not be read with the current connection.</p></div><strong>{Number(profile.inaccessible_count??0).toLocaleString()}</strong></article></div><article><h2>Sensitive field classifications</h2>{classifications.length?<ul className="sensitive-groups">{groupSensitiveFields(classifications).map(group=>{const [first,...rest]=group.objects;return <li key={first!.name}>
        <b>{first!.name}</b>{first!.type==='view'?' (view)':''}{rest.length>0&&<span className="faint"> and {plural(rest.length,'view')} built on it with the same tagged columns: {rest.map(item=>item.name).join(', ')}</span>}
        <ul>{group.fields.map(item=><li key={item.qualified_name}>{(item.display_name??item.qualified_name).slice((item.display_name??item.qualified_name).lastIndexOf('.')+1)} · {describeTags(item.sensitivity_tags,item.sensitivity_evidence)}</li>)}</ul></li>;})}</ul>:<EmptyState title="No sensitive fields identified" description="Classifications appear here when profiling finds protected metadata."/>}</article><div className="actions"><Button variant="primary" onClick={() => props.navigate(`/dictionary?connection=${props.connectionId}`,{back:{label:'Profile',url:here()}})}>Open Dictionary</Button><Button onClick={() => props.navigate(`/er?connection=${props.connectionId}`,{back:{label:'Profile',url:here()}})}>Explore relationships</Button></div></> : loading?<p role="status">Loading the profile…</p>:loadError?<p role="alert" className="error">{loadError} Trying again in a few seconds.</p>:<EmptyState title="Not profiled yet" description="This connection hasn’t been profiled. Profiling reads the structure of its tables and views, read-only, and runs in the background." action={<Button variant="primary" disabled={starting} onClick={()=>void runNow()}>{starting?'Starting…':'Run profile now'}</Button>} />}</section>;
}

function ControlsPage(props: { connectionId?: string; connections: Connection[]; navigate: (path:string)=>void }) {
  const [tenantSettings,setTenantSettings]=useState({allowSelfApproval:false,timeZone:'Asia/Kolkata',admin:false});
  const [tenantSettingsSaved,setTenantSettingsSaved]=useState(false);
  const notYetSso=useNotYetAvailable();
  const [sso,setSso]=useState({issuer:'',clientId:'',clientSecretRef:'',allowedEmailDomains:'',enabled:false});const [ssoStatus,setSsoStatus]=useState('');
  useEffect(()=>{void api<typeof tenantSettings>('/api/tenant/settings').then(setTenantSettings);},[]);
  useEffect(()=>{void api<{provider:{issuer:string;clientId:string;clientSecretRef:string;allowedEmailDomains:string[];enabled:boolean}|null}>('/api/tenant/sso').then(result=>{if(result.provider)setSso({...result.provider,allowedEmailDomains:result.provider.allowedEmailDomains.join(', ')});});},[]);
  async function saveTenantSettings(){await api('/api/tenant/settings',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({allowSelfApproval:tenantSettings.allowSelfApproval,timeZone:tenantSettings.timeZone})});setTenantSettingsSaved(true);}
  async function saveSso(event:React.FormEvent){event.preventDefault();setSsoStatus('');try{await api('/api/tenant/sso',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...sso,allowedEmailDomains:sso.allowedEmailDomains.split(',').map(domain=>domain.trim()).filter(Boolean)})});setSsoStatus('SSO settings saved. The client secret remains in the server secret store.');}catch(reason){setSsoStatus(reason instanceof Error?reason.message:'SSO settings could not be saved.');}}
  const current=props.connections.find(item=>item.connectionId===props.connectionId);
  return <section className="controls-page">
    <div className="controls-heading"><div><div className="controls-title">{current&&<ConnectorIcon type={current.connectorType} decorative className="controls-logo"/>}<h1>Controls{current?` · ${connectionDisplayName(current)}`:''}</h1></div><p>What each connector's agent may profile, list and use to answer questions. Anything left out is never sampled or queried.</p><label className="controls-picker">Connector<Select aria-label="Controls connector" value={props.connectionId??''} onChange={event=>props.navigate(`/controls?connection=${encodeURIComponent(event.target.value)}`)}><option value="">Choose a connector</option>{props.connections.filter(item=>item.status==='active').map(item=><option key={item.connectionId} value={item.connectionId}>{connectionDisplayName(item)}</option>)}</Select></label></div></div>
    {props.connectionId&&<ConnectorControls key={props.connectionId} connectionId={props.connectionId} connectorType={current?.connectorType} writeCapableLogin={Boolean(current?.writeCapableLogin)} request={api}/>}
    <article><h2>Tenant settings</h2><label>Tenant time zone<Input aria-label="Tenant time zone" disabled={!tenantSettings.admin} value={tenantSettings.timeZone} onChange={event=>setTenantSettings({...tenantSettings,timeZone:event.target.value})} /></label><label className="checkbox-label"><Input type="checkbox" disabled={!tenantSettings.admin} checked={tenantSettings.allowSelfApproval} onChange={event=>setTenantSettings({...tenantSettings,allowSelfApproval:event.target.checked})} />Allow self-approval</label><p>Off by default. If enabled, approvals by the definition owner are recorded as self-approved.</p>{tenantSettings.admin?<Button variant="primary" onClick={()=>void saveTenantSettings()}>Save tenant settings</Button>:<p className="faint">Only a workspace admin can change tenant settings.</p>}{tenantSettingsSaved&&<p role="status">Tenant settings saved.</p>}</article><NightWindowCard api={api} onTimeZone={timeZone=>setTenantSettings(settings=>({...settings,timeZone}))}/>
    {notYetSso?.has('sso_setup')!==false?<article><h2>Organization single sign-on <Badge tone="muted">Not available yet</Badge></h2><p>Single sign-on setup isn't available in this release. People sign in with their email and password.</p></article>:
    <article><h2>Organization single sign-on</h2><p>Password sign-in remains available for account recovery. The client secret is resolved by the API from its secret store; enter only its reference here.</p><form onSubmit={event=>void saveSso(event)}><label>OIDC issuer<Input aria-label="OIDC issuer" type="url" required value={sso.issuer} onChange={event=>setSso({...sso,issuer:event.target.value})} /></label><label>Client ID<Input aria-label="OIDC client ID" required value={sso.clientId} onChange={event=>setSso({...sso,clientId:event.target.value})} /></label><label>Client secret reference<Input aria-label="OIDC client secret reference" required value={sso.clientSecretRef} onChange={event=>setSso({...sso,clientSecretRef:event.target.value})} /></label><label>Allowed email domains<Input aria-label="Allowed email domains" required value={sso.allowedEmailDomains} onChange={event=>setSso({...sso,allowedEmailDomains:event.target.value})} /></label><label className="checkbox-label"><Input type="checkbox" checked={sso.enabled} onChange={event=>setSso({...sso,enabled:event.target.checked})} />Enable organization sign-in</label><Button type="submit">Save sign-in settings</Button></form>{ssoStatus&&<p role="status">{ssoStatus}</p>}</article>}
  </section>;
}

type DisplayTurn = FormRequest & { kind:'display'; displayTurnId:string; sourceRunId:string; question:string; createdAt:string };
function formatCrossSourceAmount(minorUnits:string):string {
  const sign=minorUnits.startsWith('-')?'-':'';
  const digits=minorUnits.replace(/^-/,'').padStart(3,'0');
  return `${sign}${digits.slice(0,-2)}.${digits.slice(-2)}`;
}
type AnalyticRun = { runId: string; state: string; stateVersion:number; startedAt?:string; endedAt?:string|null; technicalDetailsAllowed?:boolean; terminal?:{finding?:{message:string}|null;reason?:string;options?:Array<{sourceId:string;name:string}>;objects?:string[]}; planHash?:string; plan: { question: string; combine?:Array<{cross_source_join?:{right_amount:string|null}}>; steps: Array<{ source_id: string; agent_id: string; inputs?:Record<string,unknown> }> }; modelProvenance?:Array<{purpose:'plan'|'answer';model:string;inputTokens:number;outputTokens:number;typedPlan:unknown;summaries?:string[]}>; answer: { answer: { claims?: Array<{ statement: string; evidence_ids: string[] }>; evidence?: Array<{ evidence_id: string; locator: string; redacted_summary: string }>; bySource?: Array<{ value: number; sourceId?: string; rows?:Array<Record<string,unknown>>; summary?:GroupSummary; groupLabel?:string; groupKeyLabel?:string; lineage?:Parameters<typeof LineageAnswer>[0]['lineage'] }>; trust?:{joins?:Array<{probable?:boolean}>} }; presentation: { title: string; layout: string } } | null };

/** The live plan's agents and their state, from the run state (CLAUDE.md 7, "How a question runs"). */
function livePlanSteps(state:string,sources:string[]){
  const order=['CREATED','PLANNING','PLAN_VALIDATED','RUNNING','FINALISING'];const at=Math.max(0,order.indexOf(state));
  const phase=(start:number,end:number)=>at>end?'done':at>=start?'working':'waiting';
  return [
    {name:'Your agent',detail:'Reads the question with your preferences',state:'done'},
    {name:'Orchestrator agent',detail:'Plans which sources and queries answer it',state:phase(0,2)},
    ...[...new Set(sources)].map(source=>({name:`${source} agent`,detail:'Runs its read-only query',state:phase(3,3)})),
    {name:'Critic',detail:'Checks the result against the plan',state:phase(4,4)},
  ];
}
/** The value column's header: the counted subject when the question names it ("Orders per department"), otherwise the
 * plan's measure (Count, Total amount, Average). Never the whole question. */
function measureLabelFor(turn:AnalyticRun,result:{sourceId?:string}){
  const text=turn.plan.question.trim().replace(/[?.!]+$/,'');
  const subject=text.match(/^(?:how many |(?:count|number) of )?(.+?) (?:per|by|for each)\b/i)?.[1]??text.match(/\b(?:fewest|most|least) (.+)$/i)?.[1];
  if(subject&&subject.split(' ').length<=4)return subject.charAt(0).toUpperCase()+subject.slice(1);
  const intent=(turn.plan.steps.find(step=>step.source_id===result.sourceId)?.inputs?.query_intent??{}) as {kind?:string;aggregate?:{operation?:string;column?:string}};
  if(intent.kind==='average_count_by')return 'Average';
  if(intent.aggregate?.operation==='sum'&&intent.aggregate.column)return `Total ${intent.aggregate.column.replaceAll('_',' ')}`;
  return 'Count';
}
function groupLabelFor(turn:AnalyticRun,result:{sourceId?:string;groupLabel?:string}){
  const raw=result.groupLabel??String((turn.plan.steps.find(step=>step.source_id===result.sourceId)?.inputs?.query_intent as {groupBy?:string}|undefined)?.groupBy??'Group');
  // A raw column name reads as words: department_name → Department name.
  return /^[a-z0-9_]+$/.test(raw)?(raw.charAt(0).toUpperCase()+raw.slice(1)).replaceAll('_',' '):raw;
}
/** What a form-only follow-up can reshow: the last answered single-source turn (decision 56). */
function previousForFollowUp(turn:AnalyticRun|undefined):Previous{
  const results=turn?.answer?.answer.bySource;if(!turn||!results||results.length!==1||results[0]!.lineage)return null;
  const rows=results[0]!.rows??[];const intent=(turn.plan.steps[0]?.inputs?.query_intent??{}) as {order?:string;orderBy?:string;limit?:number;kind?:string};
  const order=intent.order==='asc'||intent.order==='desc'?(intent.kind==='group_by'&&intent.orderBy!=='value'?null:intent.order):intent.kind==='grouped_join'?'desc':null;
  return {scalar:rows.length===0,rowCount:rows.length,order,complete:rows.length<(intent.limit??100)};
}

/** K33: the composer's source label says how many sources a question will be planned over. */
function sourceSummary(ticked:number,total:number):string{
  if(total>0&&ticked===total)return 'All sources';
  if(ticked===0)return 'No sources';
  return `${ticked.toLocaleString()} of ${total.toLocaleString()} sources`;
}
function AnalyticWorkspace(props: { connections: Connection[]; navigate: Navigate; runId?:string|undefined; conversationId?:string|undefined; notifications: Notification[]; recentQuestions:Array<{planId:string;question:string}>; refreshConversations:()=>Promise<void>; markRead:(id:string)=>Promise<void>; userName:string }) {
  const [question,setQuestion]=useState(()=>new URLSearchParams(location.search).get('ask')?.slice(0,2000)??'');const [selected,setSelected]=useState<string[]>([]);const [authorized,setAuthorized]=useState<string[]>([]);const [run,setRun]=useState<AnalyticRun|null>(null);const [threadRuns,setThreadRuns]=useState<AnalyticRun[]>([]);const [displayTurns,setDisplayTurns]=useState<DisplayTurn[]>([]);const [conversationId,setConversationId]=useState(props.conversationId);const [events,setEvents]=useState<Array<{sequence:number;event_type:string}>>([]);const [error,setError]=useState('');const [feedback,setFeedback]=useState('');const [catalogueMatches,setCatalogueMatches]=useState<string[]|null>(null);const [choice,setChoice]=useState<SourceChoice|null>(null);const [sending,setSending]=useState(false);const sendingRef=useRef(false);const pickerRef=useRef<HTMLDetailsElement>(null);const pendingRequest=useRef<{text:string;id:string}|null>(null);
  const active=props.connections.filter(item=>item.status==='active'&&authorized.includes(item.connectionId));
  useEffect(()=>{void api<{sources:Array<{id:string}>}>('/api/analytic/sources').then(result=>{const ids=result.sources.map(item=>item.id);setAuthorized(ids);setSelected(ids);}).catch(()=>setError('Authorized sources could not be loaded.'));},[]);
  useEffect(()=>{if(props.runId)void api<AnalyticRun>(`/api/runs/${props.runId}`).then(setRun).catch(()=>setError('Saved run could not be loaded.'));},[props.runId]);
  useEffect(()=>{if(!props.conversationId)return;setConversationId(props.conversationId);void api<{turns:Array<{kind?:'run'|'display';runId?:string}&Partial<DisplayTurn>>}>(`/api/conversations/${props.conversationId}`).then(async result=>{setDisplayTurns(result.turns.filter((turn):turn is DisplayTurn=>turn.kind==='display'));const turns=await Promise.all(result.turns.filter(turn=>turn.kind!=='display'&&turn.runId).map(turn=>api<AnalyticRun>(`/api/runs/${turn.runId}`)));setThreadRuns(turns);setRun(turns.at(-1)??null);const last=turns.at(-1);if(last?.terminal?.reason==='analytic_source_choice_required'&&last.terminal.options)setChoice({question:last.plan.question,options:last.terminal.options});}).catch(()=>setError('Conversation could not be loaded.'));},[props.conversationId]);
  useEffect(()=>{if(!run)return;const after=events.at(-1)?.sequence??0;void api<{events:Array<{sequence:number;event_type:string}>}>(`/api/runs/${run.runId}/events?after=${after}`).then(result=>{if(result.events.length)setEvents(previous=>[...previous,...result.events]);}).catch(()=>setError('Run events could not be resumed.'));},[run?.runId,run?.stateVersion]);
  useEffect(()=>{if(run&&!['COMPLETED','PARTIAL','FAILED','CANCELLED','POLICY_BLOCKED'].includes(run.state)){const timer=setTimeout(()=>{void api<AnalyticRun>(`/api/runs/${run.runId}`).then(detail=>{setRun(detail);
        // Recent conversations lists answered threads only, so refresh it when this run finishes.
        if(['COMPLETED','PARTIAL','FAILED'].includes(detail.state))void props.refreshConversations().catch(()=>undefined);if(detail.terminal?.reason==='analytic_source_choice_required'&&detail.terminal.options)setChoice({question:detail.plan.question,options:detail.terminal.options});setThreadRuns(previous=>previous.map(item=>item.runId===detail.runId?detail:item));}).catch(()=>setError('Run status could not be refreshed.'));},600);return()=>clearTimeout(timer);}},[run]);
  useEffect(()=>{if(!run&&!threadRuns.length)return;requestAnimationFrame(()=>{const scroll=document.querySelector('.chat-scroll');if(scroll)scroll.scrollTop=scroll.scrollHeight;});},[run?.runId,run?.stateVersion,threadRuns.length,displayTurns.length]);
  async function ask(override?:{question:string;sourceIds:string[]}){const submitted=(override?.question??question).trim();if(!submitted||sendingRef.current)return;sendingRef.current=true;if(pickerRef.current)pickerRef.current.open=false;setSending(true);
    // One request id per send; a retry of the same text reuses it, so the API never creates a second run or thread.
    const requestId=!override&&pendingRequest.current?.text===submitted?pendingRequest.current.id:crypto.randomUUID();pendingRequest.current={text:submitted,id:requestId};setError('');setFeedback('');setCatalogueMatches(null);setChoice(null);try{
    // A form-only follow-up reshows the last answer: no run, no query, no model call (decision 56).
    const lastAnswered=[...(threadRuns.length?threadRuns:run?[run]:[])].reverse().find(turn=>turn.answer);
    const request=!override&&conversationId&&lastAnswered?recogniseFormRequest(submitted,previousForFollowUp(lastAnswered)):null;
    if(request&&lastAnswered){const turn=await api<DisplayTurn>(`/api/conversations/${conversationId}/display-turns`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sourceRunId:lastAnswered.runId,form:request.form,...(request.size?{size:request.size}:{}),question:submitted})});
      setDisplayTurns(previous=>[...previous,turn]);setQuestion('');pendingRequest.current=null;return;}
    if(/\b(?:table|view)[_. -]?\d+\b/i.test(submitted)){const result=await api<{matches:string[]}>('/api/catalogue/search?q='+encodeURIComponent(submitted));setCatalogueMatches(result.matches);setQuestion('');return;}const result=await api<{runId:string;conversationId:string}>('/api/runs',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({question:submitted,requestId,sourceIds:override?.sourceIds??selected,...(conversationId?{conversationId}:{})})});pendingRequest.current=null;setQuestion('');setConversationId(result.conversationId);const detail=await api<AnalyticRun>(`/api/runs/${result.runId}`);setRun(detail);setThreadRuns(previous=>previous.some(item=>item.runId===detail.runId)?previous:[...previous,detail]);setEvents([]);props.navigate(`/conversations/${result.conversationId}`);await props.refreshConversations();}catch(reason){if(reason instanceof ApiError&&reason.code==='analytic_source_choice_required'&&Array.isArray(reason.body?.options)){setChoice({question:submitted,options:reason.body.options as SourceChoice['options']});if(typeof reason.body.conversationId==='string')setConversationId(reason.body.conversationId);setQuestion('');return;}if(reason instanceof ApiError&&reason.code==='analytic_request_in_progress')return;setError(reason instanceof Error?reason.message:'Question could not be started.');}finally{sendingRef.current=false;setSending(false);}}
  async function retryJoin(runId:string){
    if(sendingRef.current)return;
    sendingRef.current=true;setSending(true);setError('');
    try {
      const child=await api<{runId:string}>(`/api/runs/${runId}/retry`,{method:'POST'});
      const detail=await api<AnalyticRun>(`/api/runs/${child.runId}`);
      setRun(detail);setThreadRuns(previous=>[...(previous.length?previous:run?[run]:[]),detail]);setEvents([]);
    }catch{setError('The cross-source retry could not be started.');}
    finally{sendingRef.current=false;setSending(false);}
  }
  const [offerSave,setOfferSave]=useState(false);
  async function saveQuestion(){if(!run)return;try{await api(`/api/runs/${run.runId}/save`,{method:'POST'});setOfferSave(false);setFeedback('Saved. Find it under My agent, saved questions.');}catch(reason){setError(reason instanceof Error?reason.message:'The question could not be saved.');}}
  async function rate(verdict:'useful'|'not_useful'){if(!run)return;try{await api(`/api/runs/${run.runId}/feedback`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({verdict})});setFeedback(verdict==='useful'?'Thanks. Save this question to reuse it as a starting plan?':'Feedback saved to your personal agent.');setOfferSave(verdict==='useful');}catch(reason){setError(reason instanceof Error?reason.message:'Feedback could not be saved.');}}
  async function exportPack(format:'pdf'|'xlsx'|'pptx',runId=run?.runId){if(!runId)return;try{const response=await fetch(`/api/runs/${runId}/evidence-pack`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({format})});if(!response.ok)throw new Error('Evidence pack could not be exported.');const blob=await response.blob();const link=document.createElement('a');link.href=URL.createObjectURL(blob);link.download=`evidence-${runId}.${format}`;link.click();URL.revokeObjectURL(link.href);}catch(reason){setError(reason instanceof Error?reason.message:'Evidence pack could not be exported.');}}
  const allRuns=threadRuns.length?threadRuns:run?[run]:[];
  const threadItems:Array<{kind:'run';run:AnalyticRun;at:string}|(DisplayTurn&{at:string})>=[...allRuns.filter(turn=>turn.terminal?.reason!=='analytic_source_choice_required').map(turn=>({kind:'run' as const,run:turn,at:turn.startedAt??''})),...displayTurns.map(turn=>({...turn,at:turn.createdAt}))]
    .map((item,position)=>({item,position})).sort((a,b)=>(a.item.at&&b.item.at?a.item.at.localeCompare(b.item.at):0)||a.position-b.position).map(entry=>entry.item);
  // A source's connector type, by connection id or by its shown name (the plan names sources by name).
  const sourceType=(key:string)=>props.connections.find(item=>item.connectionId===key||connectionDisplayName(item)===key)?.connectorType;
  const friendlySource=(sourceId:string)=>connectionDisplayName(props.connections.find(item=>item.connectionId===sourceId)??{connectionId:sourceId,connectorType:'',displayName:'',status:'',agentId:null,lastJobState:null});
  const markAllRead=()=>Promise.all(props.notifications.filter(item=>!item.readAt).map(item=>props.markRead(item.notificationId))).then(()=>undefined).catch(()=>setError('Notifications could not be updated.'));
  // Repeated items are grouped (bug 4); opening a card marks every notification in it read.
  const updateGroups=groupNotifications(props.notifications);const newUpdates=updateGroups.filter(group=>group.unread).length;const [showEarlier,setShowEarlier]=useState(false);
  async function openGroup(group:NotificationGroup){try{for(const id of group.ids)if(group.unread)await props.markRead(id);}catch{setError('Notifications could not be updated.');}props.navigate(group.href);}
  return <section className="analytic-workspace"><div className="chat-shell"><div className="chat-scroll">
    <div className="hello"><Logo /><h1>Good afternoon{props.userName?`, ${props.userName}`:''}</h1><p>{newUpdates?`${plural(newUpdates,'new update')} since your last visit.`:'What would you like to understand today?'}</p></div>
    {!run&&updateGroups.length>0&&<div className="home-updates"><div className="home-updates-head"><Logo /><strong>While you were away</strong>{newUpdates>0&&<Button variant="ghost" size="small" onClick={()=>void markAllRead()}>Mark all as read</Button>}</div>
      {(showEarlier?updateGroups:updateGroups.slice(0,3)).map(group=><UpdateCard key={group.key} group={group} open={()=>void openGroup(group)}/>)}
      {updateGroups.length>3&&!showEarlier&&<Button variant="ghost" size="small" className="home-updates-more" onClick={()=>setShowEarlier(true)}>Show {updateGroups.length-3} earlier</Button>}</div>}
    {!run&&props.recentQuestions.length>0&&<div className="prompts">{props.recentQuestions.slice(0,3).map(item=><Button key={item.planId} variant="secondary" onClick={()=>setQuestion(item.question)}>{item.question}</Button>)}</div>}
    <div className="chat-thread">{catalogueMatches&&<div className="assistant-row"><Logo className="assistant-logo" /><article className="evidence-card"><h2>Catalog results</h2>{catalogueMatches.length?catalogueMatches.map(name=><p key={name}>{displayAssetName(name)}</p>):<p>No matching catalog entries.</p>}</article></div>}{threadItems.map((item,index)=>{
      if(item.kind==='display'){
        const source=allRuns.find(candidate=>candidate.runId===item.sourceRunId);
        return <React.Fragment key={item.displayTurnId}><div className="question-bubble">{item.question}</div><div className="assistant-row"><Logo className="assistant-logo" /><div className="stack"><article className="evidence-card display-turn">
          <h2>Same answer, {describeRequest(item)}</h2><p className="display-turn-note">Reshown from “{source?.plan.question??'the earlier question'}” with no new query.</p>
          {source?.answer?.answer.bySource?.map((result,sourceIndex)=><div key={sourceIndex}>{item.form==='number'||!result.rows?.length?<p>Source result: {result.value}</p>:<GroupedAnswer rows={result.rows} request={item} sourceName={result.sourceId?friendlySource(result.sourceId):'the source'} groupLabel={groupLabelFor(source,result)} measureLabel={measureLabelFor(source,result)}/>}</div>)}
        </article></div></div></React.Fragment>;
      }
      const turn=item.run;const last=index===threadItems.length-1;
      const progress=runProgressLabel(turn.state,turn.plan.steps.map(step=>friendlySource(step.source_id)));
      const refused=!turn.answer&&['FAILED','POLICY_BLOCKED','CANCELLED','EXPIRED'].includes(turn.state);
      const refusal=refused?refusalCopy(turn.terminal?.reason,turn.terminal?.objects,turn.terminal?.finding):null;
      const attempts=turn.modelProvenance?.flatMap(call=>call.summaries??[])??[];
      const blocked=attempts.find(summary=>summary.startsWith('Blocked because'));
      const sources=turn.plan.steps.map(step=>friendlySource(step.source_id));
      const planDetails=<><Badge tone={turn.state==='COMPLETED'?'good':'primary'}>{turn.terminal?.reason==='analytic_sensitive_column'?'Privacy refusal':runStatusLabel(turn.state,sources)}</Badge>
        <h2>How this was answered</h2>{turn.plan.steps.length>0&&<p>{plural(turn.plan.steps.length,'read-only step')} across your selected sources.</p>}<ol>{turn.plan.steps.map((step,stepIndex)=><li key={`${step.source_id}-${stepIndex}`}>{friendlySource(step.source_id)} · Query data</li>)}</ol>
        {attempts.length>0&&<ol aria-label="Planning attempts">{attempts.map((summary,i)=><li key={i}>Attempt {i+1}: {summary}</li>)}</ol>}
        <details><summary>Model calls</summary>{(turn.modelProvenance??[]).map((call,callIndex)=><div key={`${call.purpose}-${callIndex}`}><p>{call.purpose==='plan'?'Plan':'Answer'} model: <strong>{call.model}</strong> · {call.inputTokens} input tokens · {call.outputTokens} output tokens</p>{call.purpose==='plan'&&turn.technicalDetailsAllowed&&<details><summary>Technical details</summary><pre>{JSON.stringify(call.typedPlan,null,2)}</pre></details>}</div>)}{!turn.modelProvenance?.length&&<p>Model call details are unavailable for this run.</p>}</details></>;
      return <React.Fragment key={turn.runId}><div className="question-bubble">{turn.plan.question}</div><div className="assistant-row"><Logo className="assistant-logo" /><div className="stack">
        {progress?<><div className="chat-progress" role="status"><span aria-hidden="true"/>{progress}</div>
          <article className="live-plan" aria-label="How your question is being answered"><h2>How your question is being answered</h2><ol>{livePlanSteps(turn.state,sources).map(step=><li key={step.name} className={`live-step is-${step.state}`}><span className="live-step-mark" aria-hidden="true">{step.state==='done'?'✓':step.state==='working'?'•':''}</span><b>{step.name}</b><span>{step.detail}</span><span className="live-step-state">{step.state==='done'?'Done':step.state==='working'?'Running':'Waiting'}</span></li>)}</ol></article></>:<>
        {refusal&&<article className={`evidence-card refusal-card${turn.terminal?.reason==='analytic_sensitive_column'?' privacy-refusal':''}`}><h2>{refusal.title}</h2>
          <p className={turn.terminal?.reason==='object_out_of_scope'?'scope-refusal':undefined}>{turn.terminal?.reason==='analytic_sensitive_column'&&blocked?blocked:refusal.explanation}</p>
          {turn.terminal?.reason==='analytic_sensitive_column'&&<p>Try asking for a total or a distribution of counts without listing individual identifiers.</p>}
          {refusal.alternative&&<Button size="small" onClick={()=>{const alternative=refusal.alternative!;if(alternative.kind==='controls')props.navigate(`/controls?connection=${encodeURIComponent(turn.plan.steps[0]?.source_id??'')}`);else if(alternative.kind==='retry')void ask({question:turn.plan.question,sourceIds:selected});else setQuestion(alternative.question??'');}}>{refusal.alternative.label}</Button>}
        </article>}
        {turn.answer&&<article className="evidence-card">
          <h2>{answerTitle(turn.plan.question)}</h2>
          {turn.answer.answer.claims?.filter((claim,claimIndex,claims)=>claims.findIndex(other=>other.statement===claim.statement)===claimIndex).map((claim,claimIndex)=><p className="answer-claim" key={claimIndex}>{claim.statement}</p>)}
          {turn.plan.combine?.some(item=>item.cross_source_join)?<table aria-label="Cross-source results">
            <thead><tr><th>Group</th><th>Count</th>{turn.plan.combine.some(item=>item.cross_source_join?.right_amount)&&turn.state==='COMPLETED'&&<th>Amount</th>}</tr></thead>
            <tbody>{turn.answer.answer.bySource?.flatMap(source=>source.rows??[]).map((row,index)=><tr key={index}>
              <td>{String(row.group_value||'Total')}</td><td>{String(row.value??'')}</td>
              {turn.plan.combine?.some(item=>item.cross_source_join?.right_amount)&&turn.state==='COMPLETED'&&
                <td>{typeof row.amount_minor==='string'?formatCrossSourceAmount(row.amount_minor):'Suppressed'}</td>}
            </tr>)}</tbody>
          </table>:turn.answer.answer.bySource?.map((result,sourceIndex)=><div key={sourceIndex}>{result.lineage?<LineageAnswer lineage={result.lineage} onOpen={()=>props.navigate('/lineage')}/>:!result.rows?.length?<p className="source-result">Source result: {result.value}</p>
            :<GroupedAnswer rows={result.rows} request={null} sourceName={result.sourceId?friendlySource(result.sourceId):'the source'} groupLabel={groupLabelFor(turn,result)} measureLabel={measureLabelFor(turn,result)}
              summary={result.summary&&<p className="group-summary">Highest: <strong>{result.summary.highest.label}</strong> ({formatNumber(result.summary.highest.value)}) · Lowest: <strong>{result.summary.lowest.label}</strong> ({formatNumber(result.summary.lowest.value)}) · Spread: {formatNumber(result.summary.spread)}{result.summary.ties.map(tie=><span key={tie.value}> · {listNames(tie.labels)} tie at {formatNumber(tie.value)}</span>)}</p>}/>}</div>)}
          <div className="answer-foot"><TrustBadges probableJoins={(turn.answer.answer.trust?.joins??[]).filter(join=>join.probable).length}/></div>
          <details className="evidence-drawer"><summary>SQL, sources and lineage ({(turn.answer.answer.evidence?.length??0)===1?'1 query':`${turn.answer.answer.evidence?.length??0} queries`})</summary>
            <AnswerSources run={turn} name={friendlySource} type={sourceType}/>
            <div className="evidence-list"><b>Evidence</b>{turn.answer.answer.evidence?.map(evidence=><div key={evidence.evidence_id}><span>{evidence.locator||'Source metadata'}</span><small>{evidence.redacted_summary}</small></div>)}</div>
            {turn.state==='COMPLETED'&&<div className="export-actions" aria-label="Export evidence pack"><Button size="small" onClick={()=>void exportPack('pdf',turn.runId)}>Export PDF</Button><Button size="small" onClick={()=>void exportPack('xlsx',turn.runId)}>Export workbook</Button><Button size="small" onClick={()=>void exportPack('pptx',turn.runId)}>Export slides</Button></div>}
          </details>
          {last&&turn.state==='PARTIAL'&&turn.plan.combine?.some(item=>item.cross_source_join)&&
            <Button disabled={sending} onClick={()=>void retryJoin(turn.runId)}>Retry with fresh source reads</Button>}
          {last&&<div className="feedback-actions"><span>Was this answer helpful?</span><Button variant="ghost" aria-label="Useful" onClick={()=>void rate('useful')}>👍</Button><Button variant="ghost" aria-label="Not useful" onClick={()=>void rate('not_useful')}>👎</Button></div>}
          {offerSave&&last&&<Button onClick={()=>void saveQuestion()}>Save this question</Button>}{feedback&&last&&<p role="status">{feedback}</p>}
        </article>}
        <details className="plan-line"><summary>{planSummary({state:turn.state,sources,steps:turn.plan.steps.length,startedAt:turn.startedAt??null,endedAt:turn.endedAt??null,reasonText:refusal?refusal.title.charAt(0).toLowerCase()+refusal.title.slice(1):undefined})}</summary><div className="plan-card">{planDetails}</div></details>
        </>}</div></div></React.Fragment>;
    })}{choice&&<><div className="question-bubble">{choice.question}</div><div className="assistant-row"><Logo className="assistant-logo" /><article className="evidence-card source-choice"><h2>Which source should I use?</h2><p>{listNames(choice.options.map(option=>option.name))} can each answer this question. Choose the source to use:</p><div className="source-choice-actions">{choice.options.map(option=><Button key={option.sourceId} onClick={()=>void ask({question:choice.question,sourceIds:[option.sourceId]})}>Use {option.name}</Button>)}</div></article></div></>}</div></div>
    {active.length===0&&!props.runId&&<EmptyState title="Connect a source to get started" description="Ask questions across your connected data, with a read-only plan and evidence for each answer." action={<Button variant="primary" onClick={()=>props.navigate('/connectors')}>Add a connector</Button>} />}
    {error&&<p role="alert" className="error">{error}</p>}
    <form className="composer" onSubmit={event=>{event.preventDefault();void ask();}}><Textarea aria-label="Ask a question" required value={question} onChange={event=>setQuestion(event.target.value)} placeholder="Ask anything about your data…" rows={2} /><div className="composer-footer"><details className="source-picker" ref={pickerRef}><summary>{sourceSummary(active.filter(item=>selected.includes(item.connectionId)).length,active.length)}</summary>{active.map(item=><div className="source-option" key={item.connectionId}><ConnectorIcon type={item.connectorType} size="sm" decorative/><label><Input type="checkbox" data-source-id={item.connectionId} aria-describedby={`source-type-${item.connectionId}`} checked={selected.includes(item.connectionId)} onChange={event=>setSelected(old=>event.target.checked?[...old,item.connectionId]:old.filter(id=>id!==item.connectionId))} />{friendlySource(item.connectionId)}</label></div>)}{active.map(item=><span key={item.connectionId} className="visually-hidden" id={`source-type-${item.connectionId}`}>{connectorLabel(item.connectorType)}</span>)}</details><Button type="button" variant="ghost" aria-label="Attach a file" disabled title="File uploads are not available in this workspace">⌁</Button><Button variant="primary" type="button" aria-label="Send question" disabled={sending||!question.trim()||(!selected.length&&!/\b(?:table|view)[_. -]?\d+\b/i.test(question))} onClick={()=>void ask()}>➜</Button></div></form><p className="hint">Analytic mode · read-only. Every answer shows its evidence, sources and lineage.</p></div></section>;
}


type GovernedReport = {reportId:string;name:string;governedId:string;version:number;latestSnapshotId:string|null;latestRunId:string|null;latestSnapshotAt:string|null};
/** BI reports (prototype V.reports, CLAUDE.md 10.2): each report with its tool, what it is built on, its lineage status
 *  from the whole upstream path (a gap is never shown as complete), and Open ↗ into the tool itself when it has a link. */
function BiReportsPage(){
  const [reports,setReports]=useState<GraphReport[]|null>(null);const [error,setError]=useState('');
  useEffect(()=>{void api<{reports:GraphReport[]}>('/api/reports').then(result=>setReports(result.reports)).catch(()=>setError('Reports could not be loaded.'));},[]);
  const tool=(report:GraphReport)=>report.tool?connectorTypeLabel(report.tool):'BI report';
  const status=(report:GraphReport)=>report.lineage.status==='gap'?<Badge tone="bad">{report.lineage.gaps===1?'Gap in lineage':`${report.lineage.gaps} gaps in lineage`}</Badge>
    :report.lineage.status==='probable'?<Badge tone="warn">{report.lineage.probable===1?'1 probable link':`${report.lineage.probable} probable links`}</Badge>
    :report.lineage.status==='complete'?<Badge tone="good">Lineage complete</Badge>:<Badge tone="muted">No lineage yet</Badge>;
  return <section className="bi-reports-page"><div className="page-heading"><div><h1>BI reports</h1><p>Read by your BI connector agents. Links open each report in its own tool.</p></div></div>
    {error&&<p role="alert" className="error">{error}</p>}
    {reports===null?<p role="status">Loading reports…</p>:reports.length===0?<EmptyState title="No reports connected" description="Connect a BI tool or upload a workbook to trace its reports back to their source data." />
      :<><Table caption="BI reports" headers={['Report','Tool','Built on','Lineage','']} rows={reports.map(report=>[
        <b key="n">{displayAssetName(report.name)}</b>,report.tool?<ConnectorName key="t" type={report.tool}>{tool(report)}</ConnectorName>:tool(report),
        report.built_on.length?<span key="b" className="mono">{report.built_on.map(displayAssetName).join(', ')}</span>:<span key="b" className="faint">Not recorded</span>,
        <span key="l">{status(report)}</span>,
        report.safe_path&&/^https?:\/\//i.test(report.safe_path)?<a key="o" className="ui-button ui-button--secondary ui-button--small" href={report.safe_path} target="_blank" rel="noreferrer" aria-label={`Open ${displayAssetName(report.name)} in ${tool(report)}`}>Open ↗</a>:<span key="o" className="faint">From an uploaded file</span>])}/>
      <p className="faint">Showing {reports.length.toLocaleString('en-US')} {reports.length===1?'report':'reports'}.</p></>}
  </section>;
}

function ReportsPage(){
  const [reports,setReports]=useState<GovernedReport[]>([]);const [governed,setGoverned]=useState<Array<{governedId:string;name:string;version:number;approvedBy:string|null}>>([]);const [schedules,setSchedules]=useState<Array<{scheduleId:string;reportId:string;localTime:string;cadence:'daily'|'weekly';weekday:number|null;timeZone:string;nextRunAt:string;enabled:boolean}>>([]);const [scheduleTimes,setScheduleTimes]=useState<Record<string,string>>({});const [cadences,setCadences]=useState<Record<string,'daily'|'weekly'>>({});const [weekdays,setWeekdays]=useState<Record<string,number>>({});const [name,setName]=useState('');const [governedVersion,setGovernedVersion]=useState('');const [localTime]=useState('06:00');const [message,setMessage]=useState('');const [error,setError]=useState('');
  const [questions,setQuestions]=useState<Array<{planId:string;question:string}>>([]);
  const [planId,setPlanId]=useState('');
  useEffect(()=>{void api<{questions:typeof questions}>('/api/me/saved-questions').then(result=>setQuestions(result.questions)).catch(()=>setError('Saved questions could not be loaded.'));},[]);
  async function submitForApproval(){
    setError('');
    try {
      await api('/api/governed-agents',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:name.trim(),planId})});
      setPlanId('');
      setMessage('Sent for approval. A reviewer can approve it in the Approval matrix.');
    } catch(reason) {setError(reason instanceof Error?reason.message:'Could not send for approval.');}
  }
  async function reload(){const [reportData,agentData,scheduleData]=await Promise.all([api<{reports:GovernedReport[]}>('/api/me/reports'),api<{governed:typeof governed}>('/api/agents'),api<{schedules:typeof schedules}>('/api/me/schedules')]);setReports(reportData.reports);setGoverned(agentData.governed.filter(item=>item.approvedBy));setSchedules(scheduleData.schedules);}
  useEffect(()=>{void reload().catch(()=>setError('Reports could not be loaded.'));},[]);
  async function create(){const [governedId,version]=governedVersion.split(':');if(!governedId||!version)return;try{await api('/api/me/reports',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name,governedId,version:Number(version)})});setName('');setMessage('Governed report saved.');await reload();}catch(reason){setError(reason instanceof Error?reason.message:'Report could not be saved.');}}
  async function download(reportId:string,format:'pdf'|'xlsx'|'pptx'){try{const response=await fetch(`/api/me/reports/${reportId}/exports/${format}`);if(!response.ok)throw new Error((await response.json()).error??'Report export is not available yet.');const blob=await response.blob();const link=document.createElement('a');link.href=URL.createObjectURL(blob);link.download=`report.${format}`;link.click();URL.revokeObjectURL(link.href);}catch(reason){setError(reason instanceof Error?reason.message:'Report could not be exported.');}}
  return <section className="reports-page"><h1>Reports</h1><p>Governed reports use an approved definition version. Each run keeps its evidence snapshot.</p><article><h2>Create a governed report</h2><label>Report name<Input value={name} onChange={event=>setName(event.target.value)} /></label><label>Saved question<Select value={planId} onChange={event=>setPlanId(event.target.value)}><option value="">Choose a saved question</option>{questions.map(item=><option key={item.planId} value={item.planId}>{item.question}</option>)}</Select></label><Button disabled={!name.trim()||!planId} onClick={()=>void submitForApproval()}>Send for approval</Button><label>Approved definition<Select value={governedVersion} onChange={event=>setGovernedVersion(event.target.value)}><option value="">Choose an approved version</option>{governed.map(item=><option key={`${item.governedId}:${item.version}`} value={`${item.governedId}:${item.version}`}>{uiCopy(item.name)} · version {item.version}</option>)}</Select></label><Button disabled={!name.trim()||!governedVersion} onClick={()=>void create()}>Save report</Button></article><article><h2>Governed reports</h2>{reports.map(report=>{const schedule=schedules.find(item=>item.reportId===report.reportId);const cadence=cadences[report.reportId]??schedule?.cadence??'daily';return <div className="report-card" key={report.reportId}><h3>{uiCopy(report.name)}</h3><p>Approved version {report.version} · {report.latestSnapshotId?`Last run ${report.latestSnapshotAt ? new Date(report.latestSnapshotAt).toLocaleString() : 'No completed run yet'}`:'No completed run yet'}</p><div className="report-actions"><Button onClick={async()=>{try{await api(`/api/me/reports/${report.reportId}/run`,{method:'POST'});setMessage('Report run started.');}catch(reason){setError(reason instanceof Error?reason.message:'Report run could not start.');}}}>Run report</Button>{report.latestSnapshotId&&<><Button onClick={()=>void download(report.reportId,'pdf')}>Download PDF</Button><Button onClick={()=>void download(report.reportId,'xlsx')}>Download workbook</Button><Button onClick={()=>void download(report.reportId,'pptx')}>Download slides</Button></>}</div><label>Schedule cadence<Select aria-label={`Schedule cadence for ${uiCopy(report.name)}`} value={cadence} onChange={event=>setCadences({...cadences,[report.reportId]:event.target.value as 'daily'|'weekly'})}><option value="daily">Daily</option><option value="weekly">Weekly</option></Select></label>{cadence==='weekly'&&<label>Weekday<Select aria-label={`Schedule weekday for ${uiCopy(report.name)}`} value={weekdays[report.reportId]??schedule?.weekday??1} onChange={event=>setWeekdays({...weekdays,[report.reportId]:Number(event.target.value)})}><option value={1}>Monday</option><option value={2}>Tuesday</option><option value={3}>Wednesday</option><option value={4}>Thursday</option><option value={5}>Friday</option><option value={6}>Saturday</option><option value={7}>Sunday</option></Select></label>}<label>Local time<Input aria-label={`${cadence==='weekly'?'Weekly':'Daily'} schedule for ${uiCopy(report.name)}`} type="time" value={scheduleTimes[report.reportId]??schedule?.localTime??localTime} onChange={event=>setScheduleTimes({...scheduleTimes,[report.reportId]:event.target.value})} /></label><p>Times shown in the tenant time zone{schedule?.timeZone?` (${schedule.timeZone})`:''}; schedule instants are stored in UTC.</p><div className="report-actions"><Button onClick={async()=>{try{await api('/api/me/schedules',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({reportId:report.reportId,localTime:scheduleTimes[report.reportId]??schedule?.localTime??localTime,cadence,...(cadence==='weekly'?{weekday:weekdays[report.reportId]??schedule?.weekday??1}:{})})});setMessage(cadence==='weekly'?'Weekly schedule saved.':'Daily schedule saved.');await reload();}catch(reason){setError(reason instanceof Error?reason.message:'Schedule could not be saved.');}}}>{schedule?.enabled?`Update ${cadence} schedule`:`Schedule ${cadence}`}</Button>{schedule?.enabled&&<Button onClick={async()=>{try{await api(`/api/me/schedules/${schedule.scheduleId}`,{method:'DELETE'});setMessage('Schedule disabled.');await reload();}catch(reason){setError(reason instanceof Error?reason.message:'Schedule could not be disabled.');}}}>Disable schedule</Button>}</div></div>;})}{reports.length===0&&<p>No governed reports yet.</p>}</article>{error&&<p role="alert" className="error">{error}</p>}{message&&<p role="status">{uiCopy(message)}</p>}</section>;
}


function MyAgentPage(){
  // Matched to the prototype (CLAUDE.md 10.2): answer style, default sources, your words, corrections and saved questions.
  // Everything here is remembered, never trained, and only this person can read, edit or delete it (rule 12).
  type Memory={vocabulary:Record<string,string>;defaultSources:string[];answerStyle:string|null;savedPlanIds?:string[];corrections?:Array<{term:string;meaning:string}>};
  const [memory,setMemory]=useState<Memory>({vocabulary:{},defaultSources:[],answerStyle:'concise',corrections:[]});
  // Every change applies to the latest saved memory and saves go out one at a time, in click order. Building each save
  // from the clicked render's copy let quick changes overwrite each other (two quick deletes, one came back).
  const saved=useRef(memory);const saving=useRef<Promise<void>>(Promise.resolve());
  const keep=(next:Memory)=>{saved.current=next;setMemory(next);};
  const [questions,setQuestions]=useState<Array<{planId:string;question:string;createdAt:string}>>([]);
  const [sources,setSources]=useState<Array<{connectionId:string;displayName:string;connectorType:string;status:string}>>([]);
  const [term,setTerm]=useState('');const [meaning,setMeaning]=useState('');const [adding,setAdding]=useState('');const [message,setMessage]=useState('');
  async function refresh(){const [saved,personal,connections]=await Promise.all([api<{memory:Memory}>('/api/me/agent'),api<{questions:typeof questions}>('/api/me/saved-questions'),api<{connections:typeof sources}>('/api/connections').catch(()=>({connections:[]}))]);keep({...saved.memory,corrections:saved.memory.corrections??[]});setQuestions(personal.questions);setSources(connections.connections.filter(item=>item.status==='active'));}
  useEffect(()=>{void refresh().catch(()=>setMessage('Your agent settings could not be loaded.'));},[]);
  function store(change:(current:Memory)=>Memory,done:string){saving.current=saving.current.then(async()=>{const next=change(saved.current);try{await api('/api/me/agent',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(next)});keep(next);setMessage(done);}catch{setMessage('Your agent could not be updated.');}});return saving.current;}
  async function remove(planId:string){try{await api(`/api/me/saved-questions/${planId}`,{method:'DELETE'});await refresh();setMessage('Saved question removed.');}catch{setMessage('Saved question could not be removed.');}}
  const name=(id:string)=>sources.find(item=>item.connectionId===id)?.displayName||'A source you no longer have';
  const words=Object.entries(memory.vocabulary);const corrections=memory.corrections??[];
  const deleteButton=(label:string,onClick:()=>void)=><Button variant="ghost" size="small" aria-label={`Delete ${label}`} onClick={onClick}>Delete</Button>;
  return <section className="my-agent-page"><div className="page-heading"><div><h1>My agent</h1><p>Your agent learns from your preferences by remembering them. Nothing is used to train a model, and you can edit or delete anything it holds.</p></div></div>
    <div className="my-agent-grid"><article><h2>How you like answers</h2><label>Answer style<Select value={memory.answerStyle??'concise'} onChange={event=>void store(current=>({...current,answerStyle:event.target.value}),'Answer style saved.')}><option value="concise">Concise</option><option value="detailed">Detailed</option><option value="sql_first">Source first</option><option value="lineage_first">Evidence first</option></Select></label></article>
    <article><h2>Your default sources</h2>{memory.defaultSources.length?<ul className="memory-list">{memory.defaultSources.map(id=><li key={id}><span>{sources.find(item=>item.connectionId===id)?<ConnectorName type={sources.find(item=>item.connectionId===id)!.connectorType}>{name(id)}</ConnectorName>:name(id)}</span>{deleteButton(name(id),()=>void store(current=>({...current,defaultSources:current.defaultSources.filter(item=>item!==id)}),'Default source removed.'))}</li>)}</ul>:<p className="faint">None yet. Questions use the sources you pick each time.</p>}
      {sources.some(item=>!memory.defaultSources.includes(item.connectionId))&&<div className="memory-add"><Select aria-label="Add a default source" value={adding} onChange={event=>setAdding(event.target.value)}><option value="">Add a source…</option>{sources.filter(item=>!memory.defaultSources.includes(item.connectionId)).map(item=><option key={item.connectionId} value={item.connectionId}>{item.displayName||item.connectorType}</option>)}</Select><Button size="small" aria-label="Add default source" disabled={!adding} onClick={()=>{void store(current=>({...current,defaultSources:[...current.defaultSources.filter(item=>item!==adding),adding]}),'Default source added.');setAdding('');}}>Add</Button></div>}</article></div>
    <article><h2>Your words</h2><p className="faint">Applied to every question before it is planned.</p>{words.length?<ul className="memory-list">{words.map(([word,means])=><li key={word}><span><b>{word}</b> <span className="muted">means {means}</span></span>{deleteButton(word,()=>void store(current=>{const vocabulary={...current.vocabulary};delete vocabulary[word];return {...current,vocabulary};},'Word removed.'))}</li>)}</ul>:<p className="faint">No words yet.</p>}
      <form className="memory-add" onSubmit={event=>{event.preventDefault();if(!term.trim()||!meaning.trim())return;void store(current=>({...current,vocabulary:{...current.vocabulary,[term.trim()]:meaning.trim()}}),'Word added.');setTerm('');setMeaning('');}}><Input aria-label="Term" placeholder="Term" value={term} onChange={event=>setTerm(event.target.value)} /><Input aria-label="Meaning" placeholder="What it means to you" value={meaning} onChange={event=>setMeaning(event.target.value)} /><Button variant="primary" size="small" type="submit" aria-label="Add word" disabled={!term.trim()||!meaning.trim()}>Add</Button></form></article>
    <article><h2>Corrections</h2><p className="faint">Saved when you gave an answer a thumbs down and wrote what it should have been. Used like your words.</p>{corrections.length?<ul className="memory-list">{corrections.map((item,index)=><li key={`${item.term}-${index}`}><span><b>{item.term}</b> <span className="muted">should be {item.meaning}</span></span>{deleteButton(item.term,()=>void store(current=>({...current,corrections:(current.corrections??[]).filter(item=>item!==corrections[index])}),'Correction removed.'))}</li>)}</ul>:<p className="faint">No corrections yet.</p>}</article>
    <article><h2>Saved questions</h2><p className="faint">Saved only after you gave the answer a thumbs up. Reused as a starting plan.</p>{questions.length?questions.map(item=><div className="saved-question" key={item.planId}><p>{item.question}</p><div className="actions"><Button onClick={async()=>{try{const result=await api<{runId:string;conversationId:string}>(`/api/me/saved-questions/${item.planId}/start`,{method:'POST'});location.assign(`/conversations/${result.conversationId}`);}catch{setMessage('Saved question could not be started.');}}}>Start from this question</Button><Button variant="ghost" onClick={()=>void remove(item.planId)}>Remove</Button></div></div>):<EmptyState title="No saved questions yet" description="Give a helpful answer a thumbs up to keep its question here for next time."/>}</article>
    <p className="faint">Your agent remembers definitions and plans, never result rows. It changes how answers are shaped, never what can be accessed.</p>
    <div className="actions"><Button onClick={async()=>{try{await api('/api/me/agent',{method:'DELETE'});keep({vocabulary:{},defaultSources:[],answerStyle:null,corrections:[]});setQuestions([]);setMessage('Personal memory cleared.');}catch{setMessage('Personal memory could not be cleared.');}}}>Clear everything my agent remembers</Button></div>
    {message&&<p role="status">{message}</p>}</section>;
}

function ApprovalMatrix() {
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [governed,setGoverned]=useState<Array<{governedId:string;name:string;ownerId:string;version:number;approvedBy:string|null}>>([]);const [evaluation,setEvaluation]=useState<{count:number;questionIds:string[]}>({count:0,questionIds:[]});const [message,setMessage]=useState('');
  const [flowspecs,setFlowspecs]=useState<Array<{flowspecId:string;latestVersion:number;subjectHash:string|null;approvalStatus:string|null}>>([]);
  const [assertions,setAssertions]=useState<Array<{assertion_id:string;from_name:string;to_name:string;evidence_method:string;review_status:string;verification:string;confidence_score:number|null;evidence_count:number}>>([]);
  async function refresh(){const [agentData,assertionData,flowData]=await Promise.all([api<{governed:typeof governed}>('/api/agents'),api<{assertions:typeof assertions}>('/api/lineage/assertions'),api<{flowspecs:typeof flowspecs}>('/api/flowspecs')]);setGoverned(agentData.governed);setAssertions(assertionData.assertions);setFlowspecs(flowData.flowspecs);void api<typeof evaluation>('/api/evaluation').then(setEvaluation).catch(()=>setEvaluation({count:0,questionIds:[]}));void api<{notifications:Notification[]}>('/api/notifications').then(result=>setNotifications(result.notifications)).catch(()=>setNotifications([]));}
  const [findings,setFindings]=useState<Findings|null>(null);
  const loadFindings=async()=>setFindings(await api<Findings>('/api/findings'));
  useEffect(() => { void refresh(); void loadFindings().catch(()=>setFindings(null)); }, []);
  async function decideFinding(findingId:string,decision:'approved'|'rejected'){await api(`/api/findings/${findingId}/decision`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({decision})});await loadFindings();}
  // K10: each source's refresh runs as a background job in the worker; this waits for them, then shows the findings.
  async function refreshNow(){
    const listed=await api<{connections:Array<{connectionId:string;connectorType:string;status:string;displayName:string}>}>('/api/connections');
    const sources=listed.connections.filter(item=>item.status==='active'&&['postgres','sql_server','snowflake','databricks','excel'].includes(item.connectorType));
    const started:Array<{connectionId:string;name:string;jobId:string}>=[];let failure:string|null=null;
    for(const source of sources){try{const job=await api<{jobId:string}>(`/api/connections/${source.connectionId}/discover`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jobType:'nightly'})});started.push({connectionId:source.connectionId,name:source.displayName,jobId:job.jobId});}catch(error){failure??=error instanceof Error?error.message:'A refresh could not be started.';}}
    const deadline=Date.now()+30*60_000;
    for(const job of started){
      for(;;){const {profile}=await api<{profile:(ProfileJob&{job_id:string})|null}>(`/api/connections/${job.connectionId}/profile`);
        const state=profile?.state;if(!profile||(state!=='QUEUED'&&state!=='RUNNING')){if(profile&&(state==='FAILED'||state==='PARTIAL'))failure??=`${job.name}: ${profileProgress(profile).message}`;break;}
        if(Date.now()>deadline){failure??='The refresh is still running. Its findings will appear here when it finishes.';break;}
        await new Promise(resolve=>setTimeout(resolve,2000));}
    }
    await loadFindings();if(failure)throw new Error(failure);
  }
  return <section><div className="page-heading"><div><p className="eyebrow">Review and approve</p><h1>Approval matrix</h1><p>Review changes and evidence before they affect answers.</p></div></div>{findings?<FindingsPanel data={findings} decide={decideFinding} decideNewObjects={async(findingId,choice)=>{await decideHeldObjects(findingId,choice);await loadFindings();}} refreshNow={refreshNow}/>:<p role="status">Loading findings…</p>}<ControlChanges request={api}/><article><h2>Lineage assertions</h2>{assertions.map(item=><div className="assertion-row" key={item.assertion_id}><p>{displayAssetName(item.from_name)} → {displayAssetName(item.to_name)}</p><p>{uiCopy(item.evidence_method)} · {uiCopy(item.review_status)} · Verification: {uiCopy(item.verification)} · {item.evidence_count} evidence item(s)</p>{item.review_status==='unreviewed'&&<Button onClick={async()=>{try{await api(`/api/lineage/assertions/${item.assertion_id}/review`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({status:'accepted'})});setMessage('Assertion accepted; verification was not changed.');await refresh();}catch(reason){setMessage(reason instanceof Error?reason.message:'Review failed.');}}}>Accept assertion</Button>}</div>)}{assertions.length===0&&<p>No assertions await review.</p>}</article><article><h2>Approval handoffs</h2>{flowspecs.map(item=><div key={item.flowspecId}><p>Approval handoff · version {item.latestVersion} · {uiCopy(item.approvalStatus??'No approval')}</p>{item.approvalStatus==='pending'&&<Button onClick={async()=>{try{await api(`/api/flowspecs/${item.flowspecId}/approve`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({version:item.latestVersion})});setMessage(`Handoff version ${item.latestVersion} approved.`);await refresh();}catch(reason){setMessage(reason instanceof Error?reason.message:'A different member must approve this handoff.');}}}>Approve version {item.latestVersion}</Button>}</div>)}{flowspecs.length===0&&<p>No approval handoffs await review.</p>}</article><article><h2>Governed definitions</h2>{governed.map(item=><div key={`${item.governedId}-${item.version}`}><p>{uiCopy(item.name)} · version {item.version} · {item.approvedBy?'Approved':'Awaiting approval'}</p>{!item.approvedBy&&<Button onClick={async()=>{try{await api(`/api/governed-agents/${item.governedId}/approve`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({version:item.version})});setMessage(`Version ${item.version} approved.`);await refresh();}catch(reason){setMessage(reason instanceof Error?reason.message:'Approval failed.');}}}>Approve version {item.version}</Button>}</div>)}{governed.length===0&&<p>No governed definitions yet.</p>}</article><article><h2>Evaluation set</h2><p>{evaluation.count} evaluation cases</p></article><p role="status">{uiCopy(message)}</p><h2>Notifications</h2>{notifications.length===0?<p>No findings yet.</p>:<ul>{groupNotifications(notifications).map(group=><li key={group.key}>{group.line} · {group.when} · {group.unread?'New':'Earlier'}</li>)}</ul>}</section>;
}

function UpdateCard(props:{group:NotificationGroup;open:()=>void}){
  return <article className="home-notice"><span className={`notice-mark${props.group.unread?' is-new':''}`} aria-hidden="true">•</span><div><b>{props.group.line}</b><p><span>{props.group.detail}</span>{props.group.when&&<> · <time dateTime={props.group.latestAt??undefined}>{props.group.when}</time></>}</p>{props.group.unread&&<small>New</small>}</div><Button size="small" aria-label={`View details: ${props.group.line}`} onClick={props.open}>View details</Button></article>;
}
function NotificationPanel(props: { notifications: Notification[]; close: () => void; markRead: (id: string) => Promise<void>; navigate: Navigate }) {
  const groups=groupNotifications(props.notifications);
  async function open(group:NotificationGroup){if(group.unread)for(const id of group.ids)await props.markRead(id);props.close();props.navigate(group.href);}
  const list=(items:NotificationGroup[],empty:string)=>items.length?items.map(group=><UpdateCard key={group.key} group={group} open={()=>void open(group)}/>):<p className="muted">{empty}</p>;
  return <aside className="notification-panel" aria-label="Notifications"><div className="page-heading"><h2>Notifications</h2><Button aria-label="Close notifications" onClick={props.close}>×</Button></div>
    <h3>New</h3>{list(groups.filter(group=>group.unread),'Nothing new.')}<h3>Earlier</h3>{list(groups.filter(group=>!group.unread),'No earlier notifications.')}</aside>;
}

type HubAdapterView = {product:string;connected:boolean;version:number;capabilities:string[]};
type MetricView = {metricId:string;name:string;description:string;unit:string;certified:boolean;adapterVersion:number};
function HubPage(){
 const [adapters,setAdapters]=useState<HubAdapterView[]>([]);const [metrics,setMetrics]=useState<MetricView[]>([]);const [results,setResults]=useState<Array<{runId:string;answer:{metric:string;bySource:Array<{value:number}>;evidence:Array<{content_hash:string;locator:string}>}}>>([]);const [error,setError]=useState('');
 async function refresh(){const [a,m]=await Promise.all([api<{adapters:HubAdapterView[]}>('/api/hub/adapters'),api<{metrics:MetricView[]}>('/api/semantics/metrics')]);setAdapters(a.adapters);setMetrics(m.metrics);}
 useEffect(()=>{void refresh().catch(reason=>setError(reason instanceof Error?reason.message:'Hub data could not be loaded.'));},[]);
 async function setConnection(adapter:HubAdapterView){try{await api(`/api/hub/adapters/${adapter.product}/${adapter.connected?'disconnect':'connect'}`,{method:'POST'});await refresh();}catch(reason){setError(reason instanceof Error?reason.message:'Adapter state could not be changed.');}}
 async function query(metricId:string){try{const result=await api<{runId:string;answer:MetricView & {metric:string;bySource:Array<{value:number}>;evidence:Array<{content_hash:string;locator:string}>}}>('/api/semantics/metrics/'+metricId+'/query',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});setResults(value=>[result,...value]);}catch(reason){setError(reason instanceof Error?reason.message:'Certified metric query failed.');}}
 return <section className="hub-page"><div className="page-heading"><div><h1>Hub integrations</h1><p>Connect trusted analytics services, explore certified measures, and review approved handoffs.</p></div></div>{error&&<p role="alert" className="error">{error}</p>}<article><h2>Integrations</h2>{adapters.length===0?<EmptyState title="No integrations connected" description="This workspace has no connected Hub integrations."/>:adapters.map(item=><div className="hub-adapter" key={item.product}><p>{adapterDisplayName(item.product)} · {item.connected?'Connected':'Not connected'}</p><Button onClick={()=>void setConnection(item)}>{item.connected?`Disconnect ${adapterDisplayName(item.product)}`:`Connect ${adapterDisplayName(item.product)}`}</Button></div>)}</article><article><h2>Certified measures</h2>{metrics.length===0?<EmptyState title="No measures available" description="Certified measures will appear here after a Hub integration is configured."/>:metrics.map(metric=><div className="hub-metric" key={metric.metricId}><h3>{uiCopy(metric.name)}</h3><p>{uiCopy(metric.description)} · {uiCopy(metric.unit)}</p><Button onClick={()=>void query(metric.metricId)}>View {uiCopy(metric.name)}</Button></div>)}{results.map(result=><div key={result.runId} className="assertion-row"><p>{uiCopy(result.answer.metric)}: {result.answer.bySource[0]?.value}</p><p>Evidence: connected Hub result</p></div>)}</article><article><h2>Approved handoffs</h2><EmptyState title="No handoffs available" description="Handoffs will appear after a supported destination and a real report definition are connected."/></article></section>;
}
function FlowSpecPage(props:{id:string}){
 const [versions,setVersions]=useState<Array<{version:number;payload:{name:string;nodes:Array<{id:string;kind:string;capability:string}>};subjectHash:string;sourceSnapshotIds:string[];policyVersion:string;approvalStatus:string;approvedBy:string|null;expiresAt:string;handoffId:string|null;handoffStatus:string|null;receiverRef:string|null}>>([]);const [message,setMessage]=useState('');const [error,setError]=useState('');
 async function refresh(){const data=await api<{versions:typeof versions}>(`/api/flowspecs/${props.id}`);setVersions(data.versions);}
 useEffect(()=>{void refresh().catch(reason=>setError(reason instanceof Error?reason.message:'FlowSpec could not be loaded.'));},[props.id]);
 async function approve(version:number){try{await api(`/api/flowspecs/${props.id}/approve`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({version})});setMessage(`Version ${version} approved.`);await refresh();}catch(reason){setError(reason instanceof Error?reason.message:'A different tenant member must approve this version.');}}
 async function handoff(version:number){try{const result=await api<{status:string;accepted:boolean}>(`/api/flowspecs/${props.id}/handoff`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({version})});setMessage(result.accepted?`Receiver confirmed version ${version}.`:`Receiver status is ${result.status}.`);await refresh();}catch(reason){setError(reason instanceof Error?reason.message:'Handoff could not be confirmed.');}}
 async function reconcile(item:typeof versions[number]){if(!item.handoffId)return;try{const result=await api<{status:string;accepted:boolean}>(`/api/flowspecs/${props.id}/handoff/${item.handoffId}`);setMessage(result.accepted?`Receiver confirmed version ${item.version}.`:`Receiver status is ${result.status}.`);await refresh();}catch(reason){setError(reason instanceof Error?reason.message:'Receiver status could not be checked.');}}
 return <section className="flowspec-page"><div className="page-heading"><div><h1>Approval handoff</h1><p>Each version is approved by a different person. Acceptance appears only after the receiving service confirms it.</p></div></div>{error&&<p role="alert" className="error">{error}</p>}{message&&<p role="status">{message}</p>}{versions.length===0?<EmptyState title="No handoffs yet" description="A handoff will appear here when a real report definition is submitted for review."/>:versions.map(item=><article key={item.version}><h2>{uiCopy(item.payload.name)} · version {item.version}</h2><p>Approval record is securely verified and linked to the source snapshot.</p><p>Policy version {item.policyVersion}</p><ul>{item.payload.nodes.map((node,index)=><li key={index}>{uiCopy(node.kind.replaceAll('_',' '))} · {uiCopy(node.capability.split('.').at(-1)??'approved action')}</li>)}</ul><p>{item.approvalStatus==='approved'?'Approved by another person':'Awaiting approval'} · expires {new Date(item.expiresAt).toLocaleString()}</p>{item.handoffStatus&&<p>Destination status: {uiCopy(item.handoffStatus)}{item.handoffStatus==='confirmed'||item.handoffStatus==='reconciled'?' · Accepted by receiver':''}</p>}{item.approvalStatus==='pending'&&<Button onClick={()=>void approve(item.version)}>Approve version {item.version}</Button>}{item.approvalStatus==='approved'&&!item.handoffStatus&&<Button onClick={()=>void handoff(item.version)}>Send version {item.version} to destination</Button>}{item.handoffId&&(item.handoffStatus==='pending'||item.handoffStatus==='unknown')&&<><Button onClick={()=>void reconcile(item)}>Check delivery status</Button>{item.handoffStatus==='unknown'&&<Button onClick={()=>void handoff(item.version)}>Retry delivery</Button>}</>}</article>)}</section>;
}

function App() {
  const [path, setPath] = useState(location.pathname + location.search);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [user,setUser]=useState<{email:string;displayName:string}|null>(null);
  const [unauthorized, setUnauthorized] = useState(false);
  const [groups, setGroups] = useState<NavGroups>(loadGroups);
  const [profileOpen, setProfileOpen] = useState(false);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [recentQuestions, setRecentQuestions] = useState<Array<{planId:string;question:string}>>([]);
  const [conversations,setConversations]=useState<ConversationSummary[]>([]);
  const [chatInstance, setChatInstance] = useState(0);const [chatKey,setChatKey]=useState('chat-0');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(loadCollapsed);
  const [tip, setTip] = useState<{ text: string; top: number; left: number } | null>(null);
  const profileRef = useRef<HTMLDivElement>(null);
  useEffect(() => { try { localStorage.setItem('nav-collapsed', String(sidebarCollapsed)); } catch { /* storage unavailable: the state still works for this visit */ } setTip(null); }, [sidebarCollapsed]);
  useEffect(() => { if (!profileOpen) return; profileRef.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus();
    const close = (event: MouseEvent | KeyboardEvent) => { if (event instanceof KeyboardEvent ? event.key === 'Escape' : !profileRef.current?.contains(event.target as Node)) { setProfileOpen(false); if (event instanceof KeyboardEvent) profileRef.current?.querySelector<HTMLElement>('[aria-haspopup=menu]')?.focus(); } };
    document.addEventListener('keydown', close); document.addEventListener('mousedown', close); return () => { document.removeEventListener('keydown', close); document.removeEventListener('mousedown', close); }; }, [profileOpen]);
  const [error, setError] = useState('');
  const reloadConnections = React.useCallback(async () => { const result = await api<{ connections: Connection[] }>('/api/connections'); setConnections(result.connections); }, []);
  async function reloadNotifications() { const result = await api<{ notifications: Notification[] }>('/api/notifications'); setNotifications(result.notifications); }
  async function refreshConversations(){const result=await api<{conversations:ConversationSummary[]}>('/api/conversations');setConversations(result.conversations);}
  useEffect(() => {
    void Promise.all([api<Usage>('/api/usage').then(setUsage),api<{user:{email:string;displayName:string}}>('/api/auth/me').then(result=>setUser(result.user)),reloadConnections(),reloadNotifications()]).catch(reason => {
      if (reason instanceof Error && reason.message === 'unauthorized') setUnauthorized(true);
      else setError('Workspace data could not be loaded.');
    });
  }, []);
  useEffect(() => { void api<{questions:Array<{planId:string;question:string}>}>('/api/me/saved-questions').then(result=>setRecentQuestions(result.questions)).catch(()=>undefined); void refreshConversations().catch(()=>undefined); }, []);
  useEffect(() => { try { localStorage.setItem('nav-workspace', String(groups.workspace)); localStorage.setItem('nav-platform', String(groups.platform)); localStorage.setItem('nav-recent', String(groups.recent)); } catch { /* Navigation still works when storage is disabled. */ } }, [groups]);
  const [back, setBack] = useState<Back | null>(() => readBack(history.state));
  useEffect(() => { const pop = () => { setPath(location.pathname + location.search); setBack(readBack(history.state)); }; addEventListener('popstate', pop); return () => removeEventListener('popstate', pop); }, []);
  if (path === '/invite' || path.startsWith('/invite?')) return <InviteAcceptPage />;
  if (path.startsWith('/login') || unauthorized) return <Login />;
  const navigate: Navigate = (url, options) => { history.pushState(options?.back ? { back: options.back } : {}, '', url); setPath(url); setBack(options?.back ?? null); setError(''); };
  const toggle = (group: keyof NavGroups) => setGroups(value => ({ ...value, [group]: !value[group] }));
  const newChat = () => { setChatInstance(value=>value+1); setChatKey(`chat-${Date.now()}`); navigate('/'); };
  async function signOut() { await fetch('/api/auth/logout', { method: 'POST' }); const tenant=localStorage.getItem('si-login-tenant'); location.assign(tenant?`/login?tenant=${encodeURIComponent(tenant)}`:'/login'); }
  async function markRead(id: string) { await api(`/api/notifications/${id}/read`, { method: 'POST' }); await reloadNotifications(); }
  async function startRecentConversation(conversationId:string) { setChatKey(`thread-${conversationId}`); navigate(`/conversations/${conversationId}`); }
  const currentConnection = new URLSearchParams(path.split('?')[1] ?? '').get('connection') ?? path.split('/')[2];
  const usageTypes=Object.entries(usage?.active_connectors.by_type??{});
  const totalActiveConnectors=usageTypes.reduce((total,[,count])=>total+count,0);
  const toolConnectorCount=usageTypes.filter(([type])=>type.includes('tableau')||type.includes('power_bi')).reduce((total,[,count])=>total+count,0);
  const sourceConnectorCount=totalActiveConnectors-toolConnectorCount;
  let page: React.ReactNode;
  if (path.startsWith('/invites')) page = <InvitesPage />;
  else if (path.startsWith('/usage')) page = <section className="usage-page"><div className="page-heading"><div><h1>Usage</h1><p>Pricing is per user and per connector.</p></div><Badge tone="muted">{usage?.period?new Date(usage.period.from).toLocaleDateString('en-GB',{month:'long',year:'numeric',timeZone:'UTC'}):'Current billing period'}</Badge></div><div className="usage-summary"><article><strong>{(usage?.active_users??0).toLocaleString('en-US')}{usage?.allowance?.users!=null&&<span className="usage-of"> of {usage.allowance.users.toLocaleString('en-US')}</span>}</strong><span>{usage?.allowance?.users!=null?'Active users':'Active users · no user allowance in your plan'}</span></article><article><strong>{totalActiveConnectors.toLocaleString('en-US')}{usage?.allowance&&<span className="usage-of"> of {usage.allowance.connectors.toLocaleString('en-US')}</span>}</strong><span>Connectors</span></article><article><strong>{sourceConnectorCount} + {toolConnectorCount}</strong><span>Data sources + tool connectors</span></article></div><Table caption="Active connector counts by type" headers={['Connector type','Connectors','Counted as']} rows={usageTypes.map(([type,count])=>[connectorTypeLabel(type),count,type.includes('tableau')||type.includes('power_bi')?'Tool connector':'Data source'])}/><p className="faint">Whether tool connectors are priced like data sources is still being decided; they are counted separately either way.</p><article className="usage-model"><h2>Model usage</h2><div className="usage-summary"><div><strong>{((usage?.model_usage.input_tokens??0)+(usage?.model_usage.output_tokens??0)).toLocaleString()}</strong><span>Tokens this period</span></div><div><strong>USD {(usage?.model_usage.cost_usd??0).toFixed(4)}</strong><span>Cost this period</span></div><div><strong>USD {(usage?.model_usage.today_cost_usd??0).toFixed(2)} of {(usage?.model_usage.daily_cost_cap_usd??0).toFixed(2)}</strong><span>Workspace spend today · daily cap</span></div><div><strong>USD {(usage?.model_usage.today_user_cost_usd??0).toFixed(2)} of {(usage?.model_usage.daily_user_cost_cap_usd??0).toFixed(2)}</strong><span>Your spend today · daily cap per person</span></div></div></article></section>;
  else if (path.startsWith('/connectors')) page = <ConnectorsPage connections={connections} reload={reloadConnections} navigate={navigate} />;
  else if (path.startsWith('/profile/')) page = <ProfilePage connectionId={currentConnection ?? ''} navigate={navigate} connection={connections.find(item=>item.connectionId===currentConnection)} reloadConnections={reloadConnections} />;
  else if (path.startsWith('/dictionary')) page = currentConnection ? <DictionaryPage connectionId={currentConnection} navigate={navigate} /> : <section><div className="page-heading"><div><h1>Dictionary</h1><p>Browse harvested tables, fields, and their descriptions.</p></div></div>{connections.filter(connection=>connection.status==='active').length?<div className="cards">{connections.filter(connection=>connection.status==='active').map(connection=><article key={connection.connectionId}><h2>{connectionDisplayName(connection)}</h2><p>{connectorTypeLabel(connection.connectorType)}</p><Button onClick={()=>navigate(`/dictionary?connection=${connection.connectionId}`)}>Open Dictionary</Button></article>)}</div>:<EmptyState title="No dictionaries yet" description="Add a connector to harvest its tables and columns." action={<Button variant="primary" onClick={()=>navigate('/connectors')}>Add a connector</Button>}/>}</section>;
  else if (path.startsWith('/controls')) page = <ControlsPage {...(currentConnection?{connectionId:currentConnection}:{})} connections={connections} navigate={navigate}  />;
  else if (path.startsWith('/bi-reports')) page = <BiReportsPage />;
  else if (path.startsWith('/er') || path.startsWith('/lineage')) page = <LineageWorkspace path={path} navigate={navigate} connections={connections} />;
  else if (path.startsWith('/approval-matrix')) page = <ApprovalMatrix />;
  else if (path.startsWith('/reports')) page = <ReportsPage />;
  else if (path.startsWith('/hub')) page = <HubPage />;
  else if (path.startsWith('/flowspecs/')) page = <FlowSpecPage id={path.split('/')[2]??''} />;
  else if (path.startsWith('/my-agent')) page = <MyAgentPage />;
  else if (path.startsWith('/agents')) page = <AgentsScreen connections={connections} request={api} />;
  else if(path.startsWith('/conversations/'))page=<AnalyticWorkspace key={chatKey} connections={connections} navigate={navigate} notifications={notifications} recentQuestions={recentQuestions} refreshConversations={refreshConversations} markRead={markRead} userName={user?.displayName??''} conversationId={path.split('/')[2]}/>;
  else if(path.startsWith('/runs/'))page=<AnalyticWorkspace key={chatInstance} connections={connections} navigate={navigate} notifications={notifications} recentQuestions={recentQuestions} refreshConversations={refreshConversations} markRead={markRead} userName={user?.displayName??''} runId={path.split('/')[2]}/>;
  else page = <AnalyticWorkspace key={chatKey} connections={connections} navigate={navigate} notifications={notifications} recentQuestions={recentQuestions} refreshConversations={refreshConversations} markRead={markRead} userName={user?.displayName??''}/>;

  const unreadCount=notifications.filter(item=>!item.readAt).length;
  function showTip(target: EventTarget) {
    const element = target instanceof Element ? target.closest<HTMLElement>('[data-tip]') : null;
    if (!element || !sidebarCollapsed) { setTip(null); return; }
    const rect = element.getBoundingClientRect(); setTip({ text: element.dataset.tip ?? '', top: rect.top + rect.height / 2, left: rect.right + 10 });
  }
  return <div className={`app${sidebarCollapsed?' app--collapsed':''}`}><aside className="sidebar" onMouseOver={event=>showTip(event.target)} onFocus={event=>showTip(event.target)} onMouseLeave={()=>setTip(null)} onBlur={()=>setTip(null)}>
    <div className="brand"><Logo /><b>Scale Insyght</b><Button className="collapse-sidebar" variant="ghost" aria-label={sidebarCollapsed?'Expand sidebar':'Collapse sidebar'} aria-expanded={!sidebarCollapsed} data-tip={sidebarCollapsed?'Expand sidebar':undefined} onClick={()=>setSidebarCollapsed(value=>!value)}><span aria-hidden="true">{sidebarCollapsed?'»':'◧'}</span></Button></div>
    <Button className="new-chat" variant="secondary" aria-label={sidebarCollapsed?'New chat':undefined} data-tip={sidebarCollapsed?'New chat':undefined} onClick={newChat}><span aria-hidden="true">＋</span><span className="nav-label">New chat</span></Button>
    <Button className="nav-notifications" variant="ghost" aria-label={sidebarCollapsed?`Notifications${unreadCount?`, ${unreadCount} unread`:''}`:undefined} data-tip={sidebarCollapsed?'Notifications':undefined} aria-expanded={notificationsOpen} onClick={() => { setNotificationsOpen(value => !value); if (!notificationsOpen) void reloadNotifications(); }}><span aria-hidden="true">◍</span><span className="nav-label">Notifications</span>{unreadCount>0&&<span className="nav-count">{unreadCount}</span>}</Button>
    <nav aria-label="Main navigation">
      {NAV_SECTIONS.map(section=><React.Fragment key={section.id}>
        {!sidebarCollapsed&&<Button className="section-toggle" aria-expanded={groups[section.id]} onClick={() => toggle(section.id)}>{section.label} <span aria-hidden="true">{groups[section.id] ? '⌄' : '›'}</span></Button>}
        {(sidebarCollapsed||groups[section.id])&&<div className="nav-items" role={sidebarCollapsed?'group':undefined} aria-label={sidebarCollapsed?section.label:undefined}>{section.items.map(item=>{
          const count=item.href==='/'?recentQuestions.length:0;
          return <a key={item.href} href={item.href} aria-current={item.current(path)?'page':undefined} aria-label={sidebarCollapsed?item.label:undefined} data-tip={sidebarCollapsed?item.label:undefined} onClick={event=>{event.preventDefault();navigate(item.href);}}><span aria-hidden="true">{item.icon}</span><span className="nav-label">{item.label}</span>{count>0&&<span className="nav-count">{count}</span>}</a>;
        })}</div>}
      </React.Fragment>)}
    </nav>
    <div className="recent"><Button className="section-toggle" aria-expanded={groups.recent} onClick={() => toggle('recent')}>Recent conversations <span aria-hidden="true">{groups.recent ? '⌄' : '›'}</span></Button>{groups.recent&&<div className="recent-list">{conversations.length?conversations.slice(0,8).map(item=><Button key={item.conversationId} variant="ghost" title={item.title} onClick={()=>void startRecentConversation(item.conversationId)}><span aria-hidden="true">◌</span>{item.title}</Button>):<p>No conversations yet. Start a question and your threads will appear here.</p>}</div>}</div>
    <div className="profile" ref={profileRef}><Button variant="ghost" aria-haspopup="menu" aria-expanded={profileOpen} aria-label={sidebarCollapsed?`Account menu for ${user?.displayName||"your account"}`:undefined} data-tip={sidebarCollapsed&&!profileOpen?(user?.displayName||"Account"):undefined} onClick={() => setProfileOpen(value => !value)}><span className="avatar">{initials(user?.displayName)}</span><span className="profile-name"><b>{user?.displayName||'Account'}</b></span><span aria-hidden="true">⌃</span></Button>{profileOpen && <div role="menu" aria-label="Account"><Button variant="ghost" role="menuitem" onClick={() => navigate('/my-agent')}>My agent</Button><Button variant="ghost" role="menuitem" onClick={() => navigate('/invites')}>Invite members</Button><Button variant="ghost" role="menuitem" onClick={() => navigate('/reports')}>Reports</Button><Button variant="ghost" role="menuitem" onClick={() => navigate('/usage')}>Usage</Button><Button variant="ghost" role="menuitem" onClick={signOut}>Sign out</Button></div>}</div>
  </aside><main className="main"><header className="topbar"><span>Scale Insyght</span></header><div className="view" id="main-content">{back && <Button size="small" className="back-button" onClick={() => navigate(back.url)}><span aria-hidden="true">← </span>Back to {back.label}</Button>}{error && <p className="error" role="alert">{error}</p>}{page}</div>{tip&&<div className="strip-tip" role="tooltip" style={{top:tip.top,left:tip.left}}>{tip.text}</div>}{notificationsOpen && <NotificationPanel notifications={notifications} close={() => setNotificationsOpen(false)} markRead={markRead} navigate={navigate} />}</main></div>;
}

createRoot(document.getElementById('root')!).render(<App />);

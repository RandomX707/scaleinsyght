import React, { useState } from 'react';
import { Badge, Button, EmptyState, Table } from '@scaleinsyght/ui';
import { CHOICE_DONE, NewObjectsChoices, newObjectsText, type NewObjectsChoice, type NewObjectsStatus } from './new-objects.js';
import { profileAlertText } from './profile-alert-text.js';

export type Finding = { findingId: string; connectionId: string; sourceName: string; jobId: string | null; jobType: string; kind: string; subject: string; detail: Record<string, unknown>; foundAt: string; status: string; decidedAt: string | null };
export type RefreshSource = { sourceName: string; listed: number; profiled: number; inaccessible: number; changed: number | null; newObjects: number };
export type Findings = { findings: Finding[]; lastNight: { jobIds: string[]; scheduled: boolean; startedAt: string | null; finishedAt?: string | null; connections: number; profiled: number; listed: number; checked?: number | null; changed?: number | null; sources?: RefreshSource[] } };

const KIND: Record<string, { label: string; tone: 'primary' | 'good' | 'warn' | 'bad' | 'muted' }> = {
  schema_change: { label: 'Schema change', tone: 'bad' }, data_anomaly: { label: 'Data anomaly', tone: 'warn' }, new_tables: { label: 'New table', tone: 'primary' },
  probable_relationship: { label: 'Probable relationship', tone: 'warn' }, id_match: { label: 'ID match', tone: 'warn' }, sensitive_column: { label: 'Sensitive column', tone: 'bad' },
  probable_copy: { label: 'Probable copy', tone: 'warn' }, new_objects: { label: 'New objects', tone: 'primary' },
  profile_failing: { label: 'Profile failing', tone: 'bad' },
};
const count = (value: unknown) => Number(value ?? 0).toLocaleString('en-US');
const list = (value: unknown) => Array.isArray(value) ? value.map(String) : [];

/** Plain words for one finding, written from its stored names and counts. */
export function findingText(finding: Finding): string {
  const detail = finding.detail;
  const rawExplanation = typeof detail.explanation === 'string' ? detail.explanation.trim().replace(/[.]+$/, '') : '';
  const explanation = rawExplanation.toLowerCase() === 'source-local structural analysis'
    ? 'the columns appear to link tables within this source'
    : rawExplanation;
  switch (finding.kind) {
    case 'schema_change':
      if (detail.change === 'dropped') return `${finding.subject} was dropped from the source.`;
      return `${finding.subject} changed: ${[list(detail.added).length ? `added ${list(detail.added).join(', ')}` : '', list(detail.removed).length ? `removed ${list(detail.removed).join(', ')}` : '',
        ...(Array.isArray(detail.retyped) ? (detail.retyped as Array<{ column: string; from: string; to: string }>).map((item) => `${item.column} changed from ${item.from} to ${item.to}`) : [])].filter(Boolean).join('; ')}.`;
    case 'data_anomaly': if(detail.change==='count_unavailable') return `${finding.subject}: count unavailable.`; return `${finding.subject} went from ${count(detail.before)} to ${count(detail.after)} rows.`;
    case 'new_tables': return `New table ${finding.subject} with ${count(detail.columns)} ${Number(detail.columns) === 1 ? 'column' : 'columns'}${detail.rows === null || detail.rows === undefined ? '' : ` and ${count(detail.rows)} ${Number(detail.rows) === 1 ? 'row' : 'rows'}`}.`;
    case 'sensitive_column': return `${finding.subject} looks ${String(detail.tag)}, inferred from its name or value format. Confirm to keep it protected, or dismiss.`;
    case 'probable_relationship': return `${finding.subject} looks like a relationship${explanation ? `: ${explanation}` : ''}.`;
    case 'id_match': return `${finding.subject} look like the same ID${explanation ? `: ${explanation}` : ''}.`;
    case 'probable_copy': return detail.direction === 'unknown'
      ? `${String(detail.fromTable)} and ${String(detail.toTable)} look like copies of each other (same name, ${count(detail.columns)} matching columns and row counts); which is the source is unknown.`
      : `${String(detail.toTable)} in ${String(detail.toSource)} looks like a copy of ${String(detail.fromTable)} in ${String(detail.fromSource)} (same name, ${count(detail.columns)} matching columns and row counts).`;
    case 'new_objects': return newObjectsText(finding.sourceName, { schema: String(detail.schema ?? ''), status: (detail.status as NewObjectsStatus) ?? 'outside', newSchema: detail.newSchema === true,
      objects: Number(detail.objects ?? 0), tables: Number(detail.tables ?? 0), views: Number(detail.views ?? 0), functions: Number(detail.functions ?? 0), procedures: Number(detail.procedures ?? 0), foundAt: finding.foundAt });
    // Decision 102: one alert per connection while its profiles keep failing or being skipped.
    case 'profile_failing': return profileAlertText(finding.sourceName, detail, finding.foundAt, finding.status);
    default: return finding.subject;
  }
}

export function findingSources(finding: Finding): string {
  if (finding.kind === 'id_match') {
    const {fromSource, fromField, toSource, toField} = finding.detail;
    if ([fromSource, fromField, toSource, toField].every(value => typeof value === 'string')) {
      return `${fromSource} · ${fromField} ↔ ${toSource} · ${toField}`;
    }
    return finding.subject;
  }
  if (finding.kind === 'probable_copy' && typeof finding.detail.fromSource === 'string' && typeof finding.detail.toSource === 'string')
    return `${finding.detail.fromSource} · ${String(finding.detail.fromTable)} → ${finding.detail.toSource} · ${String(finding.detail.toTable)}`;
  if (finding.kind === 'profile_failing') return finding.sourceName;
  return `${finding.sourceName} · ${finding.subject.split(' → ')[0]}`;
}

export function findingGroup(kind: string): 'Changes' | 'Suggestions' {
  return ['probable_relationship', 'id_match', 'sensitive_column', 'probable_copy'].includes(kind) ? 'Suggestions' : 'Changes';
}

/** Approval matrix findings (prototype "Approval matrix"): last night's run, then findings by tab with Approve or Reject. */
/** When the latest refresh ran, from its real start and finish ("at 7 Dec 2026, 12:15 PM", or "between … and 1:05 PM"). */
export function refreshTime(startedAt: string, finishedAt: string | null): string {
  const day = (value: string) => new Date(value).toLocaleDateString('en-US', { dateStyle: 'medium' });
  const time = (value: string) => new Date(value).toLocaleTimeString('en-US', { timeStyle: 'short' });
  if (!finishedAt || Math.abs(new Date(finishedAt).getTime() - new Date(startedAt).getTime()) < 60_000) return `at ${day(startedAt)}, ${time(startedAt)}`;
  return `between ${day(startedAt)}, ${time(startedAt)} and ${day(finishedAt) === day(startedAt) ? '' : `${day(finishedAt)}, `}${time(finishedAt)}`;
}

export function FindingsPanel(props: { data: Findings; decide: (findingId: string, decision: 'approved' | 'rejected') => Promise<void>; decideNewObjects?: (findingId: string, choice: NewObjectsChoice) => Promise<void>; refreshNow?: () => Promise<void> }) {
  const [tab, setTab] = useState<'night' | 'earlier' | 'all'>('night');
  const [busy, setBusy] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const [selectedGroup, setGroup] = useState<'Changes' | 'Suggestions' | null>(null);
  const lastNight = new Set(props.data.lastNight.jobIds);
  const inLastNight = (finding: Finding) => finding.jobId !== null && lastNight.has(finding.jobId);
  const eligible = props.data.findings.filter(finding => tab === 'all' || (tab === 'night' ? inLastNight(finding) : !inLastNight(finding)));
  const changes = eligible.filter(finding => findingGroup(finding.kind) === 'Changes');
  const suggestions = eligible.filter(finding => findingGroup(finding.kind) === 'Suggestions');
  const group = selectedGroup ?? (changes.length || !suggestions.length ? 'Changes' : 'Suggestions');
  const shown = group === 'Changes' ? changes : suggestions;
  const open = (items: Finding[]) => items.filter(finding => finding.status === 'open').length;
  const act = async (findingId: string, decision: 'approved' | 'rejected') => { setBusy(findingId); try { await props.decide(findingId, decision); } finally { setBusy(''); } };
  // Decision 88: a new-object alert is answered with one of its three actions, so "Approve all" leaves it for a person.
  // Decision 102: a profile alert closes itself when a profile completes; it has no Approve or Reject.
  const pending = shown.filter(finding => finding.status === 'open' && finding.kind !== 'new_objects' && finding.kind !== 'profile_failing');
  const approveGroup = async () => {
    setBusy('group');
    try {
      for (const finding of pending) await props.decide(finding.findingId, 'approved');
    } finally { setBusy(''); }
  };
  return <div className="findings">
    <article className="nightly-summary">
      <div><h2>{props.data.lastNight.scheduled ? 'Latest scheduled refresh' : 'Latest refresh'}</h2>{props.data.lastNight.startedAt
        ? <p>{count(props.data.lastNight.connections)} {props.data.lastNight.connections === 1 ? 'source' : 'sources'} refreshed {refreshTime(props.data.lastNight.startedAt, props.data.lastNight.finishedAt ?? null)}: {refreshTotals(props.data.lastNight)}.</p>
        : <p>No profile has finished yet. Each source is refreshed once a day after it is added.</p>}
      {props.data.lastNight.startedAt&&(props.data.lastNight.sources?.length??0)>1&&<ul className="refresh-sources">{props.data.lastNight.sources!.map(source=><li key={source.sourceName}><b>{source.sourceName}</b>: {sourceLine(source)}</li>)}</ul>}</div>
      <div className="nightly-stats">
        <Badge tone="warn">{count(open(changes))} Changes to review</Badge>
        <Badge tone="muted">{count(open(suggestions))} Suggestions</Badge>
      </div>
      {props.refreshNow && <Button size="small" disabled={refreshing} onClick={() => {
        setRefreshing(true); setRefreshError('');
        props.refreshNow!().catch((error: unknown) => setRefreshError(error instanceof Error ? error.message : 'The refresh could not be completed.')).finally(() => setRefreshing(false));
      }}>{refreshing ? 'Refreshing…' : 'Run a refresh now'}</Button>}
      {refreshError && <p role="alert" className="error">{refreshError}</p>}
    </article>
    <p>Approving a finding records your review and leaves its verification status unchanged.</p>
    <div className="findings-tabs" role="tablist" aria-label="Findings">{([['night', 'Latest refresh'], ['earlier', 'Earlier'], ['all', 'All']] as const).map(([key, label]) =>
      <Button key={key} role="tab" size="small" aria-selected={tab === key} className={`findings-tab${tab === key ? ' on' : ''}`} onClick={() => {setTab(key);setGroup(null);}}>{label}</Button>)}</div>
    <div role="tablist" aria-label="Finding group">
      {(['Changes', 'Suggestions'] as const).map(name => <Button key={name} role="tab" aria-selected={name === group} onClick={() => setGroup(name)}>{name} {count(name === 'Changes' ? changes.length : suggestions.length)}</Button>)}
    </div>
    {pending.length>0&&<Button size="small" disabled={Boolean(busy)} onClick={() => void approveGroup()}>Approve all {group.toLowerCase()}</Button>}
    {shown.length ? <Table caption="Findings" headers={['Finding', 'Kind', 'When found', 'Affects', '']} rows={shown.map((finding) => [
      <span key="t">{findingText(finding)}</span>, <Badge key="k" tone={KIND[finding.kind]?.tone ?? 'muted'}>{KIND[finding.kind]?.label ?? finding.kind}</Badge>,
      new Date(finding.foundAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }), findingSources(finding),
      finding.kind === 'new_objects' ? (finding.status === 'open' ? (props.decideNewObjects ? <NewObjectsChoices key="a" findingId={finding.findingId} status={(finding.detail.status as NewObjectsStatus) ?? 'outside'} decide={props.decideNewObjects} disabled={Boolean(busy)} /> : null)
        : <Badge key="s" tone="good">{CHOICE_DONE[finding.detail.choice as NewObjectsChoice] ?? 'Answered'}</Badge>) :
      finding.kind === 'profile_failing' ? <Badge key="s" tone={finding.status === 'open' ? 'bad' : 'good'}>{finding.status === 'open' ? 'Closes when a profile completes' : 'Resolved'}</Badge> :
      finding.status === 'open' ? <span key="a" className="findings-actions"><Button size="small" variant="primary" disabled={Boolean(busy)} onClick={() => void act(finding.findingId, 'approved')}>{finding.kind === 'sensitive_column' ? 'Confirm' : 'Approve'}</Button><Button size="small" disabled={Boolean(busy)} onClick={() => void act(finding.findingId, 'rejected')}>{finding.kind === 'sensitive_column' ? 'Dismiss' : 'Reject'}</Button></span>
        : <Badge key="s" tone={finding.status === 'approved' ? 'good' : 'muted'}>{finding.status === 'approved' ? (finding.kind === 'sensitive_column' ? 'Confirmed' : 'Approved') : (finding.kind === 'sensitive_column' ? 'Dismissed' : 'Rejected')}</Badge>])} />
      : <EmptyState title={`No ${group.toLowerCase()}${tab === 'night' ? ' in this refresh' : ''}`} description="Findings appear when a refresh finds a schema change, a large row-count change, a new table, a sensitive column, a probable relationship or an ID match." />}
  </div>;
}

/** The Latest refresh totals (7 Dec 2026): objects listed are split into profiled and not readable, so every listed
 * object is counted once, and new objects (from the new-object alerts) are named beside changed ones. */
function refreshTotals(night: Findings['lastNight']): string {
  const sources = night.sources;
  if (!sources?.length) return night.checked == null ? 'Comparison counts unavailable' : `${count(night.checked)} objects checked, ${night.changed == null ? 'change count unavailable' : `${count(night.changed)} changed`}`;
  const sum = (key: 'listed' | 'profiled' | 'inaccessible' | 'newObjects') => sources.reduce((total, source) => total + source[key], 0);
  const changed = sources.every((source) => source.changed !== null) ? sources.reduce((total, source) => total + source.changed!, 0) : null;
  return summaryParts(sum('listed'), sum('profiled'), sum('inaccessible'), changed, sum('newObjects'));
}
function sourceLine(source: RefreshSource): string { return summaryParts(source.listed, source.profiled, source.inaccessible, source.changed, source.newObjects); }
function summaryParts(listed: number, profiled: number, inaccessible: number, changed: number | null, added: number): string {
  const listedOnly = Math.max(0, listed - profiled - inaccessible);
  return [`${count(listed)} ${listed === 1 ? 'object' : 'objects'} listed`, `${count(profiled)} profiled`, listedOnly ? `${count(listedOnly)} not profiled by scope` : '', inaccessible ? `${count(inaccessible)} not readable` : '',
    changed == null ? 'change count unavailable' : `${count(changed)} changed`, `${count(added)} new`].filter(Boolean).join(', ');
}

import React from 'react';
import { Button } from '@scaleinsyght/ui';

/**
 * The Lineage tab's systems map: one node per connection and one arrow per pair of connections with lineage between
 * them, labelled with counts by evidence. UI only: it is computed from the same graph data as the detailed view and
 * changes no assertion. Honesty rules hold here too: an arrow is drawn in its weakest evidence (a pair with any inferred
 * or probable-copy link is dashed amber, never solid), a probable copy is never shown as verified, a "same data in both"
 * pair has no arrowhead, and every gap is shown as a dotted red stub on the system it leads into.
 */
type Method = 'declared' | 'parsed' | 'observed' | 'inferred';
export type MapEdge = { relationshipId: string; from: string; to: string; method: Method; probableCopy?: { direction: string } | null };
export type MapDataset = { assetId: string; sourceId: string; sourceName: string; connectorType: string };
export type MapGap = { assetId: string };
export type EvidenceCounts = { declared: number; parsed: number; observed: number; inferred: number; copy: number };
export type SystemNode = { id: string; name: string; connectorType: string; tables: number; inside: EvidenceCounts; missing: number };
export type SystemPair = { key: string; from: string; to: string; sameData: boolean; counts: EvidenceCounts; edges: string[] };

export const EVIDENCE_STYLE: Record<Method | 'gap' | 'copy', { label: string; color: string; dash: string }> = {
  declared: { label: 'declared', color: '#15803D', dash: '' }, parsed: { label: 'parsed', color: '#0369A1', dash: '' },
  observed: { label: 'observed', color: '#6D28D9', dash: '' }, inferred: { label: 'inferred', color: '#CA8A04', dash: '7 5' },
  copy: { label: 'probable copy', color: '#CA8A04', dash: '7 5' }, gap: { label: 'missing', color: '#B91C1C', dash: '2 5' },
};
const TYPE_LABEL: Record<string, string> = { postgres: 'PostgreSQL', sql_server: 'SQL Server', excel: 'Excel', dbt: 'dbt', snowflake: 'Snowflake', databricks: 'Databricks', tableau: 'Tableau', power_bi: 'Power BI' };
export const typeLabel = (type: string) => TYPE_LABEL[type] ?? type;
const empty = (): EvidenceCounts => ({ declared: 0, parsed: 0, observed: 0, inferred: 0, copy: 0 });
const isCopy = (edge: MapEdge) => Boolean(edge.probableCopy);
const isSameData = (edge: MapEdge) => edge.probableCopy?.direction === 'unknown';

/** The pair an edge between two systems belongs to: directed, except a copy with direction unknown ("same data in both"). */
export function pairKey(edge: MapEdge, systemOf: (assetId: string) => string | undefined): { key: string; from: string; to: string; sameData: boolean } | null {
  const from = systemOf(edge.from); const to = systemOf(edge.to);
  if (!from || !to || from === to) return null;
  if (isSameData(edge)) { const [a, b] = [from, to].sort() as [string, string]; return { key: `same:${a}:${b}`, from: a, to: b, sameData: true }; }
  return { key: `flow:${from}:${to}`, from, to, sameData: false };
}

export function buildSystemsMap(datasets: MapDataset[], tableEdges: MapEdge[], gaps: MapGap[]): { systems: SystemNode[]; pairs: SystemPair[] } {
  const systemOf = new Map(datasets.map((dataset) => [dataset.assetId, dataset.sourceId]));
  const systems = new Map<string, SystemNode>();
  for (const dataset of datasets) {
    const node = systems.get(dataset.sourceId) ?? { id: dataset.sourceId, name: dataset.sourceName, connectorType: dataset.connectorType, tables: 0, inside: empty(), missing: 0 };
    node.tables += 1; systems.set(dataset.sourceId, node);
  }
  for (const gap of gaps) { const node = systems.get(systemOf.get(gap.assetId) ?? ''); if (node) node.missing += 1; }
  const pairs = new Map<string, SystemPair>();
  for (const edge of tableEdges) {
    const bucket: keyof EvidenceCounts = isCopy(edge) ? 'copy' : edge.method;
    const key = pairKey(edge, (id) => systemOf.get(id));
    if (!key) { const node = systems.get(systemOf.get(edge.from) ?? ''); if (node) node.inside[bucket] += 1; continue; }
    const pair = pairs.get(key.key) ?? { ...key, counts: empty(), edges: [] };
    pair.counts[bucket] += 1; pair.edges.push(edge.relationshipId); pairs.set(key.key, pair);
  }
  return { systems: [...systems.values()].sort((a, b) => stage(a.connectorType) - stage(b.connectorType) || a.name.localeCompare(b.name)), pairs: [...pairs.values()] };
}

/** Where a system sits left to right: operational sources and files, then warehouses, then dbt, then BI tools. */
export function stage(type: string): number {
  return ['postgres', 'sql_server', 'excel'].includes(type) ? 0 : ['snowflake', 'databricks'].includes(type) ? 1 : type === 'dbt' ? 2 : ['tableau', 'power_bi'].includes(type) ? 3 : 1;
}

/** "272 probable copies" or "8 parsed · 2 declared": counts by evidence, strongest first. */
export function countsLabel(counts: EvidenceCounts): string {
  const parts: string[] = [];
  for (const key of ['declared', 'parsed', 'observed', 'inferred', 'copy'] as const) {
    const n = counts[key]; if (!n) continue;
    parts.push(key === 'copy' ? `${n.toLocaleString('en-US')} probable ${n === 1 ? 'copy' : 'copies'}` : `${n.toLocaleString('en-US')} ${EVIDENCE_STYLE[key].label}`);
  }
  return parts.join(' · ');
}

/** The style an arrow is drawn in: its weakest evidence, so it never looks stronger than any link it stands for. */
export function weakest(counts: EvidenceCounts): keyof typeof EVIDENCE_STYLE {
  if (counts.copy) return 'copy';
  if (counts.inferred) return 'inferred';
  if (counts.observed) return 'observed';
  if (counts.parsed) return 'parsed';
  return 'declared';
}

export type MapScope = { kind: 'all' } | { kind: 'system'; id: string } | { kind: 'pair'; key: string };
const NODE_W = 196; const NODE_H = 58; const COL_W = 400; const ROW_H = 104; const PAD_X = 24; const PAD_Y = 56;

export function SystemsMap(props: { systems: SystemNode[]; pairs: SystemPair[]; scope: MapScope; onScope: (scope: MapScope) => void }) {
  const { systems, pairs, scope } = props;
  const columns = new Map<number, SystemNode[]>();
  for (const system of systems) columns.set(stage(system.connectorType), [...(columns.get(stage(system.connectorType)) ?? []), system]);
  const used = [...columns.keys()].sort((a, b) => a - b);
  const position = new Map<string, { x: number; y: number }>();
  used.forEach((column, index) => (columns.get(column) ?? []).forEach((system, row) => position.set(system.id, { x: PAD_X + 40 + index * COL_W, y: PAD_Y + row * ROW_H })));
  const rows = Math.max(1, ...[...columns.values()].map((list) => list.length));
  const width = PAD_X * 2 + 40 + Math.max(1, used.length) * COL_W - (COL_W - NODE_W);
  const height = PAD_Y + rows * ROW_H - (ROW_H - NODE_H) + 40;
  const active = (key: string) => scope.kind === 'pair' && scope.key === key;
  const focused = (id: string) => scope.kind === 'system' && scope.id === id;
  const pairPath = (pair: SystemPair, offset: number) => {
    const a = position.get(pair.from)!; const b = position.get(pair.to)!;
    if (a.x === b.x) { // same column: an arc on the right-hand side
      const x = a.x + NODE_W; const y1 = a.y + NODE_H / 2 + offset; const y2 = b.y + NODE_H / 2 + offset; const bend = x + 46 + Math.abs(y2 - y1) / 6;
      return { d: `M${x} ${y1} C${bend} ${y1},${bend} ${y2},${x + 2} ${y2}`, lx: bend - 8, ly: (y1 + y2) / 2 };
    }
    const [left, right] = a.x < b.x ? [a, b] : [b, a]; const forward = a.x < b.x;
    if (right.x - left.x > COL_W) { // skips a column: arc over the boxes in between, never behind them
      const x1 = left.x + NODE_W / 2 + offset; const x2 = right.x + NODE_W / 2 + offset; const top = Math.min(left.y, right.y) - 40;
      const d = forward ? `M${x1} ${left.y} C${x1} ${top},${x2} ${top},${x2} ${right.y - 2}` : `M${x2} ${right.y} C${x2} ${top},${x1} ${top},${x1} ${left.y - 2}`;
      return { d, lx: (x1 + x2) / 2, ly: top + 10 };
    }
    const x1 = left.x + NODE_W; const x2 = right.x; const y1 = left.y + NODE_H / 2 + offset; const y2 = right.y + NODE_H / 2 + offset; const mid = (x1 + x2) / 2;
    const d = forward ? `M${x1} ${y1} C${mid} ${y1},${mid} ${y2},${x2 - 2} ${y2}` : `M${x2} ${y2} C${mid} ${y2},${mid} ${y1},${x1 + 2} ${y1}`;
    return { d, lx: mid, ly: (y1 + y2) / 2 };
  };
  // Two pairs between the same systems (A to B and B to A, or a flow beside "same data in both") are drawn apart.
  const siblings = new Map<string, number>();
  const offsetOf = (pair: SystemPair) => { const id = [pair.from, pair.to].sort().join('|'); const n = siblings.get(id) ?? 0; siblings.set(id, n + 1); return n === 0 ? 0 : n % 2 ? 12 : -12; };
  return <figure className="lineage-map" aria-label="Systems map">
    <figcaption className="lineage-map-head"><h2>Systems</h2><p className="faint">Each box is a connection; each arrow is the lineage between two connections, by evidence. Click one to show only that part below.</p>
      {scope.kind !== 'all' && <Button size="small" onClick={() => props.onScope({ kind: 'all' })}>Show everything</Button>}</figcaption>
    <div className="lineage-map-wrap"><svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label={`${systems.length} systems and ${pairs.length} links between them`}>
      <defs>{(Object.keys(EVIDENCE_STYLE) as Array<keyof typeof EVIDENCE_STYLE>).map((key) => <marker key={key} id={`map-arrow-${key}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill={EVIDENCE_STYLE[key].color} /></marker>)}</defs>
      {pairs.map((pair) => {
        const style = EVIDENCE_STYLE[weakest(pair.counts)]; const { d, lx, ly } = pairPath(pair, offsetOf(pair)); const text = pair.sameData ? `same data in both · ${pair.edges.length.toLocaleString('en-US')}` : countsLabel(pair.counts);
        const name = (id: string) => systems.find((system) => system.id === id)?.name ?? '';
        const dim = scope.kind !== 'all' && !active(pair.key) && !(scope.kind === 'system' && (pair.from === scope.id || pair.to === scope.id));
        return <g key={pair.key} className="lineage-map-pair" role="button" tabIndex={0} aria-pressed={active(pair.key)} data-pair={pair.key} data-same-data={pair.sameData ? 'true' : undefined}
          aria-label={`${name(pair.from)} ${pair.sameData ? 'and' : 'to'} ${name(pair.to)}: ${text}`} opacity={dim ? 0.3 : 1}
          onClick={() => props.onScope(active(pair.key) ? { kind: 'all' } : { kind: 'pair', key: pair.key })} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); props.onScope(active(pair.key) ? { kind: 'all' } : { kind: 'pair', key: pair.key }); } }}>
          <path d={d} stroke="transparent" strokeWidth={14} fill="none" />
          <path className="lineage-map-line" d={d} fill="none" stroke={style.color} strokeDasharray={style.dash} strokeWidth={active(pair.key) ? 3.5 : 2} markerEnd={pair.sameData ? undefined : `url(#map-arrow-${weakest(pair.counts)})`} />
          <g transform={`translate(${lx} ${ly})`}><rect x={-(text.length * 3.3) - 8} y={-10} width={text.length * 6.6 + 16} height={20} rx={10} fill="#FFFFFF" stroke={style.color} strokeOpacity={0.35} />
            <text className="lineage-map-label" textAnchor="middle" y={4} fill={style.color}>{text}</text></g>
        </g>;
      })}
      {systems.map((system) => {
        const at = position.get(system.id)!; const dim = scope.kind !== 'all' && !focused(system.id) && !(scope.kind === 'pair' && pairs.some((pair) => pair.key === scope.key && (pair.from === system.id || pair.to === system.id)));
        const inside = countsLabel(system.inside);
        return <g key={system.id} className="lineage-map-node" role="button" tabIndex={0} aria-pressed={focused(system.id)} data-system={system.id} opacity={dim ? 0.35 : 1}
          aria-label={`${system.name}, ${typeLabel(system.connectorType)}: ${system.tables.toLocaleString('en-US')} tables and views${inside ? `, ${inside} inside` : ''}${system.missing ? `, ${system.missing} missing ${system.missing === 1 ? 'link' : 'links'}` : ''}`}
          onClick={() => props.onScope(focused(system.id) ? { kind: 'all' } : { kind: 'system', id: system.id })} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); props.onScope(focused(system.id) ? { kind: 'all' } : { kind: 'system', id: system.id }); } }}>
          {system.missing > 0 && <g><path d={`M${at.x + 28} ${at.y + NODE_H + 30} V${at.y + NODE_H + 2}`} stroke={EVIDENCE_STYLE.gap.color} strokeDasharray={EVIDENCE_STYLE.gap.dash} strokeWidth={2} markerEnd="url(#map-arrow-gap)" />
            <text className="lineage-map-missing" x={at.x + 36} y={at.y + NODE_H + 26} fill={EVIDENCE_STYLE.gap.color}>{system.missing} missing {system.missing === 1 ? 'link' : 'links'}</text></g>}
          <rect x={at.x} y={at.y} width={NODE_W} height={NODE_H} rx={10} fill={focused(system.id) ? '#EEF0FC' : '#FFFFFF'} stroke={focused(system.id) ? '#5A67D8' : '#CBD5E1'} strokeWidth={focused(system.id) ? 2.5 : 1} />
          <text className="lineage-map-name" x={at.x + 12} y={at.y + 22}>{system.name.length > 26 ? `${system.name.slice(0, 25)}…` : system.name}<title>{system.name}</title></text>
          <text className="lineage-map-type" x={at.x + 12} y={at.y + 41}>{typeLabel(system.connectorType)} · {system.tables.toLocaleString('en-US')} {system.tables === 1 ? 'table' : 'tables'}</text>
        </g>;
      })}
    </svg></div>
  </figure>;
}

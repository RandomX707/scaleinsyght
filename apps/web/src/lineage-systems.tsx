import React from 'react';
import { Button, ConnectorIcon, connectorIconWidth, connectorLabel } from '@scaleinsyght/ui';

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

/** A system name cut with an ellipsis to the width left beside its icon (13 px semibold, about 7.4 px a character). */
const fitName = (name: string, width: number) => { const most = Math.max(4, Math.floor(width / 7.4)); return name.length > most ? `${name.slice(0, most - 1)}…` : name; };

export const EVIDENCE_STYLE: Record<Method | 'gap' | 'copy', { label: string; color: string; dash: string }> = {
  declared: { label: 'declared', color: '#15803D', dash: '' }, parsed: { label: 'parsed', color: '#0369A1', dash: '' },
  observed: { label: 'observed', color: '#6D28D9', dash: '' }, inferred: { label: 'inferred', color: '#CA8A04', dash: '7 5' },
  copy: { label: 'probable copy', color: '#CA8A04', dash: '7 5' }, gap: { label: 'missing', color: '#B91C1C', dash: '2 5' },
};
/** The connector type's label from the central mapping (decision 82). */
export const typeLabel = (type: string) => connectorLabel(type);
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

export function buildSystemsMap(datasets: MapDataset[], tableEdges: MapEdge[], gaps: MapGap[], connections: { id: string; name: string; connectorType: string }[] = []): { systems: SystemNode[]; pairs: SystemPair[] } {
  const systemOf = new Map(datasets.map((dataset) => [dataset.assetId, dataset.sourceId]));
  const systems = new Map<string, SystemNode>();
  for (const connection of connections) systems.set(connection.id, { ...connection, tables: 0, inside: empty(), missing: 0 });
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
const NODE_W = 196; const NODE_H = 58; const COL_W = 400; const ROW_H = 104; const PAD_X = 24; const PAD_Y = 30;

/**
 * Systems in columns by role (operational sources and files, warehouses, dbt, BI tools), ordered so arrows run left to
 * right without crossing: in the first column, systems with links to later columns come first and the two sides of a
 * "same data in both" pair sit next to each other; every later system sits level with the systems it is built from.
 */
export function layoutSystems(systems: SystemNode[], pairs: SystemPair[]): Map<string, { column: number; row: number }> {
  const columns = [...new Set(systems.map((system) => stage(system.connectorType)))].sort((a, b) => a - b);
  const columnOf = new Map(systems.map((system) => [system.id, columns.indexOf(stage(system.connectorType))]));
  const place = new Map<string, { column: number; row: number }>();
  const outward = (id: string) => pairs.filter((pair) => !pair.sameData && (pair.from === id || pair.to === id) && columnOf.get(pair.from) !== columnOf.get(pair.to)).length;
  const partner = (id: string) => pairs.filter((pair) => pair.sameData && (pair.from === id || pair.to === id)).map((pair) => (pair.from === id ? pair.to : pair.from)).find((other) => columnOf.get(other) === columnOf.get(id));
  columns.forEach((_, column) => {
    const here = systems.filter((system) => columnOf.get(system.id) === column);
    // Preferred row: level with the earlier systems it is linked to (first column: those with outward links first).
    const want = (id: string) => {
      const sources = pairs.filter((pair) => !pair.sameData && (pair.to === id || pair.from === id)).map((pair) => (pair.to === id ? pair.from : pair.to)).filter((other) => (columnOf.get(other) ?? 99) < column && place.has(other));
      return sources.length ? sources.reduce((sum, other) => sum + place.get(other)!.row, 0) / sources.length : column === 0 ? (outward(id) ? -1 : 1) : 99;
    };
    const ordered = [...here].sort((a, b) => want(a.id) - want(b.id) || b.tables - a.tables || a.name.localeCompare(b.name));
    // Same-data partners in one column sit next to each other.
    const chain: SystemNode[] = [];
    for (const system of ordered) {
      if (chain.includes(system)) continue;
      chain.push(system);
      const other = partner(system.id); const found = other ? ordered.find((item) => item.id === other) : undefined;
      if (found && !chain.includes(found)) chain.push(found);
    }
    // A link that skips a column needs that column free at its row, or it would run behind a box.
    const blocked = (id: string, row: number) => pairs.filter((pair) => pair.to === id || pair.from === id).map((pair) => (pair.to === id ? pair.from : pair.to))
      .some((other) => { const at = place.get(other); if (!at || at.column >= column - 1) return false;
        // The line drops in the gutter beside its source, then runs along this row: the row must be free in between.
        return [...place.values()].some((item) => item.column > at.column && item.column < column && item.row === row); });
    let next = 0;
    for (const system of chain) {
      let preferred = column === 0 ? next : Math.max(next, Math.round(Math.max(0, Math.min(want(system.id), 98))));
      while (column > 0 && blocked(system.id, preferred) && preferred < 50) preferred += 1;
      place.set(system.id, { column, row: preferred }); next = preferred + 1;
    }
  });
  return place;
}

export function SystemsMap(props: { systems: SystemNode[]; pairs: SystemPair[]; scope: MapScope; partialConnections?: ReadonlySet<string>; onScope: (scope: MapScope) => void }) {
  const { systems, pairs, scope } = props;
  const place = layoutSystems(systems, pairs);
  const position = new Map([...place.entries()].map(([id, at]) => [id, { x: PAD_X + 96 + at.column * COL_W, y: PAD_Y + at.row * ROW_H, ...at }]));
  const columns = Math.max(1, ...[...place.values()].map((at) => at.column + 1));
  const rows = Math.max(1, ...[...place.values()].map((at) => at.row + 1));
  const width = PAD_X * 2 + 96 + columns * COL_W - (COL_W - NODE_W) + 120;
  const height = PAD_Y + rows * ROW_H - (ROW_H - NODE_H) + 44;
  const active = (key: string) => scope.kind === 'pair' && scope.key === key;
  const focused = (id: string) => scope.kind === 'system' && scope.id === id;
  const occupied = (column: number, row: number) => [...place.values()].some((at) => at.column === column && at.row === row);
  /** The line between two systems and where its label goes: beside the line, never on it or on a box. */
  const pairPath = (pair: SystemPair, offset: number): { d: string; lx: number; ly: number; anchor: 'start' | 'middle'; alternatives?: Array<[number, number]> } => {
    const a = position.get(pair.from)!; const b = position.get(pair.to)!;
    if (a.column === b.column) {
      const [upper, lower] = a.row < b.row ? [a, b] : [b, a];
      const x = upper.x + NODE_W / 2 + offset;
      if (lower.row - upper.row === 1) return { d: `M${x} ${upper.y + NODE_H} V${lower.y}`, lx: x + 10, ly: (upper.y + NODE_H + lower.y) / 2 + 4, anchor: 'start' };
      const out = upper.x + NODE_W; const bend = out + 60;
      return { d: `M${out} ${upper.y + NODE_H / 2} C${bend} ${upper.y + NODE_H / 2},${bend} ${lower.y + NODE_H / 2},${out + 2} ${lower.y + NODE_H / 2}`, lx: bend - 10, ly: (upper.y + lower.y + NODE_H) / 2, anchor: 'start' };
    }
    const [left, right] = a.column < b.column ? [a, b] : [b, a]; const forward = a.column < b.column;
    const y1 = left.y + NODE_H / 2 + offset; const y2 = right.y + NODE_H / 2 + offset;
    const between = Array.from({ length: right.column - left.column - 1 }, (_, index) => left.column + 1 + index);
    const x1 = left.x + NODE_W; const x2 = right.x;
    let d: string;
    if (!between.length) { const mid = (x1 + x2) / 2; d = forward ? `M${x1} ${y1} C${mid} ${y1},${mid} ${y2},${x2 - 2} ${y2}` : `M${x2} ${y2} C${mid} ${y2},${mid} ${y1},${x1 + 2} ${y1}`; }
    else {
      // Skips a column: out of the left box, down (or up) in the gutter beside it, then straight along the far box's row,
      // which the layout keeps free in between; or, if it is not free, along a clear channel under every box.
      const free = between.every((column) => !occupied(column, right.row));
      const lane = free ? y2 : Math.max(...[...position.values()].map((at) => at.y + NODE_H)) + 26; const gx = x1 + 44;
      // Corner points from the left box to the right box; the path runs from the link's source to its target.
      const points: Array<[number, number]> = free ? [[x1, y1], [gx, y1], [gx, lane], [x2 - 2, lane]] : [[x1, y1], [gx, y1], [gx, lane], [x2 - 26, lane], [x2 - 26, y2], [x2 - 2, y2]];
      const ordered = forward ? points : [...points].reverse().map(([x, y], index) => (index === 0 ? [x + 2, y] : index === points.length - 1 ? [x + 2, y] : [x, y]) as [number, number]);
      d = `M${ordered[0]![0]} ${ordered[0]![1]}` + ordered.slice(1).map(([x, y]) => ` L${x} ${y}`).join('');
      return { d, lx: gx + 14, ly: lane - 9, anchor: 'start', alternatives: [[(gx + x2) / 2, lane - 9], [x2 - 14, lane - 9], [(gx + x2) / 2, lane + 18], [gx + 14, lane + 22]] };
    }
    // Candidate spots beside the line, in order: after the left box, the middle, before the right box, below the middle.
    const mx = (x1 + x2) / 2; const my = (y1 + y2) / 2;
    return { d, lx: x1 + 14, ly: Math.min(y1, y2) - 9, anchor: 'start', alternatives: [[mx, my - 9], [x2 - 14, y2 - 9], [mx, my + 18], [x1 + 14, y1 + 22]] };
  };
  /** Box of a label at (x, y) with this anchor, for collision checks (about 6.6 px per character at 11 px). */
  const labelBox = (text: string, x: number, y: number, anchor: 'start' | 'middle') => { const w = text.length * 6.6; const left = anchor === 'middle' ? x - w / 2 : x; return { left: left - 3, right: left + w + 3, top: y - 12, bottom: y + 4 }; };
  const nodeBoxes = [...position.values()].map((at) => ({ left: at.x, right: at.x + NODE_W, top: at.y, bottom: at.y + NODE_H }));
  const missingBoxes = systems.filter((system) => system.missing).map((system) => { const at = position.get(system.id)!; const text = `${system.missing} missing`; return { left: at.x - 34 - text.length * 6.6 - 3, right: at.x, top: at.y + NODE_H - 20, bottom: at.y + NODE_H - 4 }; });
  const taken: Array<{ left: number; right: number; top: number; bottom: number }> = [...nodeBoxes, ...missingBoxes];
  const clash = (box: { left: number; right: number; top: number; bottom: number }) => taken.some((other) => box.left < other.right && other.left < box.right && box.top < other.bottom && other.top < box.bottom);
  const siblings = new Map<string, number>();
  const offsetOf = (pair: SystemPair) => { const id = [pair.from, pair.to].sort().join('|'); const n = siblings.get(id) ?? 0; siblings.set(id, n + 1); return n === 0 ? 0 : n % 2 ? 14 : -14; };
  const name = (id: string) => systems.find((system) => system.id === id)?.name ?? '';
  return <figure className="lineage-map" aria-label="Connections map">
    <figcaption className="lineage-map-head"><h2>Connections</h2><p className="faint">Each box is a connection, in columns by role: sources, then warehouses, then dbt and reports. Each line is the lineage between two connections, by evidence. Click one to show only that part below.</p>
      {scope.kind !== 'all' && <Button size="small" onClick={() => props.onScope({ kind: 'all' })}>Show everything</Button>}</figcaption>
    <div className="lineage-map-wrap"><svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label={`${systems.length} connections and ${pairs.length} ${pairs.length === 1 ? 'link' : 'links'} between them`}>
      <defs>{(Object.keys(EVIDENCE_STYLE) as Array<keyof typeof EVIDENCE_STYLE>).map((key) => <marker key={key} id={`map-arrow-${key}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill={EVIDENCE_STYLE[key].color} /></marker>)}</defs>
      {pairs.map((pair) => {
        const style = EVIDENCE_STYLE[weakest(pair.counts)]; const path = pairPath(pair, offsetOf(pair)); const { d } = path; const text = pair.sameData ? `same data in both · ${pair.edges.length.toLocaleString('en-US')}` : countsLabel(pair.counts);
        // The first spot beside the line that clears every box, every "missing" note and every label already placed.
        const spots: Array<[number, number, 'start' | 'middle']> = [[path.lx, path.ly, path.anchor], ...(path.alternatives ?? []).map(([x, y], index) => (index === 1 ? [x - text.length * 6.6, y, 'start'] : [x, y, 'middle']) as [number, number, 'start' | 'middle'])];
        const [lx, ly, anchor] = spots.find(([x, y, a]) => !clash(labelBox(text, x, y, a))) ?? spots[0]!;
        taken.push(labelBox(text, lx, ly, anchor));
        const dim = scope.kind !== 'all' && !active(pair.key) && !(scope.kind === 'system' && (pair.from === scope.id || pair.to === scope.id));
        const choose = () => props.onScope(active(pair.key) ? { kind: 'all' } : { kind: 'pair', key: pair.key });
        return <g key={pair.key} className={`lineage-map-pair${active(pair.key) ? ' is-on' : ''}`} role="button" tabIndex={0} aria-pressed={active(pair.key)} data-pair={pair.key} data-same-data={pair.sameData ? 'true' : undefined}
          aria-label={`${name(pair.from)} ${pair.sameData ? 'and' : 'to'} ${name(pair.to)}: ${text}`} opacity={dim ? 0.3 : 1}
          onClick={choose} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(); } }}>
          <path d={d} stroke="transparent" strokeWidth={16} fill="none" />
          <path className="lineage-map-line" d={d} fill="none" stroke={style.color} strokeDasharray={style.dash} strokeWidth={active(pair.key) ? 3.5 : 2} markerEnd={pair.sameData ? undefined : `url(#map-arrow-${weakest(pair.counts)})`} />
          <text className="lineage-map-label" x={lx} y={ly} textAnchor={anchor} fill={style.color}>{text}</text>
        </g>;
      })}
      {systems.map((system) => {
        const at = position.get(system.id)!; const dim = scope.kind !== 'all' && !focused(system.id) && !(scope.kind === 'pair' && pairs.some((pair) => pair.key === scope.key && (pair.from === system.id || pair.to === system.id)));
        const inside = countsLabel(system.inside);
        const partial = props.partialConnections?.has(system.id);
        const choose = () => props.onScope(focused(system.id) ? { kind: 'all' } : { kind: 'system', id: system.id });
        return <g key={system.id} className={`lineage-map-node${focused(system.id) ? ' is-on' : ''}`} role="button" tabIndex={0} aria-pressed={focused(system.id)} data-system={system.id} opacity={dim ? 0.35 : 1}
          aria-label={`${system.name}, ${typeLabel(system.connectorType)}: ${system.tables.toLocaleString('en-US')} tables and views${inside ? `, ${inside} inside` : ''}${system.missing ? `, ${system.missing} missing ${system.missing === 1 ? 'link' : 'links'}` : ''}${partial ? ', partial path continues outside this collection' : ''}`}
          onClick={choose} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(); } }}>
          <rect x={at.x} y={at.y} width={NODE_W} height={NODE_H} rx={10} fill={focused(system.id) ? '#EEF0FC' : '#FFFFFF'} stroke={focused(system.id) ? '#5A67D8' : '#CBD5E1'} strokeWidth={focused(system.id) ? 2.5 : 1} />
          {/* The connector's logo (28 px) is centred on the left of the box; both lines start after it, and the name is cut
              to the width left, never under it. The box's size and position are unchanged. */}
          <ConnectorIcon type={system.connectorType} size="md" decorative x={at.x + 12} y={at.y + (NODE_H - 28) / 2} />
          <text className="lineage-map-name" x={at.x + 12 + connectorIconWidth(system.connectorType, 'md') + 8} y={at.y + 24}>{fitName(system.name, NODE_W - 24 - connectorIconWidth(system.connectorType, 'md') - 8)}<title>{system.name}</title></text>
          <text className="lineage-map-type" x={at.x + 12 + connectorIconWidth(system.connectorType, 'md') + 8} y={at.y + 41}>{typeLabel(system.connectorType)} · {system.tables.toLocaleString('en-US')} {system.tables === 1 ? 'table' : 'tables'}</text>
          {/* Gaps: a dotted red stub into the box's left edge, its count beside it (never hidden). */}
          {partial && <text x={at.x + NODE_W - 12} y={at.y + 42} textAnchor="end" fill="#5A67D8" fontSize={12}>↗ Partial<title>Path continues outside this collection</title></text>}
          {system.missing > 0 && <g><path d={`M${at.x - 30} ${at.y + NODE_H - 12} H${at.x - 2}`} stroke={EVIDENCE_STYLE.gap.color} strokeDasharray={EVIDENCE_STYLE.gap.dash} strokeWidth={2} markerEnd="url(#map-arrow-gap)" />
            <text className="lineage-map-missing" x={at.x - 34} y={at.y + NODE_H - 8} textAnchor="end" fill={EVIDENCE_STYLE.gap.color}>{system.missing} missing</text></g>}
        </g>;
      })}
    </svg></div>
  </figure>;
}

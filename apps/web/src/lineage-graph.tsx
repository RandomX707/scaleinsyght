import React, { useMemo, useState } from 'react';
import { Badge, Button, EmptyState, Input, Table, ConnectorIcon, connectorIconWidth, connectorLabel } from '@scaleinsyght/ui';
import { SystemsMap, buildSystemsMap, countsLabel, pairKey, weakest, EVIDENCE_STYLE, type EvidenceCounts, type MapScope } from './lineage-systems.js';

type Method = 'declared' | 'parsed' | 'observed' | 'inferred';
type Edge = { relationshipId: string; from: string; to: string; methods: Method[]; method: Method; reviewStatus: string; verification: string; evidenceCount: number; explanations: string[]; transformation: string | null; collectors: string[]; probableCopy?: { direction: 'operational_to_warehouse' | 'older_first' | 'unknown' | 'set_by_person' } | null };
export type LineageGraphData = {
  datasets: Array<{ assetId: string; name: string; sourceId: string; sourceName: string; connectorType: string; objectType: string | null }>;
  fields: Array<{ assetId: string; datasetId: string; name: string; dataType: string | null }>;
  tableEdges: Edge[]; columnEdges: Edge[]; gaps: Array<{ gapId: string; assetId: string; reason: string }>;
};
type Filter = Method | 'gap';
/** What changes downstream if this object changes: GET /api/lineage/:assetId/impact. */
export type Impact = {
  path: { asset_ids: string[]; assets: Array<{ asset_id: string; qualified_name: string; asset_type: string; active: boolean }>; gaps: Array<{ gap_id?: string; reason?: string }> };
  reports: Array<{ asset_id: string; name: string; tool: string | null; safe_path: string | null }>;
};

/** Evidence colours are fixed everywhere (CLAUDE.md section 11). */
const EVIDENCE: Record<Filter, { label: string; color: string; dash: string }> = {
  declared: { label: 'Declared', color: '#15803D', dash: '' }, parsed: { label: 'Parsed', color: '#0369A1', dash: '' },
  observed: { label: 'Observed', color: '#6D28D9', dash: '' }, inferred: { label: 'Inferred', color: '#CA8A04', dash: '7 5' },
  gap: { label: 'Missing', color: '#B91C1C', dash: '2 5' },
};
const LANE_X = 24; const LANE_W = 300; const NODE_W = 270; const HEAD = 30; const ROW = 22; const TOP = 48;
const NAME_FONT = '600 13px Inter, system-ui, sans-serif'; const HEADER_FONT = '500 13px Inter, system-ui, sans-serif'; const META_FONT = '500 11px Inter, system-ui, sans-serif';
let measurer: CanvasRenderingContext2D | null | undefined;
/** Text width in pixels at `font` (a canvas measure; about 0.6 em per character where no canvas exists). */
export function textWidth(text: string, font: string): number {
  if (measurer === undefined) { try { measurer = document.createElement('canvas').getContext('2d'); } catch { measurer = null; } }
  if (measurer) { measurer.font = font; return measurer.measureText(text).width; }
  return text.length * Number(/(\d+)px/.exec(font)?.[1] ?? 13) * 0.6;
}
/** The text, cut with an ellipsis to fit `width` pixels; the full text stays in the node's title. */
export function fitText(text: string, width: number, font: string): string {
  if (textWidth(text, font) <= width) return text;
  let low = 0; let high = text.length;
  while (low < high) { const mid = Math.ceil((low + high) / 2); if (textWidth(`${text.slice(0, mid)}…`, font) <= width) low = mid; else high = mid - 1; }
  return `${text.slice(0, low)}…`;
}

const shortType = (type: string | null) => !type ? '' : type.length > 14 ? `${type.slice(0, 13)}…` : type;
function curve(x1: number, y1: number, x2: number, y2: number) {
  const mid = (x2 - x1) / 2;
  return `M${x1} ${y1} C${x1 + mid} ${y1},${x2 - mid} ${y2},${x2} ${y2}`;
}

export function lineageEdgePath(fromX: number, fromY: number, toX: number, toY: number) {
  const start = fromX + NODE_W;
  const end = toX - 2;
  const exit = start + 10;
  // Each lane has a clear gutter on either side of its cards. Use the header
  // gutter to cross intervening lanes, including cycles that return to a lane.
  if (toX - fromX === LANE_W) return `M${start} ${fromY} H${exit} V${toY} H${end}`;
  return `M${start} ${fromY} H${exit} V40 H${toX - 10} V${toY} H${end}`;
}
/** Links between the same two systems are grouped in the detailed graph from this many on, and expand on click. */
export const GROUP_AT = 10;
const sameData = (edge: Edge) => edge.probableCopy?.direction === 'unknown';
/** Lane of each dataset: how many links it is built from, along the given edges. A "same data in both" copy has no
 *  direction, so it never puts one side a level after the other: both sides stay at their own level. */
function lanesOf(datasets: LineageGraphData['datasets'], edges: Edge[]) {
  const lane = new Map<string, number>();
  const into = new Map<string, Edge[]>(); for (const edge of edges) if (!sameData(edge)) into.set(edge.to, [...(into.get(edge.to) ?? []), edge]);
  const depth = (id: string, seen: Set<string>): number => {
    if (lane.has(id)) return lane.get(id)!;
    if (seen.has(id)) return 0;
    seen.add(id);
    const inputs = into.get(id) ?? [];
    const value = inputs.length ? Math.max(...inputs.map((edge) => depth(edge.from, seen) + 1)) : 0;
    lane.set(id, value); return value;
  };
  for (const dataset of datasets) depth(dataset.assetId, new Set());
  return lane;
}
/** An undirected link between two boxes in the same lane: out of one box's right edge, along the gutter, into the other. */
export function sameLevelPath(x: number, fromY: number, toY: number) {
  const out = x + NODE_W; const bend = out + (LANE_W - NODE_W) - 8;
  return `M${out} ${fromY} C${bend} ${fromY},${bend} ${toY},${out} ${toY}`;
}
function closure(start: string, edges: Edge[]) {
  const up = new Set<string>(); const down = new Set<string>(); const used = new Set<Edge>();
  const walk = (id: string, direction: 'up' | 'down', seen: Set<string>) => {
    for (const edge of edges) {
      const next = direction === 'up' ? (edge.to === id ? edge.from : null) : (edge.from === id ? edge.to : null);
      if (!next) continue; used.add(edge);
      if (!seen.has(next)) { seen.add(next); walk(next, direction, seen); }
    }
  };
  walk(start, 'up', up); walk(start, 'down', down);
  return { up, down, nodes: new Set([start, ...up, ...down]), edges: used };
}

export function LineageGraph(props: { data: LineageGraphData; connections?: { id: string; name: string; connectorType: string }[]; continuation?: ReadonlySet<string>; onAsk: (question: string) => void; onOpenDictionary: (sourceId: string) => void; loadImpact: (assetId: string) => Promise<Impact>; onCopyAction?: (relationshipId: string, action: 'flip' | 'reject') => Promise<string | null> }) {
  const { data, connections, continuation } = props;
  const [off, setOff] = useState<Partial<Record<Filter, boolean>>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [column, setColumn] = useState<string | null>(null);
  const [edgeId, setEdgeId] = useState<string | null>(null);
  const [query, setQuery] = useState(''); const [find, setFind] = useState('');
  const [impact, setImpact] = useState<{ assetId: string; state: 'loading' | 'error' | Impact } | null>(null);
  const [copyBusy, setCopyBusy] = useState(false); const [copyError, setCopyError] = useState('');
  // The systems map scopes the detailed graph to one system or one pair; grouped links expand one group at a time.
  const [scope, setScope] = useState<MapScope>({ kind: 'all' });
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  async function copyAction(relationshipId: string, action: 'flip' | 'reject') {
    if (!props.onCopyAction) return; setCopyBusy(true); setCopyError('');
    try { const next = await props.onCopyAction(relationshipId, action); setEdgeId(action === 'flip' ? next : null); }
    catch { setCopyError(action === 'flip' ? 'The direction could not be changed. Try again.' : 'The link could not be rejected. Try again.'); }
    finally { setCopyBusy(false); }
  }
  async function showImpact(assetId: string) {
    setImpact({ assetId, state: 'loading' });
    try { const result = await props.loadImpact(assetId); setImpact((current) => current?.assetId === assetId ? { assetId, state: result } : current); }
    catch { setImpact((current) => current?.assetId === assetId ? { assetId, state: 'error' } : current); }
  }
  const impactPanel = (assetId: string, name: string) => {
    if (continuation) return null;
    const current = impact?.assetId === assetId ? impact.state : null;
    if (!current) return <Button size="small" onClick={() => void showImpact(assetId)}>Show impact</Button>;
    if (current === 'loading') return <p role="status">Finding what depends on {name}…</p>;
    if (current === 'error') return <p role="alert" className="error">The impact could not be loaded. <Button size="small" onClick={() => void showImpact(assetId)}>Try again</Button></p>;
    return <ImpactSummary name={name} assetId={assetId} impact={current} />;
  };

  const partialConnections = new Set(data.datasets.filter(dataset => continuation?.has(dataset.assetId)).map(dataset => dataset.sourceId));
  const map = useMemo(() => buildSystemsMap(data.datasets, data.tableEdges, data.gaps, connections), [data, connections]);
  const systemOf = useMemo(() => new Map(data.datasets.map((dataset) => [dataset.assetId, dataset.sourceId])), [data]);
  /** Links between two systems, both directions, grouped by the unordered pair of systems. */
  const bundles = useMemo(() => {
    const groups = new Map<string, Edge[]>();
    for (const edge of data.tableEdges) {
      const from = systemOf.get(edge.from); const to = systemOf.get(edge.to); if (!from || !to || from === to) continue;
      const key = [from, to].sort().join('|'); groups.set(key, [...(groups.get(key) ?? []), edge]);
    }
    return groups;
  }, [data, systemOf]);
  const bundleOf = (edge: Edge) => { const from = systemOf.get(edge.from); const to = systemOf.get(edge.to); return from && to && from !== to ? [from, to].sort().join('|') : null; };
  // A system shows only its own tables and the links among them; a pair shows only the links between its two systems.
  const inScope = (edge: Edge) => scope.kind === 'all' ? true : scope.kind === 'system' ? systemOf.get(edge.from) === scope.id && systemOf.get(edge.to) === scope.id : pairKey(edge, (id) => systemOf.get(id))?.key === scope.key;
  const fieldDataset = useMemo(() => new Map(data.fields.map((field) => [field.assetId, field.datasetId])), [data]);
  // Whatever Find, a column trace, a selected table or a chosen link needs is shown even inside a grouped link.
  const visibleEvidence = (edge: Edge) => !off[edge.method];
  const traced = column ? closure(column, data.columnEdges.filter(visibleEvidence)) : null;
  const forced = new Set<string>([...(selected ? [selected] : []), ...(traced ? [...traced.nodes].map((id) => fieldDataset.get(id)).filter((id): id is string => Boolean(id)) : []),
    ...(find ? data.datasets.filter((dataset) => dataset.name.toLowerCase().includes(find.toLowerCase())).map((dataset) => dataset.assetId) : [])]);
  if (edgeId) { const chosen = [...data.tableEdges, ...data.columnEdges].find((item) => item.relationshipId === edgeId); if (chosen) for (const id of [chosen.from, chosen.to]) forced.add(fieldDataset.get(id) ?? id); }
  // Grouped links stay grouped in the overview; choosing their pair on the map opens them.
  const collapsed = (edge: Edge) => { const key = bundleOf(edge); return Boolean(key && scope.kind === 'all' && (bundles.get(key)?.length ?? 0) >= GROUP_AT && !expanded[key] && !forced.has(edge.from) && !forced.has(edge.to)); };
  const scopedSystems = scope.kind === 'all' ? null : scope.kind === 'system' ? new Set([scope.id]) : new Set(map.pairs.filter((pair) => pair.key === scope.key).flatMap((pair) => [pair.from, pair.to]));
  const shownTableEdges = data.tableEdges.filter((edge) => inScope(edge) && !collapsed(edge));
  const shownDatasets = data.datasets.filter((dataset) => {
    if (scopedSystems && !scopedSystems.has(dataset.sourceId)) return false; // never another system's tables
    if (scope.kind === 'system') return true;
    if (forced.has(dataset.assetId)) return true;
    const touching = data.tableEdges.filter((edge) => edge.from === dataset.assetId || edge.to === dataset.assetId);
    if (touching.some((edge) => inScope(edge) && !collapsed(edge))) return true;
    const ownSystem = !scopedSystems || scopedSystems.has(dataset.sourceId);
    // A table with no links at all (only a gap, or nothing yet) stays visible in its own system's view, never in a pair's.
    return !touching.length && ownSystem && scope.kind !== 'pair';
  });
  const shownKey = shownDatasets.map((dataset) => dataset.assetId).join(',');

  const layout = useMemo(() => {
    const lane = lanesOf(shownDatasets, shownTableEdges);
    const lanes = Math.max(0, ...lane.values()) + 1;
    const fieldsOf = new Map<string, LineageGraphData['fields']>();
    for (const field of data.fields) fieldsOf.set(field.datasetId, [...(fieldsOf.get(field.datasetId) ?? []), field]);
    for (const list of fieldsOf.values()) list.sort((a, b) => a.name.localeCompare(b.name));
    const nodes = new Map<string, { x: number; y: number; h: number; lane: number; group: string }>();
    const groups: Array<{ x: number; y: number; title: string; type: string }> = [];
    // "Same data in both" partners at one level are drawn side by side: the later system's tables get their own column
    // at that level, each level with its partner, joined by a straight undirected line (never "built from" each other).
    const byId = new Map(shownDatasets.map((dataset) => [dataset.assetId, dataset]));
    const partnerOf = new Map<string, string>();
    for (const edge of shownTableEdges) {
      if (!sameData(edge)) continue;
      const a = byId.get(edge.from); const b = byId.get(edge.to); if (!a || !b || a.sourceId === b.sourceId || lane.get(a.assetId) !== lane.get(b.assetId)) continue;
      const [first, second] = a.sourceName.localeCompare(b.sourceName) <= 0 ? [a, b] : [b, a];
      if (!partnerOf.has(second.assetId) && !partnerOf.has(first.assetId)) partnerOf.set(second.assetId, first.assetId);
    }
    const columns: Array<{ level: number; twin: boolean }> = [];
    let height = TOP;
    for (let index = 0; index < lanes; index++) {
      const column = columns.length; columns.push({ level: index, twin: false });
      let y = TOP + 8;
      const inLane = shownDatasets.filter((dataset) => lane.get(dataset.assetId) === index && !partnerOf.has(dataset.assetId)).sort((a, b) => a.sourceName.localeCompare(b.sourceName) || a.name.localeCompare(b.name));
      let group = '';
      for (const dataset of inLane) {
        const title = `${dataset.sourceName} · ${connectorLabel(dataset.connectorType)}`;
        if (title !== group) { group = title; groups.push({ x: LANE_X + column * LANE_W, y, title, type: dataset.connectorType }); y += 22; }
        const h = HEAD + (open[dataset.assetId] ? (fieldsOf.get(dataset.assetId)?.length ?? 0) * ROW + 8 : 0);
        nodes.set(dataset.assetId, { x: LANE_X + column * LANE_W, y, h, lane: index, group: title }); y += h + 14;
      }
      height = Math.max(height, y + 16);
      const twins = shownDatasets.filter((dataset) => lane.get(dataset.assetId) === index && partnerOf.has(dataset.assetId))
        .sort((a, b) => (nodes.get(partnerOf.get(a.assetId)!)?.y ?? 0) - (nodes.get(partnerOf.get(b.assetId)!)?.y ?? 0));
      if (twins.length) {
        const twinColumn = columns.length; columns.push({ level: index, twin: true });
        let floor = TOP + 8; const titled = new Set<string>();
        for (const dataset of twins) {
          const title = `${dataset.sourceName} · ${connectorLabel(dataset.connectorType)}`;
          const partner = nodes.get(partnerOf.get(dataset.assetId)!);
          let y = Math.max(floor, partner?.y ?? floor);
          if (!titled.has(title)) { titled.add(title); if (y - 22 < floor) y = floor + 22; groups.push({ x: LANE_X + twinColumn * LANE_W, y: y - 22, title, type: dataset.connectorType }); }
          const h = HEAD + (open[dataset.assetId] ? (fieldsOf.get(dataset.assetId)?.length ?? 0) * ROW + 8 : 0);
          nodes.set(dataset.assetId, { x: LANE_X + twinColumn * LANE_W, y, h, lane: index, group: title }); floor = y + h + 14;
        }
        height = Math.max(height, floor + 16);
      }
    }
    return { lane, lanes, columns, nodes, groups, fieldsOf, width: LANE_X + columns.length * LANE_W, height };
    // shownKey and the scope/expansion state decide which datasets and links are laid out.
  }, [data, open, shownKey, scope, expanded, off]);
  const fullLanes = useMemo(() => { const lane = lanesOf(data.datasets, data.tableEdges); return { lane, lanes: Math.max(0, ...lane.values()) + 1 }; }, [data]);

  const datasetById = new Map(data.datasets.map((dataset) => [dataset.assetId, dataset]));
  const fieldById = new Map(data.fields.map((field) => [field.assetId, field]));
  const gapsFor = (id: string) => data.gaps.filter((gap) => gap.assetId === id);
  const visible = (edge: Edge) => !off[edge.method];
  const tableEdges = shownTableEdges.filter(visible); const columnEdges = data.columnEdges.filter(visible);
  const columnClosure = column ? closure(column, columnEdges) : null;
  const tableClosure = !column && selected ? closure(selected, tableEdges) : null;
  const highlighted = columnClosure ? new Set([...columnClosure.nodes].map((id) => fieldById.get(id)?.datasetId).filter((id): id is string => Boolean(id))) : tableClosure?.nodes ?? null;
  const counts: Record<Filter, number> = { declared: 0, parsed: 0, observed: 0, inferred: 0, gap: data.gaps.length };
  for (const edge of data.tableEdges) counts[edge.method]++;
  const connectionCount = map.systems.length;
  // "Nothing reads this yet" is information, not a problem; a warehouse copy that nothing reads is expected and not counted.
  const copyTarget = new Set(data.tableEdges.filter((edge) => edge.probableCopy).map((edge) => edge.to));
  const notRead = (assetId: string) => !continuation?.has(assetId) && (fullLanes.lane.get(assetId) ?? 0) < fullLanes.lanes - 1 && !data.tableEdges.some((edge) => edge.from === assetId) && !copyTarget.has(assetId);
  const unused = data.datasets.filter((dataset) => notRead(dataset.assetId)).length;
  const strong = counts.declared + counts.parsed; const evidenceParts = [
    strong ? `${strong.toLocaleString('en-US')} declared or parsed` : '', counts.observed ? `${counts.observed.toLocaleString('en-US')} observed` : '', counts.inferred ? `${counts.inferred.toLocaleString('en-US')} inferred` : '',
  ].filter(Boolean);
  const rowY = (fieldId: string) => { const field = fieldById.get(fieldId)!; const node = layout.nodes.get(field.datasetId)!; const index = layout.fieldsOf.get(field.datasetId)!.findIndex((item) => item.assetId === fieldId); return node.y + HEAD + index * ROW + ROW / 2 + 2; };
  const label = (id: string) => { const field = fieldById.get(id); if (field) return `${datasetById.get(field.datasetId)?.name ?? ''}.${field.name}`; return datasetById.get(id)?.name ?? 'Unknown'; };
  const methodChip = (method: Filter) => <span className="lineage-method" style={{ color: EVIDENCE[method].color, background: `${EVIDENCE[method].color}1a` }}>{EVIDENCE[method].label}</span>;
  const chooseTable = (id: string) => { setColumn(null); setEdgeId(null); if (selected === id && open[id]) { setOpen({ ...open, [id]: false }); } else { setOpen({ ...open, [id]: true }); setSelected(id); } };
  const chooseColumn = (id: string) => {
    const reach = closure(id, columnEdges);
    const expand = { ...open }; for (const fieldId of reach.nodes) { const datasetId = fieldById.get(fieldId)?.datasetId; if (datasetId) expand[datasetId] = true; }
    setOpen(expand); setColumn(id); setSelected(null); setEdgeId(null); setScope({ kind: 'all' });
  };
  const clear = () => { setSelected(null); setColumn(null); setEdgeId(null); setFind(''); setQuery(''); };
  const firstGap = data.gaps.find((gap) => fieldById.has(gap.assetId)) ?? data.gaps[0];
  const deepest = [...data.fields].sort((a, b) => (layout.lane.get(b.datasetId) ?? 0) - (layout.lane.get(a.datasetId) ?? 0)).find((field) => data.columnEdges.some((edge) => edge.to === field.assetId));
  const edge = edgeId ? [...data.tableEdges, ...data.columnEdges].find((item) => item.relationshipId === edgeId) : undefined;

  const graph = <svg className="lgraph" width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} role="img" aria-label="Lineage graph of every table and view with evidence-backed links">
    <defs>{(Object.keys(EVIDENCE) as Filter[]).map((key) => <marker key={key} id={`lineage-arrow-${key}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10z" fill={EVIDENCE[key].color} /></marker>)}</defs>
    {layout.columns.map((column, index) => <text key={`lane-${index}`} className="lh" x={LANE_X + index * LANE_W} y={30}>{column.level === 0 ? 'Source tables' : `Built from level ${column.level}`}{column.twin ? ' · same data' : ''}</text>)}
    {layout.groups.map((group) => { const shown = fitText(group.title, LANE_W - 24 - connectorIconWidth(group.type, 'sm') - 6, HEADER_FONT); return <g key={`${group.x}-${group.y}`} className="lineage-group-head">{shown !== group.title && <title>{group.title}</title>}<ConnectorIcon type={group.type} size="sm" decorative x={group.x} y={group.y + 1} />
      {/* Cut to its lane after the icon (a long connection name never runs into the next lane's header); the group's title keeps the full name when it is cut. */}
      <text className="gh" x={group.x + connectorIconWidth(group.type, 'sm') + 6} y={group.y + 14} style={{ font: HEADER_FONT }}>{shown}</text></g>; })}
    {tableEdges.map((item) => {
      const a = layout.nodes.get(item.from); const b = layout.nodes.get(item.to); if (!a || !b) return null;
      const on = !tableClosure || tableClosure.edges.has(item); const style = EVIDENCE[item.method];
      const unknown = item.probableCopy?.direction === 'unknown';
      // Same level (a "same data in both" pair): an undirected arc in the lane's right-hand gutter, beside both boxes.
      // An undirected link is drawn left to right whatever its stored direction.
      const [p, q] = unknown && a.x > b.x ? [b, a] : [a, b];
      const path = p.x === q.x ? sameLevelPath(p.x, p.y + 15, q.y + 15) : lineageEdgePath(p.x, p.y + 15, q.x, q.y + 15);
      return <g key={item.relationshipId} className="ledge" role="button" tabIndex={0} data-probable-copy={item.probableCopy ? 'true' : undefined} aria-label={`${label(item.from)} ${unknown ? 'and' : 'to'} ${label(item.to)}, ${item.probableCopy ? `probable copy${unknown ? ', same data in both' : ''}` : style.label}`} onClick={() => { setEdgeId(item.relationshipId); setColumn(null); }} onKeyDown={(event) => { if (event.key === 'Enter') setEdgeId(item.relationshipId); }}>
        <path d={path} stroke="transparent" strokeWidth={12} fill="none" />
        <path d={path} fill="none" stroke={style.color} strokeDasharray={style.dash} strokeWidth={edgeId === item.relationshipId ? 3.5 : 1.6} opacity={columnClosure ? 0.08 : on ? 1 : 0.12} markerEnd={unknown ? undefined : `url(#lineage-arrow-${item.method})`} />
        {/* No label on the canvas (it would cover boxes and headings): it shows on hover and in the detail panel. */}
        <title>{`${label(item.from)} ${unknown ? '↔' : '→'} ${label(item.to)}: ${item.probableCopy ? `probable copy${unknown ? ', same data in both' : ''}` : style.label}`}</title>
      </g>;
    })}
    {columnEdges.map((item) => {
      const a = fieldById.get(item.from); const b = fieldById.get(item.to); if (!a || !b || !open[a.datasetId] || !open[b.datasetId] || !layout.nodes.has(a.datasetId) || !layout.nodes.has(b.datasetId)) return null;
      const from = layout.nodes.get(a.datasetId)!; const to = layout.nodes.get(b.datasetId)!; const on = !columnClosure || columnClosure.edges.has(item); const style = EVIDENCE[item.method];
      const flip = item.probableCopy?.direction === 'unknown' && from.x > to.x;
      const d = from.x === to.x ? sameLevelPath(from.x, rowY(item.from), rowY(item.to)) : flip ? lineageEdgePath(to.x, rowY(item.to), from.x, rowY(item.from)) : lineageEdgePath(from.x, rowY(item.from), to.x, rowY(item.to));
      return <path key={item.relationshipId} d={d} fill="none" stroke={style.color} strokeDasharray={style.dash} strokeWidth={columnClosure && on ? 2.4 : 1.1} opacity={columnClosure ? (on ? 1 : 0.08) : 0.55} markerEnd={item.probableCopy?.direction === 'unknown' ? undefined : `url(#lineage-arrow-${item.method})`}><title>{`${label(item.from)} → ${label(item.to)}: ${style.label}`}</title></path>;
    })}
    {shownDatasets.map((dataset) => {
      const node = layout.nodes.get(dataset.assetId)!; const on = !highlighted || highlighted.has(dataset.assetId); const match = Boolean(find) && dataset.name.toLowerCase().includes(find.toLowerCase());
      const gaps = off.gap ? [] : gapsFor(dataset.assetId); const columns = layout.fieldsOf.get(dataset.assetId) ?? [];
      const isUnused = notRead(dataset.assetId);
      const meta = continuation?.has(dataset.assetId) ? 'partial path ↗' : isUnused ? 'nothing reads this yet' : dataset.objectType === 'view' ? 'view' : dataset.connectorType === 'dbt' ? 'dbt model' : '';
      return <g key={dataset.assetId} className="lnode2" opacity={on || match ? 1 : 0.25}>
        {gaps.length > 0 && <path d={`M${node.x - 34} ${node.y + 15} H${node.x - 2}`} stroke={EVIDENCE.gap.color} strokeDasharray={EVIDENCE.gap.dash} strokeWidth={2} markerEnd="url(#lineage-arrow-gap)"><title>{gaps.map((gap) => gap.reason).join('; ')}</title></path>}
        <g role="button" tabIndex={0} aria-expanded={Boolean(open[dataset.assetId])} aria-label={`${dataset.name}, ${open[dataset.assetId] ? 'hide' : 'show'} columns${continuation?.has(dataset.assetId) ? ', partial path continues outside this collection' : ''}`} onClick={() => chooseTable(dataset.assetId)} onKeyDown={(event) => { if (event.key === 'Enter') chooseTable(dataset.assetId); }}>
          <rect x={node.x} y={node.y} width={NODE_W} height={node.h} rx={7} fill={dataset.objectType === 'view' ? '#EEF0FC' : dataset.connectorType === 'dbt' ? '#FEFCE8' : '#FFFFFF'} stroke={selected === dataset.assetId ? '#5A67D8' : match ? '#EA580C' : '#CBD5E1'} strokeWidth={selected === dataset.assetId || match ? 2.5 : 1} />
          {columns.length > 0 && <path d={open[dataset.assetId] ? `M${node.x + 9} ${node.y + 12} l4 5 l4 -5` : `M${node.x + 10} ${node.y + 10} l5 4 l-5 4`} fill="none" stroke="#64748B" strokeWidth={1.6} strokeLinecap="round" />}
          {/* The name is cut with an ellipsis before the type label ("dbt model", "view", "nothing reads this yet"), never under it. */}
          {/* The connector type's icon after the chevron; the name starts after it and is cut before the type label. */}
          <ConnectorIcon type={dataset.connectorType} size="sm" decorative x={node.x + 22} y={node.y + 6} />
          <text className="nl" x={node.x + 22 + connectorIconWidth(dataset.connectorType, 'sm') + 6} y={node.y + 19} style={{ font: NAME_FONT }}>{fitText(dataset.name, NODE_W - 22 - connectorIconWidth(dataset.connectorType, 'sm') - 6 - 8 - (meta ? textWidth(meta, META_FONT) + 10 : 0), NAME_FONT)}<title>{dataset.name}</title></text>
          {meta && <text className="nm" x={node.x + NODE_W - 8} y={node.y + 19} textAnchor="end" style={{ font: META_FONT, fill: '#64748B' }}>{meta}</text>}
        </g>
        {open[dataset.assetId] && columns.map((field, index) => {
          const y = node.y + HEAD + index * ROW + 2; const inPath = columnClosure?.nodes.has(field.assetId); const isSelected = column === field.assetId; const gap = !off.gap && gapsFor(field.assetId).length > 0;
          return <g key={field.assetId} className="lcol" role="button" tabIndex={0} aria-label={`Column ${dataset.name}.${field.name}`} onClick={(event) => { event.stopPropagation(); chooseColumn(field.assetId); }} onKeyDown={(event) => { if (event.key === 'Enter') chooseColumn(field.assetId); }}>
            <rect x={node.x + 6} y={y} width={NODE_W - 12} height={ROW - 2} rx={5} fill={isSelected ? '#C7D2FE' : inPath ? '#E0E7FF' : '#FFFFFF'} stroke={isSelected ? '#5A67D8' : gap ? '#B91C1C' : '#E2E8F0'} strokeDasharray={gap ? '2 3' : undefined} />
            <text className="cn" x={node.x + 14} y={y + 15}>{field.name}</text>
            <text className="ct" x={node.x + NODE_W - 12} y={y + 15} textAnchor="end" style={gap ? { fill: '#B91C1C' } : undefined}>{gap ? 'source missing' : continuation?.has(field.assetId) ? 'continues outside ↗' : shortType(field.dataType)}</text>
          </g>;
        })}
      </g>;
    })}
  </svg>;

  let detail: React.ReactNode = <article className="lineage-detail"><p className="muted">Click a table to open its columns and highlight everything upstream and downstream of it. Click a column to follow its path. Click a link to see its evidence.</p></article>;
  if (edge) {
    const isColumn = data.columnEdges.includes(edge);
    const copy = edge.probableCopy;
    const unknown = copy?.direction === 'unknown';
    detail = <article className="lineage-detail"><div className="lineage-detail-head"><h2>{label(edge.from)} {unknown ? '↔' : '→'} {label(edge.to)}</h2>{methodChip(edge.method)}{copy && <span className="lineage-method lineage-copy">Probable copy</span>}</div>
      <p>{edge.explanations.join(' ') || 'Recorded data flow.'}</p>
      {copy && <div className="lineage-copy-panel">
        <p className="muted">{copy.direction === 'operational_to_warehouse' ? 'Direction: from the operational database to the warehouse (the default).' : copy.direction === 'older_first' ? 'Direction: from the table created first, by catalog creation time.' : copy.direction === 'set_by_person' ? 'Direction: set by a person.' : 'Same data in both. Direction unknown: both sources are the same kind and their creation times cannot be compared, so no arrowhead is drawn.'} Found automatically from names, columns, types and row counts; inferred and not verified.</p>
        {props.onCopyAction && <div className="lineage-actions"><Button size="small" disabled={copyBusy} onClick={() => void copyAction(edge.relationshipId, 'flip')}>Flip direction</Button><Button size="small" disabled={copyBusy} onClick={() => void copyAction(edge.relationshipId, 'reject')}>Reject</Button></div>}
        {copyError && <p role="alert" className="error">{copyError}</p>}
      </div>}
      <dl className="lineage-kv"><dt>Evidence</dt><dd>{edge.methods.map((method) => EVIDENCE[method].label).join(', ')} · {edge.evidenceCount} evidence item{edge.evidenceCount === 1 ? '' : 's'}</dd>
        <dt>Approval status</dt><dd>{edge.reviewStatus === 'accepted' ? 'Accepted' : edge.reviewStatus === 'disputed' ? 'Disputed' : 'Unreviewed'}</dd>
        <dt>Verification</dt><dd>{edge.verification === 'run_verified' ? 'Verified by a run' : edge.verification === 'reconciled' ? 'Reconciled' : 'Not verified by a run yet'}</dd>
        <dt>Collected by</dt><dd>{edge.collectors.map((item) => item.replace(/-v\d+$/, '').replaceAll('-', ' ')).join(', ')}</dd></dl>
      {!isColumn && <Table caption="Columns on this link" headers={['From column', 'To column', 'How']} rows={data.columnEdges.filter((item) => fieldById.get(item.from)?.datasetId === edge.from && fieldById.get(item.to)?.datasetId === edge.to).map((item) => [<code key="f">{fieldById.get(item.from)!.name}</code>, <code key="t">{fieldById.get(item.to)!.name}</code>, item.transformation === 'derived' ? 'Computed' : 'Copied'])} />}
    </article>;
  } else if (column && columnClosure) {
    const field = fieldById.get(column)!; const dataset = datasetById.get(field.datasetId)!;
    const ordered = [...columnClosure.nodes].sort((a, b) => (layout.lane.get(fieldById.get(a)!.datasetId) ?? 0) - (layout.lane.get(fieldById.get(b)!.datasetId) ?? 0) || label(a).localeCompare(label(b)));
    const sources = ordered.filter((id) => !continuation?.has(id) && !columnEdges.some((item) => item.to === id && columnClosure.edges.has(item)));
    const gaps = ordered.flatMap((id) => gapsFor(id));
    detail = <article className="lineage-detail"><div className="lineage-detail-head"><div><p className="faint">Column flow · {dataset.sourceName}</p><h2><code>{dataset.name}.{field.name}</code></h2></div>
      <div className="lineage-actions"><Button size="small" onClick={() => props.onAsk(`Where does ${dataset.name}.${field.name} come from?`)}>Ask where it comes from</Button><Button size="small" onClick={() => props.onAsk(`What breaks if ${dataset.name}.${field.name} changes?`)}>Ask what depends on it</Button></div></div>
      <div className="lineage-impact">{impactPanel(column, `${dataset.name}.${field.name}`)}</div>
      <div className="lineage-stats"><div><b>{sources.length}</b><span>source columns</span></div><div><b>{ordered.length - 1}</b><span>columns on its path</span></div><div><b>{gaps.length}</b><span>missing links</span></div></div>
      <Table caption={ordered.some(id => continuation?.has(id)) ? 'Partial path · columns in this collection' : 'Every column on its path'} headers={['Connection', 'Column', '', 'How it gets its value']} rows={ordered.map((id) => {
        const inputs = columnEdges.filter((item) => item.to === id && columnClosure.edges.has(item));
        const role = id === column ? <Badge key="r">Selected</Badge> : columnClosure.up.has(id) ? <Badge key="r" tone="muted">Upstream</Badge> : <Badge key="r" tone="muted">Downstream</Badge>;
        return [datasetById.get(fieldById.get(id)!.datasetId)!.sourceName, <Button variant="ghost" size="small" key="c" className="lineage-link" onClick={() => chooseColumn(id)}><code>{label(id)}</code></Button>, role,
          <div key="h">{inputs.map((item) => <div key={item.relationshipId}>{methodChip(item.method)} <span className="muted">{item.transformation === 'derived' ? 'computed' : 'copied'} from <code>{label(item.from)}</code></span></div>)}{gapsFor(id).map((gap) => <div key={gap.gapId}>{methodChip('gap')} <span className="muted">{gap.reason}</span></div>)}{continuation?.has(id) && <div>Continues outside this collection ↗</div>}{!continuation?.has(id) && !inputs.length && !gapsFor(id).length && <span className="faint">Starts here</span>}</div>];
      })} />
      <p className="faint">Column lineage comes from parsed view SQL and dbt models. A link is drawn only when the SQL or the dbt project proves it; anything else is shown as missing.</p></article>;
  } else if (selected) {
    const dataset = datasetById.get(selected)!; const reach = closure(selected, tableEdges);
    const methods: Record<Filter, number> = { declared: 0, parsed: 0, observed: 0, inferred: 0, gap: 0 }; for (const item of reach.edges) methods[item.method]++;
    const total = reach.edges.size || 1; const gaps = gapsFor(selected);
    const columns = layout.fieldsOf.get(selected) ?? [];
    detail = <div className="lineage-detail-grid"><article className="lineage-detail"><div><p className="faint">{dataset.sourceName}</p><h2>{dataset.name}</h2>{[...reach.nodes].some(id => continuation?.has(id)) && <p>Partial path · continues outside this collection ↗</p>}</div>
      <div className="lineage-stats"><div><b>{[...reach.up].filter((id) => !continuation?.has(id) && !tableEdges.some((item) => item.to === id)).length}</b><span>starting points</span></div><div><b>{reach.nodes.size - 1}</b><span>objects on its paths</span></div><div><b>{reach.down.size}</b><span>objects affected by a change here</span></div></div>
      <div><p className="faint">How its links are known ({reach.edges.size} links)</p><div className="lineage-coverage">{(Object.keys(EVIDENCE) as Filter[]).map((key) => methods[key] ? <i key={key} style={{ width: `${(methods[key] / total) * 100}%`, background: EVIDENCE[key].color }} /> : null)}</div>
        <p className="lineage-legend">{(Object.keys(EVIDENCE) as Filter[]).filter((key) => methods[key]).map((key) => <span key={key}>{EVIDENCE[key].label} {methods[key]}</span>)}</p></div>
      <div><h3>Direct inputs</h3><ul className="lineage-inputs">{tableEdges.filter((item) => item.to === selected).map((item) => <li key={item.relationshipId}><b>{label(item.from)}</b> {methodChip(item.method)}<div className="faint">{item.explanations.join(' ')}</div></li>)}
        {gaps.map((gap) => <li key={gap.gapId}>{methodChip('gap')}<div className="faint">{gap.reason}</div></li>)}
        {!continuation?.has(selected) && !tableEdges.some((item) => item.to === selected) && !gaps.length && <li className="faint">Nothing upstream: this is where the data starts.</li>}</ul></div>
      <div className="lineage-actions"><Button size="small" onClick={() => props.onOpenDictionary(dataset.sourceId)}>Open in Dictionary</Button></div>
      <div className="lineage-impact">{impactPanel(selected, dataset.name)}</div></article>
      <article className="lineage-detail"><h2>Columns and where they come from</h2><Table caption={`Columns of ${dataset.name}`} headers={['Column', 'Type', 'Comes from']} rows={columns.map((field) => {
        const inputs = data.columnEdges.filter((item) => item.to === field.assetId);
        return [<Button variant="ghost" size="small" key="c" className="lineage-link" onClick={() => chooseColumn(field.assetId)}><code>{field.name}</code></Button>, field.dataType ?? '', <div key="s">{inputs.map((item) => <div key={item.relationshipId}>{methodChip(item.method)} <code>{label(item.from)}</code></div>)}{gapsFor(field.assetId).map((gap) => <div key={gap.gapId}>{methodChip('gap')} <span className="muted">{gap.reason}</span></div>)}{!inputs.length && !gapsFor(field.assetId).length && <span className="faint">Starts here</span>}</div>];
      })} /></article></div>;
  }

  const systemName = (id: string) => map.systems.find((system) => system.id === id)?.name ?? '';
  const grouped = scope.kind !== 'all' ? [] : [...bundles.entries()].filter(([, edges]) => edges.length >= GROUP_AT).map(([key, edges]) => {
    const counts: EvidenceCounts = { declared: 0, parsed: 0, observed: 0, inferred: 0, copy: 0 };
    for (const item of edges) counts[item.probableCopy ? 'copy' : item.method] += 1;
    const sameData = edges.every((item) => item.probableCopy?.direction === 'unknown');
    // Named in the direction of flow when every link runs one way; otherwise the two systems in name order.
    const sources = new Set(edges.map((item) => systemOf.get(item.from)));
    const oneWay = !sameData && sources.size === 1;
    const [a, b] = oneWay ? [systemOf.get(edges[0]!.from)!, systemOf.get(edges[0]!.to)!] : (key.split('|') as [string, string]).sort((x, y) => systemName(x).localeCompare(systemName(y)));
    return { key, a, b, edges, counts, sameData, oneWay };
  });
  const scopeLabel = scope.kind === 'all' ? '' : scope.kind === 'system' ? systemName(scope.id) : (() => { const pair = map.pairs.find((item) => item.key === scope.key); return pair ? `${systemName(pair.from)} ${pair.sameData ? 'and' : 'to'} ${systemName(pair.to)}` : ''; })();
  const chooseScope = (next: MapScope) => { setScope(next); setSelected(null); setEdgeId(null); };

  const summary = <>
    <div className="lineage-tiles"><div><b>{data.datasets.length}</b><span>tables and views</span></div><div><b>{connectionCount}</b><span>{connectionCount === 1 ? 'connection' : 'connections'}</span></div><div><b>{data.tableEdges.length.toLocaleString('en-US')}</b><span>{data.tableEdges.length === 1 ? 'link' : 'links'}{evidenceParts.length ? `: ${evidenceParts.join(', ')}` : ''}</span></div><div><b>{counts.inferred + counts.gap}</b><span>probable or missing links</span></div><div className="lineage-tile-neutral"><b>{unused.toLocaleString('en-US')}</b><span>nothing reads these yet</span></div></div>
    {map.systems.length > 0 && <SystemsMap systems={map.systems} pairs={map.pairs} scope={scope} partialConnections={partialConnections} onScope={chooseScope} />}
  </>;
  if (!data.datasets.length) return <div className="lineage-graph-page">
    {(continuation || map.systems.length > 0) && summary}
    <EmptyState title="No lineage to show yet" description="Profile a database with views, or add a dbt project, to see how data moves between tables." />
  </div>;

  return <div className="lineage-graph-page">
    {summary}
    <article className="lineage-canvas-card">
      {scopeLabel && <p className="lineage-scope" role="status">Showing {scopeLabel}: {shownDatasets.length.toLocaleString('en-US')} of {data.datasets.length.toLocaleString('en-US')} tables and views. <Button size="small" onClick={() => chooseScope({ kind: 'all' })}>Show everything</Button></p>}
      {grouped.length > 0 && <ul className="lineage-bundles" aria-label="Grouped links between connections">{grouped.map((bundle) => {
        const style = EVIDENCE_STYLE[weakest(bundle.counts)]; const open = Boolean(expanded[bundle.key]);
        return <li key={bundle.key}><Button size="small" className="lineage-bundle" aria-expanded={open} data-bundle={bundle.key} onClick={() => setExpanded({ ...expanded, [bundle.key]: !open })}>
          <i aria-hidden="true" style={{ borderTop: `3px ${style.dash ? 'dashed' : 'solid'} ${style.color}` }} />
          <span><b>{systemName(bundle.a)} {bundle.sameData ? '↔' : bundle.oneWay ? '→' : '–'} {systemName(bundle.b)}</b> · {countsLabel(bundle.counts)}{bundle.sameData ? ' · same data in both' : ''}</span>
          <span className="faint">{open ? 'Group these links' : `Show the ${bundle.edges.length.toLocaleString('en-US')} links`}</span></Button></li>;
      })}</ul>}
      <div className="lineage-toolbar"><div className="lineage-filters" role="group" aria-label="Evidence filters">{(Object.keys(EVIDENCE) as Filter[]).map((key) => <Button size="small" key={key} className={`lineage-filter${off[key] ? ' off' : ''}`} aria-pressed={!off[key]} onClick={() => setOff({ ...off, [key]: !off[key] })}><i style={{ borderTop: `3px ${EVIDENCE[key].dash ? (key === 'gap' ? 'dotted' : 'dashed') : 'solid'} ${EVIDENCE[key].color}` }} />{EVIDENCE[key].label} <span className="faint">{counts[key]}</span></Button>)}</div>
        <form className="lineage-find" onSubmit={(event) => { event.preventDefault(); setFind(query); const hit = query.trim() ? data.datasets.find((dataset) => dataset.name.toLowerCase().includes(query.trim().toLowerCase())) : undefined; if (hit) setScope({ kind: 'system', id: hit.sourceId }); }}><Input aria-label="Find a table" placeholder="Find a table or view" value={query} onChange={(event) => setQuery(event.target.value)} /><Button size="small" type="submit">Find</Button></form></div>
      <div className="lineage-toolbar"><div className="lineage-filters"><span className="faint">Try:</span>
        {deepest && <Button size="small" onClick={() => chooseColumn(deepest.assetId)}>Trace {label(deepest.assetId)}</Button>}
        {firstGap && <Button size="small" onClick={() => { const field = fieldById.get(firstGap.assetId); if (field) chooseColumn(firstGap.assetId); else chooseTable(firstGap.assetId); }}>Follow the gap at {label(firstGap.assetId)}</Button>}
        {(selected || column || edgeId || find) && <Button size="small" onClick={clear}>Clear</Button>}</div>
        <div className="lineage-filters"><Button size="small" onClick={() => setOpen(Object.fromEntries(data.datasets.map((dataset) => [dataset.assetId, true])))}>Show all columns</Button><Button size="small" onClick={() => setOpen({})}>Hide all columns</Button></div></div>
      <div className="lwrap">{graph}</div>
      <p className="faint">Click a table to open its columns; click a column to follow its path. Blue boxes are views, yellow boxes are dbt models. A red dotted arrow is a missing link: its source is not visible to any connected source.</p>
    </article>
    {detail}
  </div>;
}

type LineageAnswerData = { asset: string; direction: 'upstream' | 'downstream'; sourceName: string; steps: Array<{ from: string; to: string; method: Method; how: string; hop: number }>; gaps: Array<{ asset: string; reason: string }>; methods: Record<Filter, number> };

/** A lineage answer in chat: the flow end to end, how each link is known, the numbered steps and any missing links. */
export function LineageAnswer(props: { lineage: LineageAnswerData; onOpen: () => void }) {
  const { lineage } = props;
  const hops = Math.max(0, ...lineage.steps.map((step) => step.hop));
  const columns: string[][] = [[lineage.asset]];
  for (let hop = 1; hop <= hops; hop++) columns.push([...new Set(lineage.steps.filter((step) => step.hop === hop).map((step) => lineage.direction === 'upstream' ? step.from : step.to))].sort());
  if (lineage.direction === 'upstream') columns.reverse();
  const width = Math.max(1, columns.length) * 250; const height = Math.max(...columns.map((column) => column.length), 1) * 46 + 40;
  const position = new Map<string, { x: number; y: number }>();
  columns.forEach((column, index) => column.forEach((name, row) => { if (!position.has(name)) position.set(name, { x: 12 + index * 250, y: 20 + row * 46 }); }));
  return <div className="lineage-answer">
    {lineage.steps.length > 0 && <div className="lwrap"><svg className="flow" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Lineage of ${lineage.asset}: ${lineage.steps.length} links`}>
      <defs>{(Object.keys(EVIDENCE) as Filter[]).map((key) => <marker key={key} id={`answer-arrow-${key}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10z" fill={EVIDENCE[key].color} /></marker>)}</defs>
      {lineage.steps.map((step, index) => { const a = position.get(step.from); const b = position.get(step.to); if (!a || !b) return null; const style = EVIDENCE[step.method];
        return <path key={index} d={curve(a.x + 220, a.y + 14, b.x - 2, b.y + 14)} fill="none" stroke={style.color} strokeDasharray={style.dash} strokeWidth={1.8} markerEnd={`url(#answer-arrow-${step.method})`}><title>{step.how}</title></path>; })}
      {[...position.entries()].map(([name, point]) => <g key={name}><rect x={point.x} y={point.y} width={220} height={28} rx={6} fill={name === lineage.asset ? '#E0E7FF' : '#FFFFFF'} stroke={name === lineage.asset ? '#5A67D8' : '#CBD5E1'} /><text className="fc" x={point.x + 8} y={point.y + 18} style={{ fontSize: 11 }}>{name.length > 32 ? `${name.slice(0, 31)}…` : name}</text></g>)}
    </svg></div>}
    <p className="lineage-legend">{(Object.keys(EVIDENCE) as Filter[]).filter((key) => lineage.methods[key]).map((key) => <span key={key}><span className="lineage-method" style={{ color: EVIDENCE[key].color, background: `${EVIDENCE[key].color}1a` }}>{EVIDENCE[key].label}</span> {lineage.methods[key]}</span>)}</p>
    {lineage.steps.length > 0 && <details className="lineage-steps-wrap"><summary>Every step, in order ({lineage.steps.length} {lineage.steps.length === 1 ? 'link' : 'links'})</summary><ol className="lineage-steps">{lineage.steps.map((step, index) => <li key={index}><code>{step.to}</code> <span className="muted">← {step.how}</span></li>)}</ol></details>}
    {lineage.gaps.map((gap, index) => <p key={index} className="graph-gap"><span className="lineage-method" style={{ color: EVIDENCE.gap.color, background: `${EVIDENCE.gap.color}1a` }}>Missing</span> <code>{gap.asset}</code>: {gap.reason}</p>)}
    <div className="lineage-actions"><Button size="small" onClick={props.onOpen}>Open in Lineage</Button></div>
  </div>;
}

const IMPACT_KIND: Record<string, string> = { dataset: 'Tables and views', field: 'Columns', report: 'Reports', metric: 'Metrics' };
/** What a change to one object affects: downstream objects by kind (not the object itself, not systems), each report once,
 * and an honest note when a missing link means the impact may be wider. */
export function impactSummary(assetId: string, impact: Impact) {
  const reportIds = new Set(impact.reports.map((report) => report.asset_id));
  const downstream = impact.path.assets.filter((asset) => asset.asset_id !== assetId && asset.asset_type !== 'system' && !reportIds.has(asset.asset_id));
  const groups: Array<{ kind: string; label: string; assets: typeof downstream }> = [];
  for (const asset of downstream) {
    let group = groups.find((item) => item.kind === asset.asset_type);
    if (!group) { group = { kind: asset.asset_type, label: IMPACT_KIND[asset.asset_type] ?? asset.asset_type, assets: [] }; groups.push(group); }
    group.assets.push(asset);
  }
  const total = downstream.length + impact.reports.length;
  const gaps = impact.path.gaps;
  return {
    total, groups, reports: impact.reports,
    headline: total ? `${total.toLocaleString('en-US')} ${total === 1 ? 'object depends' : 'objects depend'} on it downstream.` : 'Nothing downstream depends on it in the connected sources.',
    gapNote: gaps.length ? `${gaps.length === 1 ? 'One link on this path is missing' : `${gaps.length} links on this path are missing`}, so the impact may be wider than shown.` : null,
    gapReasons: gaps.map((gap) => gap.reason).filter((reason): reason is string => Boolean(reason)),
  };
}

/** Everything downstream of one table or column, the reports that use it, and any missing link that could hide more. */
export function ImpactSummary(props: { name: string; assetId: string; impact: Impact }) {
  const summary = impactSummary(props.assetId, props.impact);
  return <section className="lineage-impact-result" aria-label={`Impact of a change to ${props.name}`}>
    <h3>If {props.name} changes</h3>
    <p>{summary.headline}</p>
    {summary.groups.map((group) => <div key={group.kind}><p className="faint">{group.label} ({group.assets.length})</p><ul>{group.assets.map((asset) => <li key={asset.asset_id}><code>{asset.qualified_name}</code>{!asset.active && <Badge tone="muted">No longer active</Badge>}</li>)}</ul></div>)}
    {summary.reports.length > 0 && <div><p className="faint">Reports ({summary.reports.length})</p><ul>{summary.reports.map((report) => <li key={report.asset_id}><b>{report.name}</b>{report.tool && <span className="faint"> · {connectorLabel(report.tool)}</span>}{report.safe_path && /^https?:\/\//i.test(report.safe_path) && <> <a href={report.safe_path} target="_blank" rel="noreferrer" aria-label={`Open ${report.name}`}>Open ↗</a></>}</li>)}</ul></div>}
    {summary.gapNote && <p className="graph-gap">{summary.gapNote}{summary.gapReasons.map((reason, index) => <span key={index} className="faint"> {reason}</span>)}</p>}
  </section>;
}

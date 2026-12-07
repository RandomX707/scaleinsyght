import { objectCountLabel } from './er-block-label.js';
import { createPortal } from 'react-dom';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, Input } from '@scaleinsyght/ui';
import { boxEdge, ER_BOX, fitView, layoutOverview } from './er-overview-layout.js';
import './er-full.css';

/**
 * The full-screen ER view (2 Dec 2026): the whole source at once, each table a compact box with its name, relationships
 * as lines. Pan and zoom (wheel, drag, buttons, keys), Fit all, search to jump to a table, and click a table to see its
 * columns and keys with its relationships and joined tables highlighted and the rest dimmed. Evidence colours and the
 * labelling of probable relationships are the ER explorer's: declared solid green, inferred dashed amber with its
 * confidence, possible dotted grey "Low confidence".
 */
type Overview = { tables: Array<{ name: string; objectType: 'table' | 'view'; columns: number }>;
  links: Array<{ id: string; fromTable: string; toTable: string; fromColumn: string; toColumn: string; evidence: string; confidence: number | null; lowConfidence: boolean; explanation: string | null }>;
  builtOn?: Array<{ view: string; table: string; evidence: 'parsed' | 'declared' }> };
type Detail = { columns: Array<{ name: string; label: string | null; dataType: string | null; key: boolean }> };
type View = { x: number; y: number; k: number };
const ZOOM = { min: 0.05, max: 2.5, step: 1.25 };
const EXPANDED = { width: 280, header: 30, row: 20, shown: 14, more: 20, pad: 8 };

const shortName = (name: string) => name.split('.').at(-1) ?? name;
const fieldName = (name: string) => name.split('.').at(-1) ?? name;
const kindOf = (link: Overview['links'][number]) => link.lowConfidence ? 'possible' : link.evidence === 'inferred' ? 'inferred' : link.evidence === 'observed' ? 'observed' : 'declared';
const labelOf = (link: Overview['links'][number]) => kindOf(link) === 'possible' ? `Low confidence · ${link.confidence ?? 0}` : kindOf(link) === 'inferred' ? `${link.confidence ?? 0} confidence` : null;

export function ErFullScreen(props: { connectionId: string; title: ReactNode; request: <T>(url: string) => Promise<T>; onClose: () => void; possible: boolean; onPossible: (value: boolean) => void }) {
  const [data, setData] = useState<Overview | null>(null); const [error, setError] = useState('');
  const [selected, setSelected] = useState<string | null>(null); const [detail, setDetail] = useState<{ name: string; detail: Detail | null } | null>(null);
  const [query, setQuery] = useState(''); const [view, setView] = useState<View | null>(null);
  const viewport = useRef<HTMLDivElement>(null); const [size, setSize] = useState({ width: 0, height: 0 });
  const drag = useRef<{ x: number; y: number; moved: boolean; view: View } | null>(null);
  // Whether the view is still the automatic fit: until the person moves or zooms it, a change in the canvas size refits it.
  const autoFit = useRef(true);
  const { request, connectionId, possible } = props;

  useEffect(() => { let live = true; setData(null); setError(''); autoFit.current = true;
    void request<Overview>(`/api/connections/${encodeURIComponent(connectionId)}/er/overview${possible ? '?possible=true' : ''}`)
      .then((result) => { if (live) setData(result); }).catch((reason) => { if (live) setError(reason instanceof Error ? reason.message : 'The diagram could not be loaded.'); });
    return () => { live = false; }; }, [request, connectionId, possible]);
  // Views are hidden until "Show views" (7 Dec 2026: test_emr has a view over every table, doubling the diagram); the
  // header counts tables and views separately either way.
  const [showViews, setShowViews] = useState(false);
  // Optional: a thin line from each view to the tables it reads, from parsed lineage (data flow, not a key).
  const [showBuiltOn, setShowBuiltOn] = useState(false);
  const shown = useMemo(() => { if (!data || showViews) return data;
    const tables = data.tables.filter((table) => table.objectType !== 'view'); const names = new Set(tables.map((table) => table.name));
    return { ...data, tables, links: data.links.filter((link) => names.has(link.fromTable) && names.has(link.toTable)) }; }, [data, showViews]);
  const layout = useMemo(() => shown ? layoutOverview(shown.tables, shown.links) : null, [shown]);
  const byName = useMemo(() => new Map(layout?.tables.map((table) => [table.name, table]) ?? []), [layout]);
  const objectType = useMemo(() => new Map(data?.tables.map((table) => [table.name, table]) ?? []), [data]);
  // Short names where they are unique; schema.table where two tables share one.
  const display = useMemo(() => { const counts = new Map<string, number>(); for (const table of data?.tables ?? []) counts.set(shortName(table.name), (counts.get(shortName(table.name)) ?? 0) + 1);
    return (name: string) => (counts.get(shortName(name)) ?? 0) > 1 ? name.split('.').slice(-2).join('.') : shortName(name); }, [data]);

  useLayoutEffect(() => { const element = viewport.current; if (!element) return;
    const observer = new ResizeObserver(() => setSize({ width: element.clientWidth, height: element.clientHeight })); observer.observe(element);
    setSize({ width: element.clientWidth, height: element.clientHeight }); return () => observer.disconnect(); }, []);
  // Fit all never enlarges past 100%: a small source opens at its natural size, centred.
  const fit = useCallback(() => { autoFit.current = true; if (layout && size.width) setView(fitView(layout, size, 24, { min: ZOOM.min, max: 1 })); }, [layout, size]);
  // Opens fitted so the whole diagram is visible; refits when the data changes (for example "Show possible") and, until
  // the person moves or zooms it, when the canvas changes size (CI on #141: the header wrapped after the fit, the canvas
  // got shorter and the bottom tables sat outside it).
  useEffect(() => { if (autoFit.current) fit(); }, [fit]);

  useEffect(() => { if (!selected) { setDetail(null); return; } let live = true; setDetail({ name: selected, detail: null });
    void request<Detail>(`/api/connections/${encodeURIComponent(connectionId)}/dictionary/object?name=${encodeURIComponent(selected)}`)
      .then((result) => { if (live) setDetail({ name: selected, detail: result }); }).catch(() => { if (live) setDetail({ name: selected, detail: { columns: [] } }); });
    return () => { live = false; }; }, [request, connectionId, selected]);

  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => { autoFit.current = false; setView((current) => { if (!current) return current;
    const k = Math.min(ZOOM.max, Math.max(ZOOM.min, current.k * factor)); const px = cx ?? size.width / 2; const py = cy ?? size.height / 2;
    return { k, x: px - (px - current.x) * (k / current.k), y: py - (py - current.y) * (k / current.k) }; }); }, [size]);
  const pan = (dx: number, dy: number) => { autoFit.current = false; setView((current) => current && { ...current, x: current.x + dx, y: current.y + dy }); };
  const centreOn = useCallback((name: string) => { const table = byName.get(name); if (!table) return;
    autoFit.current = false; setView((current) => { const k = Math.max(current?.k ?? 1, 1); return { k, x: size.width / 2 - (table.x + EXPANDED.width / 2) * k, y: size.height / 2 - (table.y + 120) * k }; }); }, [byName, size]);
  const choose = (name: string) => setSelected((current) => current === name ? null : name);

  // Wheel zooms around the pointer; the listener is passive: false so the page itself never scrolls.
  useEffect(() => { const element = viewport.current; if (!element) return;
    const onWheel = (event: WheelEvent) => { event.preventDefault(); const box = element.getBoundingClientRect(); zoomAt(Math.exp(-event.deltaY * 0.0015), event.clientX - box.left, event.clientY - box.top); };
    element.addEventListener('wheel', onWheel, { passive: false }); return () => element.removeEventListener('wheel', onWheel); }, [zoomAt]);
  useEffect(() => { const onKey = (event: KeyboardEvent) => { if (event.key !== 'Escape') return; if (selected) { event.preventDefault(); setSelected(null); } else props.onClose(); };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey); }, [selected, props]);

  const related = useMemo(() => { if (!selected || !data) return null; const links = data.links.filter((link) => link.fromTable === selected || link.toTable === selected);
    return { links: new Set(links.map((link) => link.id)), tables: new Set([selected, ...links.flatMap((link) => [link.fromTable, link.toTable])]) }; }, [selected, data]);
  const matches = useMemo(() => { const term = query.trim().toLowerCase(); if (!term || !data) return [];
    return (shown?.tables ?? []).filter((table) => table.name.toLowerCase().includes(term)).sort((a, b) => Number(!shortName(a.name).toLowerCase().startsWith(term)) - Number(!shortName(b.name).toLowerCase().startsWith(term)) || a.name.localeCompare(b.name)).slice(0, 12); }, [query, data, shown]);
  const [active, setActive] = useState(0); useEffect(() => setActive(0), [query]);
  function jump(name: string) { setQuery(''); setSelected(name); centreOn(name); }

  const expandedHeight = (name: string) => { const columns = detail?.name === name && detail.detail ? detail.detail.columns.length : 0;
    return EXPANDED.header + EXPANDED.pad * 2 + Math.max(1, Math.min(columns, EXPANDED.shown)) * EXPANDED.row + (columns > EXPANDED.shown ? EXPANDED.more : 0); };
  const boxOf = (name: string) => { const table = byName.get(name)!; return name === selected ? { x: table.x, y: table.y, width: EXPANDED.width, height: expandedHeight(name) } : { x: table.x, y: table.y, width: ER_BOX.width, height: ER_BOX.height }; };
  const linked = useMemo(() => new Set(shown?.links.flatMap((link) => [link.fromColumn, link.toColumn]) ?? []), [shown]);
  const showLabels = (view?.k ?? 0) >= 1.2;
  const tablesCount = data?.tables.filter((table) => table.objectType !== 'view').length ?? 0; const viewsCount = (data?.tables.length ?? 0) - tablesCount;
  const linkCount = shown?.links.length ?? 0;

  // A portal on document.body: the view covers the whole window, clear of the page's own layout and styles.
  return createPortal(<div className="er-full" role="dialog" aria-modal="true" aria-label="ER diagram">
    <header className="er-full-header">
      <div className="er-full-title"><h2>ER diagram</h2>{props.title}<p>{tablesCount.toLocaleString('en-US')} {tablesCount === 1 ? 'table' : 'tables'}{viewsCount ? ` · ${viewsCount.toLocaleString('en-US')} ${viewsCount === 1 ? 'view' : 'views'}${showViews ? '' : ' (hidden)'}` : ''} · {linkCount.toLocaleString('en-US')} {linkCount === 1 ? 'relationship' : 'relationships'}{layout?.unlinked ? ` · ${layout.unlinked.count.toLocaleString('en-US')} with none` : ''}</p></div>
      <div className="er-full-search">
        <Input type="search" role="combobox" aria-label="Find a table" aria-expanded={matches.length > 0} aria-controls="er-full-matches" aria-activedescendant={matches[active] ? `er-full-match-${active}` : undefined} placeholder="Find a table" value={query}
          onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (!matches.length) return;
            if (event.key === 'ArrowDown') { event.preventDefault(); setActive((value) => Math.min(matches.length - 1, value + 1)); }
            else if (event.key === 'ArrowUp') { event.preventDefault(); setActive((value) => Math.max(0, value - 1)); }
            else if (event.key === 'Enter') { event.preventDefault(); jump(matches[active]!.name); }
            else if (event.key === 'Escape') { event.stopPropagation(); event.nativeEvent.stopImmediatePropagation(); setQuery(''); } }}/>
        {matches.length > 0 && <ul id="er-full-matches" role="listbox" aria-label="Matching tables">{matches.map((match, index) => <li key={match.name} id={`er-full-match-${index}`} role="option" aria-selected={index === active}
          onMouseDown={(event) => { event.preventDefault(); jump(match.name); }}><span>{display(match.name)}</span><small>{match.name}</small></li>)}</ul>}
      </div>
      <div className="er-full-tools" role="group" aria-label="Zoom">
        <Button size="small" aria-label="Zoom out" onClick={() => zoomAt(1 / ZOOM.step)}>−</Button>
        <span className="er-full-zoom" aria-live="polite">{Math.round((view?.k ?? 1) * 100)}%</span>
        <Button size="small" aria-label="Zoom in" onClick={() => zoomAt(ZOOM.step)}>+</Button>
        <Button size="small" onClick={fit}>Fit all</Button>
      </div>
      {viewsCount > 0 && <label className="er-possible-toggle"><Input type="checkbox" checked={showViews} onChange={(event) => { autoFit.current = true; setShowViews(event.target.checked); }}/>Show views</label>}
      {showViews && (data?.builtOn?.length ?? 0) > 0 && <label className="er-possible-toggle"><Input type="checkbox" checked={showBuiltOn} onChange={(event) => setShowBuiltOn(event.target.checked)}/>Show what views are built on</label>}
      <label className="er-possible-toggle"><Input type="checkbox" checked={props.possible} onChange={(event) => props.onPossible(event.target.checked)}/>Show possible relationships</label>
      <Button size="small" variant="primary" onClick={props.onClose}>Close</Button>
    </header>
    {error && <p className="error" role="alert">{error}</p>}
    <div ref={viewport} className="er-full-canvas" tabIndex={0}
      aria-label="Diagram. Drag or use the arrow keys to move, plus and minus to zoom, 0 to fit all, Escape to close the table or the view."
      onKeyDown={(event) => { if (event.target !== event.currentTarget) return; const step = 80;
        if (event.key === '+' || event.key === '=') zoomAt(ZOOM.step); else if (event.key === '-' || event.key === '_') zoomAt(1 / ZOOM.step); else if (event.key === '0') fit();
        else if (event.key === 'ArrowLeft') pan(step, 0); else if (event.key === 'ArrowRight') pan(-step, 0); else if (event.key === 'ArrowUp') pan(0, step); else if (event.key === 'ArrowDown') pan(0, -step); else return;
        event.preventDefault(); }}
      onPointerDown={(event) => { if (event.button !== 0 || !view) return; drag.current = { x: event.clientX, y: event.clientY, moved: false, view }; }}
      onPointerMove={(event) => { const start = drag.current; if (!start) return; const dx = event.clientX - start.x; const dy = event.clientY - start.y;
        if (!start.moved && Math.hypot(dx, dy) < 4) return; if (!start.moved) { start.moved = true; event.currentTarget.setPointerCapture(event.pointerId); }
        autoFit.current = false; setView({ ...start.view, x: start.view.x + dx, y: start.view.y + dy }); }}
      onPointerUp={(event) => { const start = drag.current; drag.current = null; if (start?.moved) { event.currentTarget.releasePointerCapture(event.pointerId); return; }
        // A click on empty canvas (not on a table) closes the open table.
        if (!(event.target as Element).closest('.er-full-table')) setSelected(null); }}>
      {!data && !error && <p role="status" className="er-full-loading">Loading the diagram…</p>}
      {layout && view && <svg width={size.width} height={size.height} role="img" aria-label={`ER diagram with ${(shown?.tables.length ?? 0)} ${showViews ? 'tables and views' : 'tables'} and ${linkCount} relationships`}>
        <defs><marker id="er-full-arrow" markerUnits="userSpaceOnUse" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto"><path d="M0,0 L9,4.5 L0,9 z"/></marker></defs>
        <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
          {layout.connected && layout.unlinked && <text className="er-full-block" x={layout.connected.x} y={layout.connected.y - 12}>Tables with relationships</text>}
          {layout.unlinked && <text className="er-full-block" x={layout.unlinked.x} y={layout.unlinked.y - 12}>No relationships · {objectCountLabel(layout.tables.filter((table) => table.group === -1).map((table) => objectType.get(table.name)?.objectType ?? 'table'))}</text>}
          {showViews && showBuiltOn && <g className="er-full-builton">{(data!.builtOn ?? []).map((edge) => {
            if (!byName.has(edge.view) || !byName.has(edge.table)) return null;
            const a = boxOf(edge.table); const b = boxOf(edge.view);
            const [ax, ay, bx, by] = [a.x + a.width / 2, a.y + a.height / 2, b.x + b.width / 2, b.y + b.height / 2];
            const [sx, sy] = boxEdge(ax, ay, a.width / 2, a.height / 2, bx, by); const [tx, ty] = boxEdge(bx, by, b.width / 2, b.height / 2, ax, ay);
            return <g key={`${edge.view}<${edge.table}`} className={`er-builton er-builton--${edge.evidence}`}><path d={`M${sx},${sy} L${tx},${ty}`}/>
              <title>{`${display(edge.view)} is built on ${display(edge.table)} · ${edge.evidence} lineage (data flow, not a key relationship)`}</title></g>;
          })}</g>}
          <g className={`er-full-links${related ? ' has-focus' : ''}`}>{data!.links.map((link) => {
            if (!byName.has(link.fromTable) || !byName.has(link.toTable)) return null;
            const a = boxOf(link.fromTable); const b = boxOf(link.toTable); const kind = kindOf(link); const on = related?.links.has(link.id) ?? false;
            const [ax, ay, bx, by] = [a.x + a.width / 2, a.y + a.height / 2, b.x + b.width / 2, b.y + b.height / 2];
            const d = link.fromTable === link.toTable ? `M${a.x + a.width},${a.y + 8} c40,0 40,${a.height - 16} 0,${a.height - 16}`
              : (() => { const [sx, sy] = boxEdge(ax, ay, a.width / 2, a.height / 2, bx, by); const [tx, ty] = boxEdge(bx, by, b.width / 2, b.height / 2, ax, ay); return `M${sx},${sy} L${tx},${ty}`; })();
            const label = labelOf(link);
            return <g key={link.id} className={`er-link er-link--${kind}${on ? ' is-on' : ''}`}><path d={d} markerEnd="url(#er-full-arrow)"/>
              {label && (on || showLabels) && <text x={(ax + bx) / 2 + 4} y={(ay + by) / 2 - 4}>{label}</text>}
              <title>{`${fieldName(link.fromColumn)} (${display(link.fromTable)}) to ${fieldName(link.toColumn)} (${display(link.toTable)}) · ${link.evidence}${link.confidence === null ? '' : ` · ${link.confidence}`} · ${link.explanation ?? 'Declared by the source schema'}`}</title></g>;
          })}</g>
          {layout.tables.filter((table) => table.name !== selected).map((table) => <TableBox key={table.name} name={table.name} label={display(table.name)} x={table.x} y={table.y} links={table.links}
            view={objectType.get(table.name)?.objectType === 'view'} state={related ? related.tables.has(table.name) ? 'related' : 'dim' : 'plain'} onChoose={choose}/>)}
          {selected && byName.get(selected) && (() => { const table = byName.get(selected)!; const columns = detail?.detail?.columns ?? [];
            const ordered = [...columns].sort((a, b) => Number(b.key) - Number(a.key) || Number(linked.has(b.name)) - Number(linked.has(a.name)));
            return <g className="er-full-table is-open" transform={`translate(${table.x},${table.y})`} role="button" tabIndex={0} aria-expanded="true" aria-label={`${selected}, ${table.links} ${table.links === 1 ? 'relationship' : 'relationships'}. Press Enter to close`}
              onClick={() => choose(selected)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(selected); } }}>
              <rect width={EXPANDED.width} height={expandedHeight(selected)} rx="8"/><rect className="er-full-head" width={EXPANDED.width} height={EXPANDED.header} rx="8"/>
              <text className="er-full-name" x="10" y="20">{display(selected)}{objectType.get(selected)?.objectType === 'view' ? ' · view' : ''}</text>
              {!detail?.detail ? <text className="er-full-column" x="10" y={EXPANDED.header + EXPANDED.pad + 14}>Loading columns…</text>
                : !columns.length ? <text className="er-full-column" x="10" y={EXPANDED.header + EXPANDED.pad + 14}>No columns recorded</text>
                : ordered.slice(0, EXPANDED.shown).map((column, index) => <g key={column.name} transform={`translate(10,${EXPANDED.header + EXPANDED.pad + index * EXPANDED.row})`}>
                  <text className={`er-full-column${column.key ? ' is-key' : ''}`} y="14">{column.key ? 'Key ' : linked.has(column.name) ? 'Link ' : ''}{column.label ?? fieldName(column.name)}</text>
                  <text className="er-full-type" x={EXPANDED.width - 20} y="14" textAnchor="end">{column.dataType ?? ''}</text></g>)}
              {columns.length > EXPANDED.shown && <text className="er-full-type" x="10" y={expandedHeight(selected) - EXPANDED.pad - 4}>+{columns.length - EXPANDED.shown} more columns</text>}
            </g>; })()}
        </g>
      </svg>}
    </div>
    <footer className="er-legend er-full-legend">{showViews && showBuiltOn && <span><i className="er-legend-builton"/>Built on · lineage, not a key</span>}<span><i className="er-legend-declared"/>Declared</span><span><i className="er-legend-inferred"/>Inferred · confidence shown when a table is open or zoomed in</span>{props.possible && <span><i className="er-legend-possible"/>Possible · low confidence, not used in answers</span>}<span>Click a table to see its columns and keys; Escape to close it.</span></footer>
  </div>, document.body);
}

function TableBox(props: { name: string; label: string; x: number; y: number; links: number; view: boolean; state: 'plain' | 'related' | 'dim'; onChoose: (name: string) => void }) {
  const text = props.label.length > 22 ? `${props.label.slice(0, 21)}…` : props.label;
  return <g className={`er-full-table is-${props.state}${props.view ? ' is-view' : ''}`} transform={`translate(${props.x},${props.y})`} role="button" tabIndex={0} aria-expanded="false"
    aria-label={`${props.name}${props.view ? ', view' : ''}, ${props.links} ${props.links === 1 ? 'relationship' : 'relationships'}`}
    onClick={() => props.onChoose(props.name)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); props.onChoose(props.name); } }}>
    <rect width={ER_BOX.width} height={ER_BOX.height} rx="6"/><text x="10" y="18">{text}</text><title>{props.name}</title></g>;
}

import React, { useEffect, useRef, useState } from 'react';
import { ConnectorIcon, Logo } from '@scaleinsyght/ui';

/**
 * Decision 90 (7 Dec 2026): the login page's left column and its decorative orbit. Frontend only: no library, no
 * external request (logos and fonts are bundled). The orbit is aria-hidden; every motion stops under
 * prefers-reduced-motion and shows the finished state.
 */
const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
const STEP_ICON: Record<string, React.ReactNode> = {
  Connect: <path d="M8 3v4M16 3v4M6 7h12v4a6 6 0 0 1-12 0zM12 17v4" {...stroke}/>,
  Profile: <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" {...stroke}/>,
  'Map lineage': <><circle cx="5" cy="6" r="2" {...stroke}/><circle cx="19" cy="6" r="2" {...stroke}/><circle cx="12" cy="18" r="2" {...stroke}/><path d="M7 6h10M6 8l5 8M18 8l-5 8" {...stroke}/></>,
  Ask: <path d="M4 5h16v11H9l-5 4z" {...stroke}/>,
  Verify: <path d="M5 12.5l4.5 4.5L19 7" {...stroke}/>,
};

export function LoginIntro() {
  return <section className="login-intro" aria-label="Scale Insyght">
    <p className="login-eyebrow"><Logo /><span>Scale Data Hub</span></p>
    <h2 className="login-wordmark"><span>Scale</span><span>Insyght</span></h2>
    <p className="login-sentence">Connect your sources. Agents profile them, map how data flows between them, and answer questions with the evidence.</p>
    <ul className="login-steps" aria-label="How it works">{Object.entries(STEP_ICON).map(([label, icon]) =>
      <li key={label}><svg viewBox="0 0 24 24" aria-hidden="true">{icon}</svg>{label}</li>)}</ul>
    <ul className="login-pills">{['One agent per connection', 'Lineage across every system', 'Read-only, always. Your data never trains a model'].map((text) =>
      <li key={text}>{text}</li>)}</ul>
  </section>;
}

/** Six connectors around the orchestrator; each line drawn in a fixed evidence style. */
const TILES: Array<{ type: string; evidence: 'declared' | 'parsed' | 'inferred' }> = [
  { type: 'postgres', evidence: 'declared' }, { type: 'snowflake', evidence: 'inferred' }, { type: 'databricks', evidence: 'parsed' },
  { type: 'power_bi', evidence: 'declared' }, { type: 'dbt', evidence: 'parsed' }, { type: 'sql_server', evidence: 'inferred' },
];
const RADIUS = 186; const CENTRE = 240;

/** The stage is drawn at 480 units and scaled to its column (7 Dec 2026 spacing pass): it never overflows the column.
 * From 8 Dec 2026 it also grows with a wider column (up to 1.5x), so larger screens show a larger orbit. */
function useFit(size: number) {
  const ref = useRef<HTMLDivElement>(null); const [scale, setScale] = useState(1);
  useEffect(() => {
    const element = ref.current; if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => { const width = entry?.contentRect.width ?? size; setScale(Math.min(1.5, width / size)); });
    observer.observe(element); return () => observer.disconnect();
  }, [size]);
  return { ref, scale };
}

export function LoginOrbit() {
  const { ref, scale } = useFit(480);
  // The floating cards and the mode chips sit in the column's flow, above and below the orbit, so nothing crosses the
  // tiles' path as it turns and nothing leaves the column.
  return <div className="login-orbit" aria-hidden="true">
    <div className="orbit-card orbit-card--nightly"><p className="orbit-card-eyebrow"><i/>Nightly profile<span>Done</span></p>
      <p><b>3 tables changed, 1 new schema</b></p><small>Sent to the Approval matrix</small></div>
    <div className="orbit-fit" ref={ref} style={{ height: 480 * scale }}>
      <div className="orbit-stage" style={{ transform: `scale(${scale})`, '--orbit-scale': scale } as React.CSSProperties}>
        <div className="orbit-ring">
          <svg className="orbit-lines" viewBox="0 0 480 480" width="480" height="480">
            <circle cx={CENTRE} cy={CENTRE} r={RADIUS} className="orbit-path"/>
            {TILES.map((tile, index) => { const angle = (index / TILES.length) * 2 * Math.PI - Math.PI / 2;
              const x = CENTRE + RADIUS * Math.cos(angle); const y = CENTRE + RADIUS * Math.sin(angle);
              const hx = CENTRE + 66 * Math.cos(angle); const hy = CENTRE + 66 * Math.sin(angle);
              return <g key={tile.type}><line x1={x} y1={y} x2={hx} y2={hy} className={`orbit-line orbit-line--${tile.evidence}`}/>
                <line x1={x} y1={y} x2={hx} y2={hy} className="orbit-flow"/></g>; })}
          </svg>
          {TILES.map((tile, index) => { const angle = (index / TILES.length) * 360 - 90;
            return <div key={tile.type} className="orbit-slot" style={{ transform: `rotate(${angle}deg) translate(${RADIUS}px) rotate(${-angle}deg)` }}>
              <div className="orbit-tile"><ConnectorIcon type={tile.type} size="md" decorative /><span className="orbit-tick">✓</span></div></div>; })}
        </div>
        <div className="orbit-hub"><Logo /><strong>Orchestrator</strong><small>metadata graph</small></div>
      </div>
    </div>
    <div className="orbit-modes"><span className="orbit-chip orbit-chip--profiler"><i/>Profiler mode</span><span className="orbit-chip orbit-chip--analytic"><i/>Analytic mode</span></div>
    <div className="orbit-card orbit-card--answer"><p className="orbit-card-eyebrow orbit-card-eyebrow--answer">Answer · 2 sources</p>
      <p>Orders by region: <b>North 412</b>, South 286, West 174</p><span className="orbit-badge orbit-badge--good">Evidence-backed</span><span className="orbit-badge">SQL and lineage shown</span></div>
    <ul className="orbit-legend"><li><i className="legend-declared"/>Declared</li><li><i className="legend-parsed"/>Parsed</li><li><i className="legend-inferred"/>Inferred</li><li><i className="legend-agent"/>Agent per connection</li></ul>
  </div>;
}

import React from 'react';
// Vendor logos, bundled (no runtime fetch). Sources and dates: decision 82 and the comment at the top of each file.
import databricksLogo from './logos/databricks.svg';
import dbtLogo from './logos/dbt.svg';
import excelLogo from './logos/excel.svg';
import postgresLogo from './logos/postgresql.svg';
import powerBiLogo from './logos/power-bi.svg';
import snowflakeLogo from './logos/snowflake.svg';
import sqlServerLogo from './logos/sql-server.svg';
import tableauLogo from './logos/tableau.svg';

/**
 * Connector identity (decision 82). One central mapping from the canonical connector type (never the connection's
 * own name) to its label, short label, category and logo file. Supported types show the vendor's logo; types without
 * one (lake, crm, unknown) keep a neutral icon: one shape per category plus a short type label, in neutral ink, so it
 * is never confused with the fixed lineage evidence colours. The type's name is always shown next to the logo or is
 * its accessible name, so colour is never the only signal.
 */
export type ConnectorCategory = 'database' | 'warehouse' | 'spreadsheet' | 'transformation' | 'bi' | 'application' | 'unknown';
export type ConnectorIdentity = { label: string; short: string; category: ConnectorCategory; asset?: string };

export const CONNECTOR_TYPES: Readonly<Record<string, ConnectorIdentity>> = {
  postgres: { label: 'PostgreSQL', short: 'PG', category: 'database', asset: postgresLogo },
  sql_server: { label: 'SQL Server', short: 'SQL', category: 'database', asset: sqlServerLogo },
  snowflake: { label: 'Snowflake', short: 'SNOW', category: 'warehouse', asset: snowflakeLogo },
  databricks: { label: 'Databricks', short: 'DBX', category: 'warehouse', asset: databricksLogo },
  excel: { label: 'Excel', short: 'XLS', category: 'spreadsheet', asset: excelLogo },
  dbt: { label: 'dbt', short: 'dbt', category: 'transformation', asset: dbtLogo },
  tableau: { label: 'Tableau', short: 'TBL', category: 'bi', asset: tableauLogo },
  power_bi: { label: 'Power BI', short: 'BI', category: 'bi', asset: powerBiLogo },
  lake: { label: 'Data lake', short: 'LAKE', category: 'warehouse' },
  crm: { label: 'CRM', short: 'CRM', category: 'application' },
};
/** Older rows and imports name SQL Server "mssql". */
const ALIASES: Readonly<Record<string, string>> = { mssql: 'sql_server', postgresql: 'postgres', powerbi: 'power_bi' };

/** The identity of a connector type; unknown types get a generic fallback that keeps the raw type as its label. */
export function connectorIdentity(type: string | null | undefined): ConnectorIdentity & { type: string; known: boolean } {
  const key = ALIASES[type ?? ''] ?? type ?? '';
  const found = CONNECTOR_TYPES[key];
  return found ? { ...found, type: key, known: true } : { label: type ? type.replaceAll('_', ' ') : 'Unknown source', short: '?', category: 'unknown', type: key, known: false };
}
export const connectorLabel = (type: string | null | undefined) => connectorIdentity(type).label;

const SIZES = { sm: { height: 18, glyph: 12, font: 9, pad: 3, gap: 3 }, md: { height: 28, glyph: 16, font: 11, pad: 5, gap: 4 } } as const;
export type ConnectorIconSize = keyof typeof SIZES;
/** Monospace label, so the width is predictable (lineage layouts offset their text by it). */
export function connectorIconWidth(type: string | null | undefined, size: ConnectorIconSize = 'md'): number {
  const s = SIZES[size]; const identity = connectorIdentity(type);
  if (identity.asset) return s.height;
  return Math.round(s.pad + s.glyph + s.gap + identity.short.length * s.font * 0.62 + s.pad);
}

function Glyph({ category, size }: { category: ConnectorCategory; size: number }) {
  // Drawn on a 16-unit grid and scaled; strokes only, in currentColor.
  const shape = {
    database: <><ellipse cx="8" cy="3.5" rx="5.5" ry="2" /><path d="M2.5 3.5v9c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2v-9" /><path d="M2.5 8c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2" /></>,
    warehouse: <path d="M8 1.5l5.6 3.25v6.5L8 14.5l-5.6-3.25v-6.5z" />,
    spreadsheet: <><path d="M3 1.5h7l3 3v10H3z" /><path d="M3 7h10M3 10.5h10M7.5 7v7.5" /></>,
    transformation: <><path d="M8 1.5l6.5 6.5L8 14.5 1.5 8z" /><path d="M5.5 8h5" /></>,
    bi: <><path d="M2 14.5h12" /><path d="M3.5 13V8.5M7 13V4.5M10.5 13V7M13.5 13V2.5" /></>,
    application: <><circle cx="8" cy="5" r="3" /><path d="M2.5 14.5c.5-3 2.6-4.5 5.5-4.5s5 1.5 5.5 4.5" /></>,
    unknown: <circle cx="8" cy="8" r="6" strokeDasharray="2.5 2" />,
  }[category];
  return <g transform={`scale(${size / 16})`} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">{shape}</g>;
}

/**
 * The connector type's icon, in HTML or nested inside an SVG (pass x and y). Accessible name: the connector type's
 * label. Set `decorative` where that label is already shown next to it.
 */
export function ConnectorIcon({ type, size = 'md', decorative = false, x, y, className = '' }:
  { type: string | null | undefined; size?: ConnectorIconSize; decorative?: boolean; x?: number; y?: number; className?: string }) {
  const s = SIZES[size]; const identity = connectorIdentity(type); const width = connectorIconWidth(type, size);
  const a11y = decorative ? { 'aria-hidden': true as const, focusable: 'false' as const } : { role: 'img', 'aria-label': identity.label };
  return <svg className={`ui-connector-icon ui-connector-icon--${size} ${className}`.trim()} data-connector-type={identity.type || 'unknown'} data-category={identity.category}
    width={width} height={s.height} viewBox={`0 0 ${width} ${s.height}`} x={x} y={y} {...a11y}>
    {!decorative && <title>{identity.label}</title>}
    {identity.asset
      ? <image href={identity.asset} width={s.height} height={s.height} preserveAspectRatio="xMidYMid meet" />
      : <>
        <rect className="ui-connector-icon__tile" x="0.5" y="0.5" width={width - 1} height={s.height - 1} rx={4} />
        <g transform={`translate(${s.pad} ${(s.height - s.glyph) / 2})`}><Glyph category={identity.category} size={s.glyph} /></g>
        <text className="ui-connector-icon__label" x={s.pad + s.glyph + s.gap} y={s.height / 2} dominantBaseline="central" fontSize={s.font}>{identity.short}</text>
      </>}
  </svg>;
}

/** A connection or source name with its connector's logo in front (decision 82). The logo is decorative: the name, and
 *  the type where the page shows it, carry the meaning. */
export function ConnectorName({ type, size = 'sm', children, className = '' }: { type: string | null | undefined; size?: ConnectorIconSize; children: React.ReactNode; className?: string }) {
  return <span className={`ui-connector-name ui-connector-name--${size} ${className}`.trim()}><ConnectorIcon type={type} size={size} decorative /><span>{children}</span></span>;
}

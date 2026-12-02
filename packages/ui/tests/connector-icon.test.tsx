import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CONNECTOR_TYPES, ConnectorIcon, connectorIconWidth, connectorIdentity, connectorLabel } from '../src/index.js';

// Decision 82: one central mapping from the canonical connector type to its identity; neutral icons until written
// permission for vendor logos.
const registryTypes = (/export type ConnectorType = ([^;]+);/.exec(readFileSync(new URL('../../registry/src/index.ts', import.meta.url), 'utf8'))![1]!)
  .split('|').map((part) => part.trim().replace(/'/g, ''));

describe('ConnectorIcon', () => {
  it('maps every connector type in the registry to its own identity, and nothing the registry does not support', () => {
    expect(registryTypes.sort()).toEqual(Object.keys(CONNECTOR_TYPES).sort());
    const shorts = Object.values(CONNECTOR_TYPES).map((item) => item.short);
    expect(new Set(shorts).size).toBe(shorts.length);
    expect(Object.fromEntries(Object.entries(CONNECTOR_TYPES).map(([type, item]) => [type, item.short]))).toEqual({
      postgres: 'PG', sql_server: 'SQL', snowflake: 'SNOW', databricks: 'DBX', excel: 'XLS', dbt: 'dbt', tableau: 'TBL', power_bi: 'BI', lake: 'LAKE', crm: 'CRM' });
  });

  it('resolves by connector type, with aliases, and falls back for unknown types', () => {
    expect(connectorIdentity('mssql')).toMatchObject({ type: 'sql_server', label: 'SQL Server', known: true });
    expect(connectorIdentity('oracle')).toMatchObject({ short: '?', category: 'unknown', known: false, label: 'oracle' });
    expect(connectorIdentity(undefined)).toMatchObject({ label: 'Unknown source', known: false });
    expect(connectorLabel('power_bi')).toBe('Power BI');
  });

  it('draws a different shape per category and labels the type, so colour is never the only signal', () => {
    const markup = (type: string) => renderToStaticMarkup(<ConnectorIcon type={type} />);
    const shape = (type: string) => /<g transform="translate[^"]*">([\s\S]*?)<\/g><text/.exec(markup(type))![1];
    expect(shape('postgres')).toBe(shape('sql_server'));
    expect(new Set(['postgres', 'snowflake', 'excel', 'dbt', 'tableau', 'crm', 'oracle'].map(shape)).size).toBe(7);
    expect(markup('snowflake')).toContain('>SNOW</text>');
    expect(markup('postgres')).toContain('>PG</text>');
  });

  it('names the type for assistive technology, or is hidden where the label is already shown', () => {
    const named = renderToStaticMarkup(<ConnectorIcon type="snowflake" />);
    expect(named).toContain('role="img"'); expect(named).toContain('aria-label="Snowflake"'); expect(named).toContain('<title>Snowflake</title>');
    const decorative = renderToStaticMarkup(<ConnectorIcon type="snowflake" decorative />);
    expect(decorative).toContain('aria-hidden="true"'); expect(decorative).not.toContain('role="img"'); expect(decorative).not.toContain('<title>');
  });

  it('nests inside an SVG at a position, in two sizes, with a width layouts can use', () => {
    const nested = renderToStaticMarkup(<svg><ConnectorIcon type="dbt" size="sm" x={12} y={30} /></svg>);
    expect(nested).toMatch(/<svg[^>]* x="12" y="30"/);
    expect(connectorIconWidth('snowflake', 'md')).toBeGreaterThan(connectorIconWidth('snowflake', 'sm'));
    expect(connectorIconWidth('snowflake')).toBeGreaterThan(connectorIconWidth('power_bi'));
  });

  it('never references an external file or website', () => {
    for (const type of [...Object.keys(CONNECTOR_TYPES), 'oracle']) expect(renderToStaticMarkup(<ConnectorIcon type={type} />)).not.toMatch(/https?:|href=/);
  });
});

import React from 'react';
import { readFileSync, readdirSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CONNECTOR_TYPES, ConnectorIcon, connectorIconWidth, connectorIdentity, connectorLabel } from '../src/index.js';

// Decision 82: one central mapping from the canonical connector type to its identity. Supported types show the vendor's
// bundled logo; lake, crm and unknown types keep the neutral fallback.
const LOGOS: Record<string, string> = { postgres: 'postgresql.svg', sql_server: 'sql-server.svg', snowflake: 'snowflake.svg', databricks: 'databricks.svg',
  excel: 'excel.svg', dbt: 'dbt.svg', tableau: 'tableau.svg', power_bi: 'power-bi.svg' };
const logoDir = new URL('../src/logos/', import.meta.url);
/** The bundler gives a small logo as an inline data: URI and a larger one as a file URL; either way it is bundled.
 *  Returns the logo file the asset is, or null. */
function logoOf(asset: string | undefined): string | null {
  if (!asset) return null;
  if (asset.startsWith('data:image/svg+xml,')) {
    const content = decodeURIComponent(asset.slice('data:image/svg+xml,'.length));
    // Inlining swaps double quotes for single ones and drops whitespace between tags; nothing else may differ.
    const same = (text: string) => text.replace(/"/g, "'").replace(/>\s+</g, '><').replace(/\s+/g, ' ').trim();
    return Object.values(LOGOS).find((file) => same(readFileSync(new URL(file, logoDir), 'utf8')) === same(content)) ?? null;
  }
  return /\/logos\/([a-z-]+\.svg)$/.exec(asset)?.[1] ?? null;
}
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

  it('gives every connector type in the registry a logo, except the generic ones (CLAUDE.md section 11, decision 82)', () => {
    // A new connector type cannot merge without its real logo file in the central mapping.
    const GENERIC = ['crm', 'lake'];
    const missing = registryTypes.filter((type) => !GENERIC.includes(type) && !logoOf(CONNECTOR_TYPES[type]?.asset));
    expect(missing, `connector types with no logo in packages/ui/src/logos: ${missing.join(', ')}`).toEqual([]);
    for (const type of GENERIC) expect(CONNECTOR_TYPES[type]?.asset, type).toBeUndefined();
  });

  it('resolves by connector type, with aliases, and falls back for unknown types', () => {
    expect(connectorIdentity('mssql')).toMatchObject({ type: 'sql_server', label: 'SQL Server', known: true });
    expect(connectorIdentity('oracle')).toMatchObject({ short: '?', category: 'unknown', known: false, label: 'oracle' });
    expect(connectorIdentity(undefined)).toMatchObject({ label: 'Unknown source', known: false });
    expect(connectorLabel('power_bi')).toBe('Power BI');
  });

  it('resolves every supported type to its own bundled logo, with no short code beside it', () => {
    for (const [type, file] of Object.entries(LOGOS)) {
      expect(logoOf(CONNECTOR_TYPES[type]!.asset), type).toBe(file);
      const markup = renderToStaticMarkup(<ConnectorIcon type={type} />);
      expect(markup).toContain('<image href=');
      expect(markup).not.toContain('ui-connector-icon__label');
    }
    expect(new Set(Object.values(CONNECTOR_TYPES).map((item) => item.asset).filter(Boolean)).size).toBe(8);
    expect(renderToStaticMarkup(<ConnectorIcon type="mssql" />)).toContain(CONNECTOR_TYPES.sql_server!.asset!);
  });

  it('keeps lake, crm and unknown types on the neutral fallback: a shape per category plus the short code', () => {
    for (const type of ['lake', 'crm']) expect(CONNECTOR_TYPES[type]!.asset).toBeUndefined();
    const markup = (type: string) => renderToStaticMarkup(<ConnectorIcon type={type} />);
    const shape = (type: string) => /<g transform="translate[^"]*">([\s\S]*?)<\/g><text/.exec(markup(type))![1];
    expect(new Set(['lake', 'crm', 'oracle'].map(shape)).size).toBe(3);
    expect(markup('lake')).toContain('>LAKE</text>'); expect(markup('crm')).toContain('>CRM</text>'); expect(markup('oracle')).toContain('>?</text>');
    expect(markup('lake')).not.toContain('<image');
  });

  it('ships each logo as a safe local SVG with its source recorded', () => {
    expect(readdirSync(logoDir).sort()).toEqual(Object.values(LOGOS).sort());
    for (const file of Object.values(LOGOS)) {
      const svg = readFileSync(new URL(file, logoDir), 'utf8');
      expect(svg, file).toMatch(/^<!-- .+\. Retrieved 2 Dec 2026\./);
      expect(svg, file).toMatch(/<svg[\s>]/);
      expect(svg, file).not.toMatch(/<script|\son\w+\s*=|<foreignObject|javascript:|<image|url\((?!#)/i);
      expect([...svg.matchAll(/(?:href|src)\s*=\s*"([^"]*)"/g)].map((m) => m[1]).filter((u) => !u!.startsWith('#')), file).toEqual([]);
    }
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
    // Logos are square: 28 px on cards, the picker and lineage system boxes; 18 px in lineage headers and the chat list.
    expect(connectorIconWidth('snowflake', 'md')).toBe(28); expect(connectorIconWidth('snowflake', 'sm')).toBe(18);
    expect(renderToStaticMarkup(<ConnectorIcon type="dbt" />)).toMatch(/width="28" height="28"/);
    // The neutral fallback is wider, by its short code.
    expect(connectorIconWidth('lake', 'md')).toBeGreaterThan(connectorIconWidth('crm', 'md'));
  });

  it('never references an external file or website', () => {
    // Every href is a bundled logo (inline or a local file); the logos themselves are checked above for outside links.
    for (const type of [...Object.keys(CONNECTOR_TYPES), 'oracle']) {
      const markup = renderToStaticMarkup(<ConnectorIcon type={type} />);
      const hrefs = [...markup.matchAll(/href="([^"]*)"/g)].map((match) => match[1]!.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
      for (const href of hrefs) expect(logoOf(href), type).not.toBeNull();
      expect(markup.replace(/href="[^"]*"/g, '')).not.toMatch(/https?:/);
    }
  });
});

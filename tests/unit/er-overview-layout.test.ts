import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { boxEdge, ER_BOX, fitView, layoutOverview } from '../../apps/web/src/er-overview-layout.js';

// The full-screen ER view's layout (2 Dec 2026), on the shape of a 273-table source on 4284 (no names in the fixture).
const shape = JSON.parse(readFileSync('tests/fixtures/er-large-shape.json', 'utf8')) as { tables: unknown[]; links: Array<[number, number]> };
const name = (index: number) => `keystone.table_${String(index).padStart(3, '0')}`;
const tables = shape.tables.map((_, index) => ({ name: name(index) }));
const links = shape.links.map(([from, to]) => ({ fromTable: name(from), toTable: name(to) }));
const overlaps = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.abs(a.x - b.x) < ER_BOX.width && Math.abs(a.y - b.y) < ER_BOX.height;

describe('full-screen ER layout', () => {
  const layout = layoutOverview(tables, links);
  it('places every table once, with no two boxes overlapping', () => {
    expect(layout.tables).toHaveLength(273);
    for (let a = 0; a < layout.tables.length; a++) for (let b = a + 1; b < layout.tables.length; b++) expect(overlaps(layout.tables[a]!, layout.tables[b]!)).toBe(false);
  });
  it('puts tables with no relationships in their own block, apart from the connected ones', () => {
    expect(layout.unlinked?.count).toBe(79);
    const block = layout.unlinked!; const inside = (t: { x: number; y: number }) => t.x >= block.x && t.x + ER_BOX.width <= block.x + block.width && t.y >= block.y && t.y + ER_BOX.height <= block.y + block.height;
    for (const table of layout.tables) expect(inside(table)).toBe(table.links === 0);
  });
  it('lays out connected tables together: linked tables sit much closer than tables in general', () => {
    const at = new Map(layout.tables.map((table) => [table.name, table]));
    const distance = (a: string, b: string) => Math.hypot(at.get(a)!.x - at.get(b)!.x, at.get(a)!.y - at.get(b)!.y);
    const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1]!;
    const linked = median(links.map((link) => distance(link.fromTable, link.toTable)));
    const connected = layout.tables.filter((table) => table.links > 0).map((table) => table.name);
    const anyPair = median(connected.flatMap((a, i) => connected.slice(i + 1, i + 40).map((b) => distance(a, b))));
    expect(linked).toBeLessThan(anyPair * 0.6);
  });
  it('fits a wide screen: the whole diagram at 1440x900 is shown at 40% or more', () => {
    expect(fitView(layout, { width: 1440, height: 760 }).k).toBeGreaterThanOrEqual(0.4);
  });
  it('is deterministic', () => { expect(layoutOverview([...tables].reverse(), links)).toEqual(layout); });
  it('handles a small source, a source with no relationships and an empty one', () => {
    const small = layoutOverview([{ name: 'a' }, { name: 'b' }, { name: 'c' }], [{ fromTable: 'a', toTable: 'b' }]);
    expect(small.unlinked?.count).toBe(1); expect(small.connected).not.toBeNull();
    const none = layoutOverview(tables.slice(0, 30), []); expect(none.connected).toBeNull(); expect(none.unlinked?.count).toBe(30);
    expect(layoutOverview([], []).tables).toEqual([]);
  });
  it('ends lines at box edges', () => {
    const [x1, y1] = boxEdge(0, 0, 78, 14, 200, 0); expect(x1).toBeCloseTo(78); expect(y1).toBeCloseTo(0);
    const [x2, y2] = boxEdge(0, 0, 78, 14, 0, -100); expect(x2).toBeCloseTo(0); expect(y2).toBeCloseTo(-14);
  });
});

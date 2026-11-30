import { describe, expect, it } from 'vitest';
import { buildSystemsMap, countsLabel, weakest } from '../../apps/web/src/lineage-systems.js';

// The Lineage systems map (UI only): one node per connection, one arrow per pair, counted by evidence; an arrow is drawn
// in its weakest evidence, a copy with direction unknown is an undirected "same data" pair, and gaps count on the system.
describe('lineage systems map', () => {
  const datasets = [
    { assetId: 'a1', sourceId: 'pg', sourceName: 'Keystone', connectorType: 'postgres' }, { assetId: 'a2', sourceId: 'pg', sourceName: 'Keystone', connectorType: 'postgres' },
    { assetId: 'b1', sourceId: 'sf', sourceName: 'Aurora Cloud', connectorType: 'snowflake' }, { assetId: 'b2', sourceId: 'sf', sourceName: 'Aurora Cloud', connectorType: 'snowflake' },
    { assetId: 'c1', sourceId: 'ms', sourceName: 'Lumen', connectorType: 'sql_server' }, { assetId: 'd1', sourceId: 'dbt', sourceName: 'Hospital dbt', connectorType: 'dbt' },
  ];
  const edge = (relationshipId: string, from: string, to: string, method: 'declared' | 'parsed' | 'observed' | 'inferred', direction?: string) => ({ relationshipId, from, to, method, probableCopy: direction ? { direction } : null });
  const { systems, pairs } = buildSystemsMap(datasets, [
    edge('e1', 'a1', 'b1', 'inferred', 'operational_to_warehouse'), edge('e2', 'a2', 'b2', 'inferred', 'operational_to_warehouse'),
    edge('e3', 'c1', 'a1', 'inferred', 'unknown'), edge('e4', 'a1', 'a2', 'parsed'), edge('e5', 'a1', 'd1', 'declared'), edge('e6', 'b1', 'd1', 'parsed'), edge('e7', 'b2', 'd1', 'declared'),
  ], [{ assetId: 'd1' }]);

  it('makes one node per connection, ordered operational, warehouse, dbt, with links inside and gaps on it', () => {
    expect(systems.map((system) => [system.name, system.tables, system.missing])).toEqual([['Keystone', 2, 0], ['Lumen', 1, 0], ['Aurora Cloud', 2, 0], ['Hospital dbt', 1, 1]]);
    expect(systems[0]!.inside).toMatchObject({ parsed: 1 });
  });
  it('counts each pair by evidence; a copy with direction unknown is one undirected same-data pair', () => {
    const byKey = Object.fromEntries(pairs.map((pair) => [pair.key, pair]));
    expect(countsLabel(byKey['flow:pg:sf']!.counts)).toBe('2 probable copies');
    expect(byKey['same:ms:pg']).toMatchObject({ sameData: true, edges: ['e3'] });
    expect(countsLabel(byKey['flow:sf:dbt']!.counts)).toBe('1 declared · 1 parsed');
  });
  it('draws an arrow in its weakest evidence, so a probable link is never drawn solid', () => {
    expect(weakest({ declared: 9, parsed: 0, observed: 0, inferred: 0, copy: 1 })).toBe('copy');
    expect(weakest({ declared: 9, parsed: 0, observed: 0, inferred: 1, copy: 0 })).toBe('inferred');
    expect(weakest({ declared: 3, parsed: 2, observed: 0, inferred: 0, copy: 0 })).toBe('parsed');
  });
});

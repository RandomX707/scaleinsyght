import { describe, expect, it } from 'vitest';
import { fitText, textWidth } from '../../apps/web/src/lineage-graph.js';

// Finding 5: a long dataset name is cut with an ellipsis to fit before its type label, never drawn under it.
describe('lineage node labels', () => {
  const font = '600 13px Inter, system-ui, sans-serif';
  it('keeps a name that fits and cuts one that does not with an ellipsis', () => {
    expect(fitText('analytics.orders', 400, font)).toBe('analytics.orders');
    const cut = fitText('analytics.mart_department_orders_by_month', 150, font);
    expect(cut).toMatch(/^analytics\.mart_.+…$/);
    expect(textWidth(cut, font)).toBeLessThanOrEqual(150);
    expect(textWidth(`${'analytics.mart_department_orders_by_month'.slice(0, cut.length)}…`, font)).toBeGreaterThan(150);
  });
});

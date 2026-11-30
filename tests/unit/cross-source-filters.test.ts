import { expect, it } from 'vitest';
import { compileJoinProjection } from '../../packages/connectors/src/join-source.js';

it('binds a source-local predicate before grouping in each join dialect', () => {
  const projection = {
    table: 'sales.orders', keyColumn: 'order_key', inputRows: 20,
    filters: [{ column: 'status', operator: 'eq' as const, value: 'a value with an apostrophe: it\'s safe' }],
  };
  const columns = new Set(['order_key', 'status']);
  for (const [dialect, predicate] of [
    ['postgres', '"status" = $1'], ['sql_server', '[status] = @join_p1'],
    ['snowflake', '"status" = ?'], ['databricks', '`status` = ?'],
  ] as const) {
    const compiled = compileJoinProjection(projection, 'orders', columns, 'table', undefined, dialect);
    expect(compiled.sql).toContain('FROM orders WHERE ' + predicate);
    expect(compiled.sql.indexOf(' WHERE ')).toBeLessThan(compiled.sql.indexOf(' GROUP BY '));
    expect(compiled.sql).not.toContain(projection.filters[0]!.value);
    expect(compiled.binds).toEqual([projection.filters[0]!.value]);
  }
  expect(() => compileJoinProjection(projection, 'orders', new Set(['order_key']), 'table', undefined, 'postgres')).toThrow('cross_source_filter_unsupported');
});

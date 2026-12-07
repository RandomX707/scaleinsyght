import { expect, it } from 'vitest';
import { objectCountLabel } from '../../apps/web/src/er-block-label.js';

// 7 Dec 2026, 4284: with Show views on, test_emr's block said "No relationships · 352 tables" for 79 tables and 273 views.
it('counts tables and views separately in the ER block header', () => {
  const types = [...Array<'table'>(79).fill('table'), ...Array<'view'>(273).fill('view')];
  expect(objectCountLabel(types)).toBe('79 tables, 273 views');
  expect(objectCountLabel(['table'])).toBe('1 table');
  expect(objectCountLabel(['view'])).toBe('1 view');
  expect(objectCountLabel(['table', 'view', 'view'])).toBe('1 table, 2 views');
  expect(objectCountLabel([])).toBe('0 tables');
  expect(objectCountLabel(Array<'table'>(1_204).fill('table'))).toBe('1,204 tables');
});

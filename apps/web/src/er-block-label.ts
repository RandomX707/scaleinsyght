/** The ER block header (7 Dec 2026): tables and views counted separately, so "Show views" never calls a view a table. */
export function objectCountLabel(types: Array<'table' | 'view'>): string {
  const tables = types.filter((type) => type !== 'view').length; const views = types.length - tables;
  const part = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
  return [tables || !views ? part(tables, 'table', 'tables') : '', views ? part(views, 'view', 'views') : ''].filter(Boolean).join(', ');
}

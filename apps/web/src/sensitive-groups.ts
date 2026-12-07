/**
 * The Profile page's sensitive-field list, grouped by object (7 Dec 2026). Objects whose tagged columns and tags are
 * identical (on 4284, each test_emr table and the view of the same name over it) are shown once, naming every object
 * that has them, so a view does not repeat its table's tags. Only identical column names and tags are compared; this
 * says nothing about where a view's values come from.
 */
export type Classification = { qualified_name: string; sensitivity_tags: string[]; object_name?: string | undefined; object_type?: 'table' | 'view' | undefined };
export type SensitiveGroup<T extends Classification = Classification> = { objects: Array<{ name: string; type: 'table' | 'view' }>; fields: T[] };

const column = (item: Classification) => item.qualified_name.slice(item.qualified_name.lastIndexOf('.') + 1);
const objectOf = (item: Classification) => item.object_name ?? item.qualified_name.slice(0, item.qualified_name.lastIndexOf('.'));

export function groupSensitiveFields<T extends Classification>(items: T[]): Array<SensitiveGroup<T>> {
  const byObject = new Map<string, { type: 'table' | 'view'; fields: T[] }>();
  for (const item of items) {
    const name = objectOf(item); const entry = byObject.get(name) ?? { type: item.object_type ?? 'table', fields: [] };
    entry.fields.push(item); byObject.set(name, entry);
  }
  const groups = new Map<string, SensitiveGroup<T>>();
  for (const [name, entry] of byObject) {
    const signature = entry.fields.map((item) => `${column(item)}=${[...item.sensitivity_tags].sort().join(',')}`).sort().join('|');
    const group = groups.get(signature) ?? { objects: [], fields: entry.fields };
    group.objects.push({ name, type: entry.type }); groups.set(signature, group);
  }
  // Tables before views within a group; groups in the order of their first table (or view) name.
  return [...groups.values()].map((group) => ({ ...group, objects: [...group.objects].sort((a, b) => Number(a.type === 'view') - Number(b.type === 'view') || a.name.localeCompare(b.name)) }))
    .sort((a, b) => a.objects[0]!.name.localeCompare(b.objects[0]!.name));
}

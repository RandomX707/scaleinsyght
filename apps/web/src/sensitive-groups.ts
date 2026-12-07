/**
 * The Profile page's sensitive-field list, grouped by object (7 Dec 2026). A view whose tagged columns and tags are
 * identical to the table it is built on (its parsed lineage, or the table of the same name in another schema) is shown
 * once, with that table, so it does not repeat the table's tags. Tables are never merged with each other, and a view
 * is never merged with a table it is not built on, however alike their tagged column names are.
 */
export type Classification = { qualified_name: string; sensitivity_tags: string[]; object_name?: string | undefined; object_type?: 'table' | 'view' | undefined; built_on?: string[] | undefined };
export type SensitiveGroup<T extends Classification = Classification> = { objects: Array<{ name: string; type: 'table' | 'view' }>; fields: T[] };

const column = (item: Classification) => item.qualified_name.slice(item.qualified_name.lastIndexOf('.') + 1);
const objectOf = (item: Classification) => item.object_name ?? item.qualified_name.slice(0, item.qualified_name.lastIndexOf('.'));
const shortName = (name: string) => name.slice(name.lastIndexOf('.') + 1).toLowerCase();

export function groupSensitiveFields<T extends Classification>(items: T[]): Array<SensitiveGroup<T>> {
  const byObject = new Map<string, { type: 'table' | 'view'; builtOn: string[]; fields: T[] }>();
  for (const item of items) {
    const name = objectOf(item); const entry = byObject.get(name) ?? { type: item.object_type ?? 'table', builtOn: item.built_on ?? [], fields: [] };
    entry.fields.push(item); byObject.set(name, entry);
  }
  const signature = (fields: T[]) => fields.map((item) => `${column(item)}=${[...item.sensitivity_tags].sort().join(',')}`).sort().join('|');
  const groups = new Map<string, SensitiveGroup<T>>();
  for (const [name, entry] of byObject) if (entry.type === 'table') groups.set(name, { objects: [{ name, type: 'table' }], fields: entry.fields });
  for (const [name, entry] of byObject) {
    if (entry.type !== 'view') continue;
    const tables = [...byObject].filter(([, other]) => other.type === 'table').map(([table]) => table);
    const candidates = [...entry.builtOn.filter((table) => groups.has(table)),
      ...tables.filter((table) => table !== name && shortName(table) === shortName(name) && table.slice(0, table.lastIndexOf('.')) !== name.slice(0, name.lastIndexOf('.')))];
    const home = candidates.find((table) => signature(byObject.get(table)!.fields) === signature(entry.fields));
    if (home) groups.get(home)!.objects.push({ name, type: 'view' }); else groups.set(name, { objects: [{ name, type: 'view' }], fields: entry.fields });
  }
  return [...groups.values()].map((group) => ({ ...group, objects: [group.objects[0]!, ...group.objects.slice(1).sort((a, b) => a.name.localeCompare(b.name))] }))
    .sort((a, b) => a.objects[0]!.name.localeCompare(b.objects[0]!.name));
}

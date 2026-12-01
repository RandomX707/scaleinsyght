export type CollectionConnection = { id: string; name: string };
type Link = { from: string; to: string; methods: string[]; probableCopy?: object | null };

export function proposeCollections(connections: CollectionConnection[], links: Link[]) {
  const neighbours = new Map(connections.map(connection => [connection.id, new Set<string>()]));
  for (const { from, to, methods, probableCopy } of links) {
    if (from === to || !neighbours.has(from) || !neighbours.has(to)) continue;
    if (!probableCopy && !methods.includes('declared') && !methods.includes('parsed')) continue;
    neighbours.get(from)!.add(to);
    neighbours.get(to)!.add(from);
  }

  const ordered = [...connections].sort((a, b) => a.name.localeCompare(b.name, 'en') || a.id.localeCompare(b.id));
  const visited = new Set<string>();
  const proposals: { name: string; connectionIds: string[] }[] = [];
  const byId = new Map(ordered.map((connection, index) => [connection.id, index]));
  for (const { id } of ordered) {
    if (visited.has(id) || !neighbours.get(id)?.size) continue;
    const component = [id];
    visited.add(id);
    for (const member of component) {
      for (const neighbour of neighbours.get(member)!) {
        if (visited.has(neighbour)) continue;
        component.push(neighbour);
        visited.add(neighbour);
      }
    }
    component.sort((a, b) => byId.get(a)! - byId.get(b)!);
    proposals.push({ name: component.map(key => ordered[byId.get(key)!]!.name).join(' + '), connectionIds: component });
  }
  return proposals;
}

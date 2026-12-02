/**
 * Layout for the full-screen ER view (2 Dec 2026): every table as a compact box with its name, relationships as lines.
 * Connected tables are laid out together (a seeded force layout per connected group, snapped to a grid so no two boxes
 * overlap), groups are packed largest first, and tables with no relationships sit in their own tidy block below.
 * Deterministic: the same tables and links always give the same picture.
 */
export const ER_BOX = { width: 156, height: 28, cellX: 184, cellY: 52, groupGap: 72, blockGap: 96, labelHeight: 52 };

export type OverviewTable = { name: string };
export type OverviewLink = { fromTable: string; toTable: string };
export type PlacedTable = { name: string; x: number; y: number; group: number; links: number };
export type OverviewLayout = {
  tables: PlacedTable[];
  /** Bounding box of the connected groups, and of the block of tables with no relationships (null when there are none). */
  connected: { x: number; y: number; width: number; height: number } | null;
  unlinked: { x: number; y: number; width: number; height: number; count: number } | null;
  width: number; height: number;
};

/** A small deterministic pseudo-random sequence, so the force layout never depends on Math.random. */
function seeded(seed: number) { let value = seed >>> 0; return () => { value = (value * 1664525 + 1013904223) >>> 0; return value / 2 ** 32; }; }

/** Fruchterman-Reingold positions for one connected group, in cell units. */
function forceLayout(nodes: string[], edges: Array<[number, number]>): Array<[number, number]> {
  const n = nodes.length; if (n === 1) return [[0, 0]];
  const random = seeded(n * 7919 + edges.length);
  const area = n * 4; const k = Math.sqrt(area / n);
  const position: Array<[number, number]> = nodes.map((_, index) => {
    const angle = (2 * Math.PI * index) / n; const radius = Math.sqrt(n) * (0.5 + random() * 0.5);
    return [Math.cos(angle) * radius, Math.sin(angle) * radius];
  });
  const iterations = n > 120 ? 260 : 200; let temperature = Math.sqrt(n);
  for (let step = 0; step < iterations; step++) {
    const shift = position.map((): [number, number] => [0, 0]);
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
      const dx = position[a]![0] - position[b]![0]; const dy = position[a]![1] - position[b]![1];
      const distance = Math.max(0.01, Math.hypot(dx, dy)); const force = (k * k) / distance;
      shift[a]![0] += (dx / distance) * force; shift[a]![1] += (dy / distance) * force;
      shift[b]![0] -= (dx / distance) * force; shift[b]![1] -= (dy / distance) * force;
    }
    for (const [a, b] of edges) {
      const dx = position[a]![0] - position[b]![0]; const dy = position[a]![1] - position[b]![1];
      const distance = Math.max(0.01, Math.hypot(dx, dy)); const force = (distance * distance) / k;
      shift[a]![0] -= (dx / distance) * force; shift[a]![1] -= (dy / distance) * force;
      shift[b]![0] += (dx / distance) * force; shift[b]![1] += (dy / distance) * force;
    }
    for (let index = 0; index < n; index++) {
      // Boxes are wider than tall, so pull a little harder vertically to keep the group close to the screen's shape.
      const length = Math.max(0.01, Math.hypot(shift[index]![0], shift[index]![1])); const move = Math.min(length, temperature);
      position[index]![0] += (shift[index]![0] / length) * move; position[index]![1] += (shift[index]![1] / length) * move * 0.8;
    }
    temperature = Math.max(0.02, temperature * 0.97);
  }
  return position;
}

/**
 * Fits a group's positions into a compact, screen-shaped box of grid cells (hub tables with many spokes otherwise push
 * the force layout far apart; the outermost 3% are clamped to the edge), then snaps each table to the nearest free cell,
 * busiest tables first (a spiral search).
 */
function snapToGrid(raw: Array<[number, number]>, order: number[]): Array<[number, number]> {
  // About 1.5 cells per table, in a box about 1.6 times wider than tall on screen (cells are wider than tall).
  const n = raw.length; const columns = Math.max(1, Math.ceil(Math.sqrt(n * 1.5 * 1.6 * ER_BOX.cellY / ER_BOX.cellX))); const rows = Math.max(1, Math.ceil(n * 1.5 / columns));
  const range = (axis: 0 | 1) => { const values = raw.map((point) => point[axis]).sort((a, b) => a - b); return [values[Math.floor((n - 1) * 0.03)]!, values[Math.ceil((n - 1) * 0.97)]!] as const; };
  const [x0, x1] = range(0); const [y0, y1] = range(1);
  const position = raw.map(([x, y]): [number, number] => [
    x1 > x0 ? (Math.min(x1, Math.max(x0, x)) - x0) / (x1 - x0) * (columns - 1) : 0,
    y1 > y0 ? (Math.min(y1, Math.max(y0, y)) - y0) / (y1 - y0) * (rows - 1) : 0]);
  const taken = new Set<string>(); const cells: Array<[number, number]> = position.map(() => [0, 0]);
  for (const index of order) {
    const [x, y] = position[index]!; const cx = Math.round(x); const cy = Math.round(y);
    let found: [number, number] | null = null;
    for (let radius = 0; !found; radius++) {
      let best: [number, number] | null = null; let bestDistance = Infinity;
      for (let dx = -radius; dx <= radius; dx++) for (let dy = -radius; dy <= radius; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius || taken.has(`${cx + dx},${cy + dy}`)) continue;
        const distance = Math.hypot(cx + dx - x, cy + dy - y); if (distance < bestDistance) { bestDistance = distance; best = [cx + dx, cy + dy]; }
      }
      found = best;
    }
    taken.add(`${found[0]},${found[1]}`); cells[index] = found;
  }
  return cells;
}

export function layoutOverview(tables: OverviewTable[], links: OverviewLink[]): OverviewLayout {
  const names = [...new Set(tables.map((table) => table.name))].sort((a, b) => a.localeCompare(b));
  const index = new Map(names.map((name, position) => [name, position]));
  const parent = names.map((_, position) => position);
  const find = (value: number): number => { while (parent[value] !== value) { parent[value] = parent[parent[value]!]!; value = parent[value]!; } return value; };
  const degree = names.map(() => 0); const pairs = new Set<string>();
  for (const link of links) {
    const a = index.get(link.fromTable); const b = index.get(link.toTable); if (a === undefined || b === undefined) continue;
    degree[a]!++; if (a !== b) { degree[b]!++; parent[find(a)] = find(b); pairs.add(a < b ? `${a},${b}` : `${b},${a}`); }
  }
  const groups = new Map<number, number[]>();
  for (let position = 0; position < names.length; position++) {
    if (!degree[position]) continue;
    const root = find(position); groups.set(root, [...(groups.get(root) ?? []), position]);
  }
  // A table linked only to itself is still connected to something: keep it with the connected groups.
  const ordered = [...groups.values()].sort((a, b) => b.length - a.length || names[a[0]!]!.localeCompare(names[b[0]!]!));
  const placed: PlacedTable[] = [];
  // Pack groups on shelves: the largest first, wrapping at a width that suits the largest group (or the screen ratio).
  const boxes = ordered.map((members, group) => {
    const local = new Map(members.map((member, position) => [member, position]));
    const edges = [...pairs].map((pair) => pair.split(',').map(Number) as [number, number]).filter(([a, b]) => local.has(a) && local.has(b)).map(([a, b]) => [local.get(a)!, local.get(b)!] as [number, number]);
    const cells = snapToGrid(forceLayout(members.map((member) => names[member]!), edges), members.map((_, position) => position).sort((a, b) => degree[members[b]!]! - degree[members[a]!]! || a - b));
    const minX = Math.min(...cells.map((cell) => cell[0])); const minY = Math.min(...cells.map((cell) => cell[1]));
    const columns = Math.max(...cells.map((cell) => cell[0])) - minX + 1; const rows = Math.max(...cells.map((cell) => cell[1])) - minY + 1;
    return { group, members, cells: cells.map(([x, y]) => [x - minX, y - minY] as [number, number]), width: columns * ER_BOX.cellX - (ER_BOX.cellX - ER_BOX.width), height: rows * ER_BOX.cellY - (ER_BOX.cellY - ER_BOX.height) };
  });
  const totalArea = boxes.reduce((sum, box) => sum + (box.width + ER_BOX.groupGap) * (box.height + ER_BOX.groupGap), 0);
  const shelfWidth = Math.max(boxes[0]?.width ?? 0, Math.sqrt(totalArea * 1.6));
  let x = 0; let y = ER_BOX.labelHeight; let shelf = 0; let connectedWidth = 0;
  for (const box of boxes) {
    if (x > 0 && x + box.width > shelfWidth) { x = 0; y += shelf + ER_BOX.groupGap; shelf = 0; }
    box.members.forEach((member, position) => placed.push({ name: names[member]!, x: x + box.cells[position]![0] * ER_BOX.cellX, y: y + box.cells[position]![1] * ER_BOX.cellY, group: box.group, links: degree[member]! }));
    x += box.width + ER_BOX.groupGap; shelf = Math.max(shelf, box.height); connectedWidth = Math.max(connectedWidth, x - ER_BOX.groupGap);
  }
  const connected = boxes.length ? { x: 0, y: ER_BOX.labelHeight, width: connectedWidth, height: y + shelf - ER_BOX.labelHeight } : null;
  // Tables with no relationships: a tidy block by name, below the connected groups or beside them, whichever lets the
  // whole diagram fit a wide screen larger.
  const lonely = names.map((name, position) => ({ name, position })).filter((item) => !degree[item.position]);
  let unlinked: OverviewLayout['unlinked'] = null;
  if (lonely.length) {
    const block = (perRow: number) => ({ perRow, width: Math.min(perRow, lonely.length) * ER_BOX.cellX - (ER_BOX.cellX - ER_BOX.width), height: Math.ceil(lonely.length / perRow) * ER_BOX.cellY - (ER_BOX.cellY - ER_BOX.height) });
    const screen = 1.75; const scale = (width: number, height: number) => Math.min(screen / width, 1 / height);
    const options: Array<{ x: number; y: number; perRow: number; width: number; height: number; total: [number, number] }> = [];
    if (!connected) { const b = block(Math.max(1, Math.ceil(Math.sqrt(lonely.length * screen * ER_BOX.cellY / ER_BOX.cellX)))); options.push({ x: 0, y: ER_BOX.labelHeight, ...b, total: [b.width, b.height + ER_BOX.labelHeight] }); }
    else {
      const below = block(Math.max(1, Math.floor((connected.width + ER_BOX.cellX - ER_BOX.width) / ER_BOX.cellX)));
      options.push({ x: 0, y: connected.y + connected.height + ER_BOX.blockGap + ER_BOX.labelHeight, ...below, total: [Math.max(connected.width, below.width), connected.y + connected.height + ER_BOX.blockGap + ER_BOX.labelHeight + below.height] });
      const besideRows = Math.max(1, Math.floor((connected.height + ER_BOX.cellY - ER_BOX.height) / ER_BOX.cellY));
      const beside = block(Math.ceil(lonely.length / besideRows));
      options.push({ x: connected.width + ER_BOX.blockGap, y: connected.y, ...beside, total: [connected.width + ER_BOX.blockGap + beside.width, Math.max(connected.y + connected.height, connected.y + beside.height)] });
    }
    const chosen = options.sort((a, b) => scale(...b.total) - scale(...a.total))[0]!;
    lonely.forEach((item, position) => placed.push({ name: item.name, x: chosen.x + (position % chosen.perRow) * ER_BOX.cellX, y: chosen.y + Math.floor(position / chosen.perRow) * ER_BOX.cellY, group: -1, links: 0 }));
    unlinked = { x: chosen.x, y: chosen.y, width: chosen.width, height: chosen.height, count: lonely.length };
  }
  const width = Math.max(...placed.map((table) => table.x + ER_BOX.width), ER_BOX.width);
  const height = Math.max(...placed.map((table) => table.y + ER_BOX.height), ER_BOX.height);
  return { tables: placed.sort((a, b) => a.name.localeCompare(b.name)), connected, unlinked, width, height };
}

/** Where a line from a box's centre towards a point leaves the box, so lines meet box edges, not centres. */
export function boxEdge(cx: number, cy: number, halfWidth: number, halfHeight: number, tx: number, ty: number): [number, number] {
  const dx = tx - cx; const dy = ty - cy; if (!dx && !dy) return [cx, cy];
  const scale = 1 / Math.max(Math.abs(dx) / halfWidth, Math.abs(dy) / halfHeight);
  return [cx + dx * scale, cy + dy * scale];
}

/** The scale and offset that fit a box of content into a viewport with a margin, within the zoom limits. */
export function fitView(content: { width: number; height: number }, viewport: { width: number; height: number }, margin = 24, limits = { min: 0.05, max: 2 }) {
  const k = Math.min(limits.max, Math.max(limits.min, Math.min((viewport.width - margin * 2) / Math.max(1, content.width), (viewport.height - margin * 2) / Math.max(1, content.height))));
  return { k, x: (viewport.width - content.width * k) / 2, y: (viewport.height - content.height * k) / 2 };
}

import React, { useEffect, useState } from 'react';
import { Button, Input, MenuSelect, Modal, Select, plural } from '@scaleinsyght/ui';
import type { LineageGraphData } from './lineage-graph.js';
import './collections.css';

type Collection = { id: string; name: string; connectionIds: string[] };
export type CollectionConnection = { id: string; name: string; connectorType: string };
type CollectionData = { collections: Collection[]; connections: CollectionConnection[]; canDelete: boolean };
type Request = <T>(path: string, init?: RequestInit) => Promise<T>;

export function useCollections(request: Request, enabled = true) {
  const [data, setData] = useState<CollectionData | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void request<CollectionData>('/api/collections/initialize', { method: 'POST' })
      .then(result => { if (active) { setData(result); setError(''); } })
      .catch(() => { if (active) setError('Collections could not be loaded.'); });
    return () => { active = false; };
  }, [enabled, request]);

  async function write(method: string, id?: string, changes?: object) {
    setData(await request<CollectionData>(`/api/collections${id ? `/${id}` : ''}`, {
      method,
      ...(changes && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(changes) }),
    }));
  }
  return { data, error, write };
}

export function collectionViews(collections: Collection[], connectionIds: string[]): Collection[] {
  const assigned = new Set(collections.flatMap(collection => collection.connectionIds));
  const ungrouped = connectionIds.filter(id => !assigned.has(id));
  return [...collections, ...(ungrouped.length ? [{ id: 'ungrouped', name: 'Ungrouped', connectionIds: ungrouped }] : [])];
}

/** The chosen collection, kept valid: if it is deleted (or no longer listed) the view falls back to All. A rename keeps it. */
export function useCollectionSelection(state: ReturnType<typeof useCollections>, views: Collection[]) {
  const [chosen, setChosen] = useState('all');
  const collection = views.find(item => item.id === chosen);
  useEffect(() => { if (state.data && !collection && chosen !== 'all') setChosen('all'); }, [state.data, collection, chosen]);
  return { selected: collection?.id ?? 'all', collection, select: setChosen };
}

/** The Collection dropdown (All, each collection, Ungrouped) and Manage collections, as on Lineage and Connectors. */
export function CollectionToolbar({ state, views, connections, selected, onSelect }: {
  state: ReturnType<typeof useCollections>; views: Collection[]; connections: number; selected: string; onSelect: (id: string) => void;
}) {
  const items = [{ id: 'all', label: 'All', detail: plural(connections, 'connection') },
    ...views.map(view => ({ id: view.id, label: view.name, detail: plural(view.connectionIds.length, 'connection') }))];
  return <div className="collection-toolbar">
    <MenuSelect label="Collection" items={items} selected={selected} onSelect={onSelect}
      search={(state.data?.collections.length ?? 0) > 8} searchLabel="Search collections" disabled={!state.data} />
    <ManageCollections state={state} />
  </div>;
}

export function ManageCollections({ state }: { state: ReturnType<typeof useCollections> }) {
  const { data, error, write } = state;
  const [open, setOpen] = useState(false);
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [members, setMembers] = useState<string[]>([]);
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const collection = data?.collections.find(item => item.id === id);

  function edit(next?: Collection) {
    setId(next?.id ?? '');
    setName(next?.name ?? '');
    setMembers(next?.connectionIds ?? []);
    setFailure('');
  }

  async function save(deleting = false) {
    setBusy(true);
    setFailure('');
    try {
      if (deleting) await write('DELETE', id);
      else await write(id ? 'PATCH' : 'POST', id || undefined, {
        name,
        add: members.filter(member => !collection?.connectionIds.includes(member)),
        remove: collection?.connectionIds.filter(member => !members.includes(member)) ?? [],
      });
      setOpen(false);
    } catch {
      setFailure(deleting ? 'The collection could not be deleted.' : 'The collection could not be saved.');
    } finally { setBusy(false); }
  }

  return <>
    {error && <p role="alert" className="error">{error}</p>}
    <Button disabled={!data} onClick={() => { edit(); setOpen(true); }}>Manage collections</Button>
    {open && data && <Modal title="Manage collections" open onClose={() => { if (!busy) setOpen(false); }}>
      <form className="collection-editor" onSubmit={event => { event.preventDefault(); void save(); }}>
        <label>Collection<Select value={id} onChange={event => edit(data.collections.find(item => item.id === event.target.value))}>
          <option value="">New collection</option>
          {data.collections.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select></label>
        <label>Collection name<Input required value={name} onChange={event => setName(event.target.value)} /></label>
        <fieldset><legend>Connections</legend>
          {data.connections.map(connection => <label key={connection.id}>
            <Input type="checkbox" checked={members.includes(connection.id)}
              onChange={event => setMembers(event.target.checked ? [...members, connection.id] : members.filter(member => member !== connection.id))} />
            {connection.name}
          </label>)}
        </fieldset>
        {failure && <p role="alert" className="error">{failure}</p>}
        <div className="actions">
          <Button type="submit" variant="primary" disabled={busy}>Save collection</Button>
          {data.canDelete && collection && <Button type="button" disabled={busy}
            onClick={() => { if (window.confirm(`Delete ${collection.name}?`)) void save(true); }}>Delete collection</Button>}
        </div>
      </form>
    </Modal>}
  </>;
}

export function scopeLineage(data: LineageGraphData, members: string[], knownConnections: Set<string>) {
  const memberIds = new Set(members);
  const datasets = new Map(data.datasets.map(dataset => [dataset.assetId, dataset]));
  const fields = new Map(data.fields.map(field => [field.assetId, field]));
  const datasetFor = (id: string) => datasets.get(fields.get(id)?.datasetId ?? id);
  const inScope = (id: string) => memberIds.has(datasetFor(id)?.sourceId ?? '');
  const end = (id: string) => {
    const dataset = datasetFor(id);
    const field = fields.get(id);
    return `${dataset?.sourceName} · ${dataset?.name}${field ? `.${field.name}` : ''}`;
  };
  const within = (edge: LineageGraphData['tableEdges'][number]) => inScope(edge.from) && inScope(edge.to);
  const boundary = new Set<string>();
  const outside = [...data.tableEdges, ...data.columnEdges].filter(edge => inScope(edge.from) !== inScope(edge.to));
  for (const edge of outside) {
    const id = inScope(edge.from) ? edge.from : edge.to;
    boundary.add(id);
    boundary.add(fields.get(id)?.datasetId ?? id);
  }
  return {
    data: {
      datasets: data.datasets.filter(dataset => inScope(dataset.assetId)),
      fields: data.fields.filter(field => inScope(field.assetId)),
      gaps: data.gaps.filter(gap => inScope(gap.assetId)),
      tableEdges: data.tableEdges.filter(within),
      columnEdges: data.columnEdges.filter(within),
    },
    boundary,
    outside: outside.filter(edge => [edge.from, edge.to].every(id => knownConnections.has(datasetFor(id)?.sourceId ?? '')))
      .map(edge => ({ ...edge, fromLabel: end(edge.from), toLabel: end(edge.to) })),
  };
}

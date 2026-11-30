import React, { useMemo, useState } from 'react';
import { Button, ChoiceSegments, Input } from '@scaleinsyght/ui';
import { MODES, type Mode } from './connector-controls.js';

/** One object from the source's catalog, read before the connection is activated (no profiling, no samples). */
export type CatalogObject = { qualifiedName: string; type: string };
const TYPE_WORDS: Record<string, [string, string]> = { table: ['table', 'tables'], view: ['view', 'views'], materialized_view: ['materialized view', 'materialized views'], procedure: ['procedure', 'procedures'], function: ['function', 'functions'], sheet: ['sheet', 'sheets'] };
const count = (n: number, type: string) => { const [one, many] = TYPE_WORDS[type] ?? [type, type]; return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`; };
export const schemaOf = (name: string) => (name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : 'Objects');
const shortName = (name: string) => (name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name);

/**
 * The add flow's scope step (CLAUDE.md 10.1: a short scope step when adding a connector; Controls holds the rest).
 * Schemas, each expandable to its objects, set to Profile and query, List only or Exclude. Nothing is profiled
 * that is not set to Profile and query here; list-only and excluded objects are recorded by name and type only.
 */
export function ScopeStep({ objects, modes, onChange }: { objects: CatalogObject[]; modes: Record<string, Mode>; onChange: (next: Record<string, Mode>) => void }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState('');
  const schemas = useMemo(() => {
    const grouped = new Map<string, CatalogObject[]>();
    for (const object of objects) grouped.set(schemaOf(object.qualifiedName), [...(grouped.get(schemaOf(object.qualifiedName)) ?? []), object]);
    return [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [objects]);
  const mode = (name: string): Mode => modes[name] ?? 'profile';
  const set = (names: string[], value: Mode) => onChange({ ...modes, ...Object.fromEntries(names.map((name) => [name, value])) });
  const totals = (['profile', 'list_only', 'exclude'] as Mode[]).map((value) => objects.filter((object) => mode(object.qualifiedName) === value).length);
  const needle = filter.trim().toLowerCase();
  return <div className="scope-step">
    <p className="scope-step__totals" aria-live="polite">{totals[0]!.toLocaleString('en-US')} to profile · {totals[1]!.toLocaleString('en-US')} list only · {totals[2]!.toLocaleString('en-US')} excluded</p>
    {objects.length > 12 && <Input aria-label="Find an object" placeholder="Find a table or view" value={filter} onChange={(event) => setFilter(event.target.value)} />}
    <ul className="scope-step__schemas">
      {schemas.map(([schema, members]) => {
        const shown = needle ? members.filter((object) => object.qualifiedName.toLowerCase().includes(needle)) : members;
        if (!shown.length) return null;
        const values = new Set(members.map((object) => mode(object.qualifiedName)));
        const expanded = Boolean(open[schema] || needle);
        const types = [...new Set(members.map((object) => object.type))].map((type) => count(members.filter((object) => object.type === type).length, type)).join(' · ');
        return <li key={schema}>
          <div className="scope-step__row">
            <Button type="button" variant="ghost" className="scope-step__toggle" aria-expanded={expanded} onClick={() => setOpen({ ...open, [schema]: !open[schema] })}>
              <span aria-hidden="true">{expanded ? '▾' : '▸'}</span><strong>{schema}</strong><span className="scope-step__meta">{types}{values.size > 1 ? ' · mixed' : ''}</span>
            </Button>
            <ChoiceSegments label={`Scope for ${schema}`} options={MODES} value={(values.size === 1 ? [...values][0] : '') as Mode} onChange={(value) => set(members.map((object) => object.qualifiedName), value)} />
          </div>
          {expanded && <ul className="scope-step__objects">{shown.map((object) => <li key={object.qualifiedName} className="scope-step__row">
            <span><code>{shortName(object.qualifiedName)}</code> <span className="scope-step__meta">{TYPE_WORDS[object.type]?.[0] ?? object.type}</span></span>
            <ChoiceSegments label={`Scope for ${object.qualifiedName}`} options={MODES} value={mode(object.qualifiedName)} onChange={(value) => set([object.qualifiedName], value)} />
          </li>)}</ul>}
        </li>;
      })}
    </ul>
  </div>;
}

/** Activation stores only the choices that differ from the default (Profile and query); Controls shows them as overrides. */
export function scopeRules(objects: CatalogObject[], modes: Record<string, Mode>) {
  return objects.filter((object) => (modes[object.qualifiedName] ?? 'profile') !== 'profile').map((object) => ({ qualifiedName: object.qualifiedName, objectType: object.type, scopeMode: modes[object.qualifiedName]! }));
}

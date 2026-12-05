/** Decision 88: one schema's objects a profile found but did not profile, waiting for a person's choice. */
export type HeldObjects = { findingId: string; schema: string; newSchema: boolean; objects: number; tables: number; views: number };
export type NewObjectsChoice = 'profile' | 'list_only' | 'exclude';

const count = (value: number) => value.toLocaleString('en-US');
const plural = (value: number, word: string) => `${count(value)} ${value === 1 ? word : `${word}s`}`;

/** "273 tables", "270 tables and 3 views" or "2 objects": what the schema holds, by type. */
export function heldCounts(item: Pick<HeldObjects, 'objects' | 'tables' | 'views'>): string {
  if (item.tables + item.views !== item.objects) return plural(item.objects, 'object');
  if (!item.views) return plural(item.tables, 'table');
  if (!item.tables) return plural(item.views, 'view');
  return `${plural(item.tables, 'table')} and ${plural(item.views, 'view')}`;
}

/** The question, in the same words everywhere it is asked. */
export function heldQuestion(sourceName: string, item: Pick<HeldObjects, 'schema' | 'newSchema' | 'objects' | 'tables' | 'views'>): string {
  const schema = item.schema || 'no schema';
  return item.newSchema
    ? `New schema found in ${sourceName}: ${schema}, ${heldCounts(item)}. Profile it, list only, or exclude?`
    : `New objects found in ${sourceName}: ${heldCounts(item)} in ${schema}. Profile them, list only, or exclude?`;
}

export const CHOICE_DONE: Record<NewObjectsChoice, string> = { profile: 'Profiling', list_only: 'Listed only', exclude: 'Excluded' };

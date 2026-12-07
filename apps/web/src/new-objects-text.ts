/**
 * Decision 88 (5 Dec 2026, amended 7 Dec 2026): alerts about new schemas and objects a profile found. Inside scope they
 * are profiled and the person is told; outside scope (or held by Controls) they are recorded by name and type only and
 * the person is asked. The same words on the connector card, the Profile page, the Approval matrix and notifications.
 */
export type NewObjectsStatus = 'profiled' | 'outside' | 'held' | 'recorded' | 'inaccessible';
export type NewObjectsChoice = 'keep' | 'list_only' | 'exclude' | 'profile' | 'ignore';
export type NewObjectsAlert = { findingId: string; schema: string; status: NewObjectsStatus; newSchema: boolean; objects: number; tables: number; views: number; functions?: number; procedures?: number; foundAt: string };

/** The three actions for each status, first one primary. */
export const CHOICE_LABELS: Record<NewObjectsStatus, Array<[NewObjectsChoice, string]>> = {
  profiled: [['keep', 'Keep'], ['list_only', 'List only from now on'], ['exclude', 'Exclude from now on']],
  outside: [['profile', 'Add to scope and profile'], ['list_only', 'List only'], ['ignore', 'Ignore']],
  held: [['profile', 'Add to scope and profile'], ['list_only', 'List only'], ['ignore', 'Ignore']],
  // Functions and procedures have no scope of their own: they are recorded (they matter for lineage) and acknowledged.
  recorded: [['keep', 'OK']],
  inaccessible: [['keep', 'OK']],
};
export const CHOICE_DONE: Record<NewObjectsChoice, string> = { keep: 'Acknowledged', list_only: 'Listed only', exclude: 'Excluded', profile: 'Added and profiling', ignore: 'Ignored' };

const count = (value: number) => value.toLocaleString('en-US');
const plural = (value: number, word: string) => `${count(value)} ${value === 1 ? word : `${word}s`}`;

/** "273 views", "270 tables and 3 views", "1 function": what was found, by its real type. */
export function newObjectCounts(item: Pick<NewObjectsAlert, 'objects' | 'tables' | 'views' | 'functions' | 'procedures'>): string {
  const parts = ([[item.tables, 'table'], [item.views, 'view'], [item.functions ?? 0, 'function'], [item.procedures ?? 0, 'procedure']] as Array<[number, string]>)
    .filter(([value]) => value > 0).map(([value, word]) => plural(value, word));
  if (!parts.length || parts.length > 2 || (item.tables + item.views + (item.functions ?? 0) + (item.procedures ?? 0)) !== item.objects) return plural(item.objects, 'object');
  return parts.join(' and ');
}

/** One alert in plain words, e.g. "New schema found in test_emr: sales_semantic, 273 views, profiled on 5 Dec." */
export function newObjectsText(sourceName: string, item: Pick<NewObjectsAlert, 'schema' | 'status' | 'newSchema' | 'objects' | 'tables' | 'views' | 'functions' | 'procedures' | 'foundAt'>): string {
  const schema = item.schema || 'no schema';
  const what = item.newSchema ? `New schema found in ${sourceName}: ${schema}, ${newObjectCounts(item)}` : `New objects found in ${sourceName}: ${newObjectCounts(item)} in ${schema}`;
  const them = item.newSchema ? 'it' : item.objects === 1 ? 'it' : 'them';
  const day = new Date(item.foundAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  if (item.status === 'recorded') return `${item.newSchema ? `New schema found in ${sourceName}: ${schema}, ${newObjectCounts(item)}` : `New ${newObjectCounts(item)} in ${schema} found in ${sourceName}`}, recorded on ${day} for lineage.`;
  if (item.status === 'profiled') return `${what}, profiled on ${day}.`;
  if (item.status === 'inaccessible') return `${what}, not readable by this login; grant access to profile ${them}.`;
  if (item.status === 'held') return `${what}, held until approved: add ${them} to scope?`;
  return `${what}, not in scope: add ${them}?`;
}

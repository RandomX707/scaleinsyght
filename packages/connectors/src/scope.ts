import type { ConnectorScope, ScopeMode } from './index.js';

export type NameScopeRule = {pattern:string;mode:ScopeMode;reason:string};
export type ColumnScopeRule = {qualifiedName:string;mode:'mask'|'exclude'};
export type ControlsPolicy = {
  groups: Record<string, ScopeMode>;
  nameRules: NameScopeRule[];
  columnRules: ColumnScopeRule[];
  /** Decision 88: 'rules' (default) profiles new objects inside scope; 'approve' holds them until approved. */
  newObjects: 'approve'|'rules'|'ignore';
  leavingScope: 'keep';
  approval: boolean;
  /** Snowflake (decision 73): the nightly run may resume a suspended warehouse. Off when absent. */
  resumeWarehouseForNightly?: boolean;
};

function matches(pattern: string, name: string): boolean {
  const expression=pattern.split('*').map(part=>part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('.*');
  return new RegExp(`^${expression}$`,'i').test(name);
}

/** Apply exact overrides first, then the first matching name rule, then the group default. */
export function objectScope(scope: ConnectorScope | undefined, name: string, type: string): ScopeMode {
  if (scope?.exclude?.includes(name)) return 'exclude';
  if (scope?.listOnly?.includes(name)) return 'list_only';
  if (scope?.profile?.includes(name)) return 'profile';
  const policy=scope?.policy;
  const rule=policy?.nameRules.find(entry=>matches(entry.pattern,name));
  // Decision 88 (amended 7 Dec 2026): a new object takes the scope it falls in (profiled if inside scope), unless the
  // connection's Controls say "Hold new objects until approved" (newObjects 'approve'; 'ignore' holds too, unasked):
  // then an object the connection did not know (saved Controls' list, or the baseline from its last completed
  // profile) is recorded by name and type only, unless a name rule excludes it.
  if (scope?.knownObjects && !scope.knownObjects.has(name) && policy && policy.newObjects!=='rules') {
    return rule?.mode==='exclude'?'exclude':'list_only';
  }
  if (!policy) return scope?.profile?.length ? 'exclude' : 'profile';
  return rule?.mode??policy.groups[type]??'profile';
}

export function columnScope(scope: ConnectorScope | undefined, table: string, column: string) {
  return scope?.policy?.columnRules.find(rule=>rule.qualifiedName===`${table}.${column}`)?.mode;
}

import type { ConnectorScope, ScopeMode } from './index.js';

export type NameScopeRule = {pattern:string;mode:ScopeMode;reason:string};
export type ColumnScopeRule = {qualifiedName:string;mode:'mask'|'exclude'};
export type ControlsPolicy = {
  groups: Record<string, ScopeMode>;
  nameRules: NameScopeRule[];
  columnRules: ColumnScopeRule[];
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
  // Decision 88: an object the connection did not know before (saved Controls' list, or else the baseline from its last
  // completed profile) is held whether or not Controls were ever saved: recorded by name and type, never profiled.
  // "Apply name rules automatically" lets a matching name rule decide; otherwise only an excluding rule applies.
  if (scope?.knownObjects && !scope.knownObjects.has(name)) {
    if ((policy?.newObjects??'approve')==='rules') return rule?.mode??'list_only';
    return rule?.mode==='exclude'?'exclude':'list_only';
  }
  if (!policy) return scope?.profile?.length ? 'exclude' : 'profile';
  return rule?.mode??policy.groups[type]??'profile';
}

export function columnScope(scope: ConnectorScope | undefined, table: string, column: string) {
  return scope?.policy?.columnRules.find(rule=>rule.qualifiedName===`${table}.${column}`)?.mode;
}

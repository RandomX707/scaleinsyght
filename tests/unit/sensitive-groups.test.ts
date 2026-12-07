import { expect, it } from 'vitest';
import { groupSensitiveFields } from '../../apps/web/src/sensitive-groups.js';

const field = (object: string, column: string, tags: string[], type: 'table' | 'view' = 'table', builtOn: string[] = []) =>
  ({ qualified_name: `${object}.${column}`, sensitivity_tags: tags, sensitivity_evidence: [], object_name: object, object_type: type, built_on: builtOn });
const shape = (groups: ReturnType<typeof groupSensitiveFields>) => groups.map((group) => group.objects.map((item) => `${item.name}:${item.type}`));

it('never merges unrelated tables that share tagged column names (4284, 7 Dec 2026: one group of 226 objects)', () => {
  // Three tables with the same tagged column "name": three groups, however alike.
  expect(shape(groupSensitiveFields([field('emr.link_info', 'name', ['personal']), field('emr.providers', 'name', ['personal']), field('emr.patients', 'name', ['personal'])])))
    .toEqual([['emr.link_info:table'], ['emr.patients:table'], ['emr.providers:table']]);
});

it('merges a view only with the table it is built on: the same name in another schema, or its parsed lineage', () => {
  const groups = groupSensitiveFields([
    field('emr.link_info', 'name', ['personal']), field('emr.link_info', 'phone', ['personal']),
    field('semantic.link_info', 'name', ['personal'], 'view'), field('semantic.link_info', 'phone', ['personal'], 'view'),
    // Built on emr.patients by parsed lineage, though named differently.
    field('emr.patients', 'patient_id', ['identifier']), field('semantic.people', 'patient_id', ['identifier'], 'view', ['emr.patients']),
    // Same tagged columns as emr.providers but not built on it, and no table of its name: on its own.
    field('emr.providers', 'name', ['personal']), field('semantic.contacts', 'name', ['personal'], 'view'),
    // Same name as a table but different tags: on its own.
    field('emr.orders', 'order_id', ['identifier']), field('semantic.orders', 'order_id', ['identifier', 'personal'], 'view'),
  ]);
  expect(shape(groups)).toEqual([
    ['emr.link_info:table', 'semantic.link_info:view'], ['emr.orders:table'], ['emr.patients:table', 'semantic.people:view'], ['emr.providers:table'],
    ['semantic.contacts:view'], ['semantic.orders:view']]);
  expect(groups[0]!.fields.map((item) => item.qualified_name)).toEqual(['emr.link_info.name', 'emr.link_info.phone']);
});

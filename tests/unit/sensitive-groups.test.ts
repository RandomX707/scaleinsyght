import { expect, it } from 'vitest';
import { groupSensitiveFields } from '../../apps/web/src/sensitive-groups.js';

const field = (object: string, column: string, tags: string[], type: 'table' | 'view' = 'table') =>
  ({ qualified_name: `${object}.${column}`, sensitivity_tags: tags, sensitivity_evidence: [], object_name: object, object_type: type });

it('groups tagged fields by object and shows a view with the same tagged columns as its table once', () => {
  const groups = groupSensitiveFields([
    field('emr.link_info', 'name', ['personal']), field('emr.link_info', 'phone', ['personal']),
    field('semantic.link_info', 'name', ['personal'], 'view'), field('semantic.link_info', 'phone', ['personal'], 'view'),
    field('emr.patients', 'patient_id', ['identifier']),
    // Same columns but a different tag: not merged.
    field('semantic.patients', 'patient_id', ['identifier', 'personal'], 'view'),
  ]);
  expect(groups.map((group) => ({ objects: group.objects.map((item) => `${item.name}:${item.type}`), fields: group.fields.map((item) => item.qualified_name) }))).toEqual([
    { objects: ['emr.link_info:table', 'semantic.link_info:view'], fields: ['emr.link_info.name', 'emr.link_info.phone'] },
    { objects: ['emr.patients:table'], fields: ['emr.patients.patient_id'] },
    { objects: ['semantic.patients:view'], fields: ['semantic.patients.patient_id'] },
  ]);
});

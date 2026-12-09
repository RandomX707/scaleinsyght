import { describe, expect, it } from 'vitest';
import { chooseHomes } from '@scaleinsyght/profiler';

// 9 Dec 2026, found on 4284 (test_emr, 36 fields referencing 2 to 5 tables): every discovery rewrites its REFERENCES rows
// (ON CONFLICT DO UPDATE), so the database returned a field's references in a different order each run and the last one
// became the field's home table. The home decides which entities K20 step 2 links and the unbroken-run rule, and it is
// part of the match signature. The choice must depend only on the references, never on their order.
type Reference = Parameters<typeof chooseHomes>[0][number];
const permutations = <T,>(items: T[]): T[][] => items.length <= 1 ? [items] : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
const visits = 'f-visits-patient-ref';
const references: Reference[] = [
  { from: visits, to: 'f-patients-archive-id', toName: 'public.patients_archive.patient_id', declared: true, confidence: 1 },
  { from: visits, to: 'f-patients-id', toName: 'public.patients.patient_id', declared: true, confidence: 1 },
  { from: visits, to: 'f-people-id', toName: 'public.people.person_id', declared: false, confidence: 0.99 },
  { from: 'f-orders-patient', to: 'f-patients-id', toName: 'public.patients.patient_id', declared: true, confidence: 1 },
];
const all = () => true;

describe('ID agent home table', () => {
  it('k20_a_field_referencing_several_tables_gets_the_same_home_in_any_order', () => {
    const homes = permutations(references).map((order) => JSON.stringify([...chooseHomes(order, all)].sort()));
    expect(new Set(homes).size).toBe(1);
  });

  it('k20_home_prefers_a_field_of_this_source_then_declared_then_confidence_then_name', () => {
    expect(chooseHomes(references, all).get(visits)).toBe('f-patients-id');
    expect(chooseHomes(references, (id) => id !== 'f-patients-id').get(visits)).toBe('f-patients-archive-id');
    expect(chooseHomes(references, (id) => id === 'f-people-id').get(visits)).toBe('f-people-id');
    const inferredOnly = references.filter((item) => item.from === visits).map((item) => ({ ...item, declared: false, confidence: item.to === 'f-patients-archive-id' ? 0.99 : 0.98 }));
    expect(chooseHomes(inferredOnly, all).get(visits)).toBe('f-patients-archive-id');
    // A field that is only referenced is its own home; one that also references another takes that one.
    expect(chooseHomes(references, all).get('f-patients-id')).toBe('f-patients-id');
    expect(chooseHomes([{ from: 'a', to: 'b', toName: 'x.b', declared: true, confidence: 1 }, { from: 'b', to: 'c', toName: 'x.c', declared: true, confidence: 1 }], all).get('b')).toBe('c');
  });
});

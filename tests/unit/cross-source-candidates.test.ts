import { describe, expect, it } from 'vitest';
import { questionTables } from '../../apps/api/src/catalog-selection.js';
import { selectCrossCandidates, type CrossSourceCandidate } from '../../apps/api/src/cross-source-planner.js';

// K23: the planner is offered the SAME_AS pairs that touch the tables the question points at, sorted by a stable key and
// only then capped; pairs over the cap are counted, never dropped silently. Before, the top eight by confidence were
// offered, so a 0.98 pair the question needed was cut by ten 1.0 pairs elsewhere.
const assets = (schema: string, tables: Record<string, string[]>) => Object.entries(tables).map(([table, columns]) => ({ qualified_name: `${schema}.${table}`, columns: columns.map((name) => ({ name, label: null })) }));
const pg = assets('public', { encounters: ['encounter_id', 'department_id', 'patient_id', 'provider_id'], orders: ['order_id', 'encounter_id', 'amount'], patients: ['patient_id', 'mrn'], providers: ['provider_id', 'department_id'], departments: ['department_id', 'department_name'] });
const ms = assets('dbo', { encounters: ['encounter_id', 'department_id', 'patient_id', 'provider_id'], orders: ['order_id', 'encounter_id', 'amount', 'order_type'], patients: ['patient_id', 'mrn'], providers: ['provider_id', 'department_id'], departments: ['department_id', 'department_name'] });
let id = 0;
const pair = (left: string, right: string, confidence: number, flipped = false): CrossSourceCandidate => {
  const a = { source_index: 0, source_id: 'p', field_id: `f${++id}`, column: left }; const b = { source_index: 1, source_id: 's', field_id: `f${++id}`, column: right };
  return { assertion_id: `a${id}`, relationship_type: 'SAME_AS', review_status: 'unreviewed', verification: 'unverified', confidence, current: true, left: flipped ? b : a, right: flipped ? a : b, key_type: 'text' } as unknown as CrossSourceCandidate;
};
// Ten full-overlap pairs on other tables (some stored the other way round), and the question's 0.98 pair.
const elsewhere = [['public.patients.patient_id', 'dbo.patients.patient_id'], ['public.patients.mrn', 'dbo.patients.mrn'], ['public.providers.provider_id', 'dbo.providers.provider_id'],
  ['public.departments.department_id', 'dbo.departments.department_id'], ['public.providers.department_id', 'dbo.providers.department_id'], ['public.patients.patient_id', 'dbo.encounters.patient_id'],
  ['public.providers.provider_id', 'dbo.encounters.provider_id'], ['public.departments.department_id', 'dbo.providers.department_id'], ['public.patients.mrn', 'dbo.patients.patient_id'],
  ['public.providers.department_id', 'dbo.departments.department_id']].map(([l, r], index) => pair(l!, r!, 1, index % 2 === 1));
const wanted = pair('public.encounters.encounter_id', 'dbo.orders.encounter_id', 0.98, true);
const question = 'Using a left join, how many postgresql encounters had no matching sql server charge by encounter department?';
const located = [questionTables({ question, assets: pg }), questionTables({ question, assets: ms })];
const catalogTables = [new Set(pg.map((asset) => asset.qualified_name)), new Set(ms.map((asset) => asset.qualified_name))];

describe('cross-source candidates offered to the planner (K23)', () => {
  it('a tenant with more than eight high-confidence pairs elsewhere still offers the question\'s pair', () => {
    const { offered, omitted } = selectCrossCandidates({ candidates: [...elsewhere, wanted], questionTables: located, catalogTables });
    expect(offered.map((item) => `${item.left.column} = ${item.right.column}`)).toContain('public.encounters.encounter_id = dbo.orders.encounter_id');
    // Oriented by the question's source order and sorted by columns, whatever the stored direction or input order.
    expect(offered.every((item) => item.left.source_index === 0)).toBe(true);
    expect(selectCrossCandidates({ candidates: [wanted, ...[...elsewhere].reverse()], questionTables: located, catalogTables })).toEqual({ offered, omitted });
    expect(omitted).toBe(0);
  });
  it('pairs over the cap are counted, not dropped silently', () => {
    const many = Array.from({ length: 11 }, (_, index) => pair(`public.encounters.c${String(index).padStart(2, '0')}`, `dbo.encounters.c${String(index).padStart(2, '0')}`, 1));
    const wide = [assets('public', { encounters: many.map((item) => item.left.column.split('.').at(-1)!) }), assets('dbo', { encounters: many.map((item) => item.right.column.split('.').at(-1)!) })];
    const result = selectCrossCandidates({ candidates: many, questionTables: [questionTables({ question, assets: wide[0]! }), questionTables({ question, assets: wide[1]! })],
      catalogTables: wide.map((list) => new Set(list.map((asset) => asset.qualified_name))) });
    expect(result.offered).toHaveLength(8);
    expect(result.omitted).toBe(3);
  });
  it('lists exact and strongest matches first, so more pairs cannot push the real key out of view (K20)', () => {
    // Eleven pairs touch the question's tables; the exact key sorts last by name and would have been cut at eight.
    const weaker = Array.from({ length: 10 }, (_, index) => ({ ...pair(`public.encounters.a${index}`, `dbo.encounters.a${index}`, 0.95), overlap: 0.5 }));
    const exact = { ...pair('public.encounters.zz_encounter_id', 'dbo.orders.zz_encounter_id', 1), overlap: 1 };
    const contained = { ...pair('public.encounters.zy_encounter_id', 'dbo.orders.zy_encounter_id', 1), overlap: 0.8 };
    const tables = [new Set(['public.encounters']), new Set(['dbo.encounters', 'dbo.orders'])];
    const { offered, omitted } = selectCrossCandidates({ candidates: [...weaker, contained, exact], questionTables: tables, catalogTables: tables });
    expect(offered[0]!.left.column).toBe('public.encounters.zz_encounter_id');
    expect(offered[1]!.left.column).toBe('public.encounters.zy_encounter_id');
    expect(offered).toHaveLength(8); expect(omitted).toBe(4);
  });
  it('a pair joining two different tables the question names comes before twins of one table (the left-join case)', () => {
    // Nine exact twins on the question's tables, and the subset key encounters to orders (overlap 0.62).
    const twins = Array.from({ length: 9 }, (_, index) => ({ ...pair(`public.encounters.k${index}`, `dbo.encounters.k${index}`, 1), overlap: 1 }));
    const key = { ...pair('public.encounters.encounter_id', 'dbo.orders.encounter_id', 1), overlap: 0.62 };
    const tables = [new Set(['public.encounters', 'public.orders']), new Set(['dbo.encounters', 'dbo.orders'])];
    const { offered } = selectCrossCandidates({ candidates: [...twins, key], questionTables: tables, catalogTables: tables, namedTables: tables });
    expect(offered[0]).toMatchObject({ left: { column: 'public.encounters.encounter_id' }, right: { column: 'dbo.orders.encounter_id' } });
  });
});

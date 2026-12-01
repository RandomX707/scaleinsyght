import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { crossSourceResponseSchema, decodeCrossSourceJoin, describeCrossSourceJoin, type CrossSourceCandidate } from '../../apps/api/src/cross-source-planner.js';
import type { PlannerCatalog, PlanDeclaration } from '../../apps/api/src/structured-planner.js';

// The recorded cross-source requests of 1 Dec 2026 that failed (tests/fixtures/model-replay). Structural metadata only.
const recording = (hash: string) => JSON.parse(readFileSync(`tests/fixtures/model-replay/${hash}.json`, 'utf8')) as { request: { messages: Array<{ role: string; content: string }>; response_format: unknown }; response: { content: string } };
const catalogOf = (hash: string) => (JSON.parse(recording(hash).request.messages.find((message) => message.role === 'user')!.content) as { metadata: { structural: { sources: PlannerCatalog } } }).metadata.structural.sources;
// The pair the questions need: PostgreSQL encounters to SQL Server orders (the testbed's "charges"), on encounter_id.
// Recordings hold normalised placeholders (⟨uuid:2⟩); the decoded plan needs real ids, so fixed ones stand in.
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const pair = (assertion_id: string): CrossSourceCandidate => ({ assertion_id, relationship_type: 'SAME_AS', review_status: 'unreviewed', verification: 'unverified', confidence: 0.98, current: true, key_type: 'text',
  left: { source_index: 0, source_id: id(1), field_id: id(2), column: 'public.encounters.encounter_id' }, right: { source_index: 1, source_id: id(3), field_id: id(4), column: 'dbo.orders.encounter_id' } });

describe('recorded cross-source failures', () => {
  it('K24: the inner-join question was offered the pair without its keys, and now sees them', () => {
    // "How many charge lines ... for linked postgresql encounters": the model answered that no SAME_AS assertion
    // linking encounters to charges was listed. The pair was offered, but only as an opaque id.
    const inner = recording('19edc0418a10992feefe12bf392fdb8d');
    expect(JSON.parse(inner.response.content).declaration.conditions.join(' ')).toMatch(/SAME_AS assertion/);
    expect(JSON.stringify(inner.request.response_format)).not.toContain('"enum":["dbo.orders.encounter_id"]');
    const schema = JSON.stringify(crossSourceResponseSchema(catalogOf('19edc0418a10992feefe12bf392fdb8d'), [pair('⟨uuid:2⟩')]));
    expect(schema).toContain('"left_key":{"type":"string","enum":["public.encounters.encounter_id"]}');
    expect(schema).toContain('"right_key":{"type":"string","enum":["dbo.orders.encounter_id"]}');
  });

  it('K19: the disclosure question\'s join requirement is applied by the join type, not parsed as a filter', () => {
    const hash = 'e16e8790495f594e04e7be8db8033dc0';
    const recorded = JSON.parse(recording(hash).response.content) as { declaration: PlanDeclaration; cross_source_join: Record<string, unknown> };
    const [requirement] = recorded.declaration.conditions;
    expect(requirement).toBe('At least one matching SQL Server charge in each department and order type group');
    const catalog = catalogOf(hash);
    expect(recorded.cross_source_join.assertion_id).toBe('⟨uuid:2⟩');
    const candidate = pair(id(5));
    const keys = { assertion_id: id(5), left_key: candidate.left.column, right_key: candidate.right.column };
    // As recorded (the requirement in prose only), it is refused as an unreadable filter: the failure seen on 1 Dec.
    expect(() => decodeCrossSourceJoin({ ...recorded.cross_source_join, ...keys, join_requirements: [] }, recorded.declaration, catalog, [candidate])).toThrow('cross_source_filter_unsupported');
    // Named as a join requirement, the inner join applies it and no filter is added.
    const join = decodeCrossSourceJoin({ ...recorded.cross_source_join, ...keys, join_requirements: [requirement] }, recorded.declaration, catalog, [candidate]);
    expect(join).toMatchObject({ kind: 'inner', metric: 'matched_left_keys', right_group: 'dbo.orders.order_type' });
    expect(join.filters).toBeUndefined();
  });

  it('K26 negative test: a question about SQL Server "charges" (no such table) is declined, naming the missing table', () => {
    // Recorded with the key columns offered (K24): the encounter-to-orders pair was visible, and the planner still did
    // not guess that "charges" meant dbo.orders. It declined and said why.
    const decline = recording('20690aac37107eaaf9f0679311cff562');
    expect(JSON.stringify(decline.request.response_format)).toContain('"right_key":{"enum":["dbo.orders.encounter_id"],"type":"string"}');
    const plan = JSON.parse(decline.response.content) as { cross_source_join: unknown; declaration: PlanDeclaration };
    expect(plan.cross_source_join).toBeNull();
    expect(plan.declaration.answerable).toBe(false);
    expect(plan.declaration.conditions.join(' ')).toMatch(/SQL Server charges table/);
  });

  // The corrected questions (K26), recorded 1 Dec 2026 with key columns and join requirements in the plan.
  const corrected = (hash: string) => {
    const plan = JSON.parse(recording(hash).response.content) as { declaration: PlanDeclaration; cross_source_join: Record<string, unknown> };
    return { plan, catalog: catalogOf(hash), join: { ...plan.cross_source_join, assertion_id: id(5) }, candidate: pair(id(5)) };
  };

  it('inner: a plan that declares only its keys as read now decodes; its typed groups and sum count as read', () => {
    // The prompt asked for "keys only in read_columns" and the model declared nothing else, so it was refused.
    const { plan, catalog, join, candidate } = corrected('1764694de87705b3576389aa657ea4ef');
    expect(plan.declaration.read_columns).toEqual(['public.encounters.encounter_id', 'dbo.orders.encounter_id']);
    const decoded = decodeCrossSourceJoin(join, plan.declaration, catalog, [candidate]);
    expect(decoded).toMatchObject({ kind: 'inner', metric: 'right_totals', left_group: 'public.encounters.department_id', right_amount: 'dbo.orders.amount' });
    expect(describeCrossSourceJoin(decoded)).toMatch(/grouped by public\.encounters\.department_id; summing dbo\.orders\.amount/);
    // A shown group must still be exposed.
    expect(() => decodeCrossSourceJoin(join, { ...plan.declaration, exposed_columns: [] }, catalog, [candidate])).toThrow('cross_source_projection_undeclared');
  });

  it('left: every row-matching condition must be listed as a join requirement; an unlisted one is refused as a filter', () => {
    const { plan, catalog, join, candidate } = corrected('210c7d9d009d0acc54ee06dd03352062');
    expect(plan.declaration.conditions).toEqual(['Match PostgreSQL encounters to SQL Server orders by encounter ID', 'Count only encounters with no matching order']);
    expect(() => decodeCrossSourceJoin(join, plan.declaration, catalog, [candidate])).toThrow('cross_source_filter_unsupported');
    const declaration = { ...plan.declaration, read_columns: [...plan.declaration.read_columns, 'public.encounters.department_id'] };
    expect(decodeCrossSourceJoin({ ...join, join_requirements: plan.declaration.conditions }, declaration, catalog, [candidate]))
      .toMatchObject({ kind: 'left', metric: 'unmatched_left', left_group: 'public.encounters.department_id' });
  });

  it('disclosure: the description the verifier checks names the groups (it said the plan did not group by them)', () => {
    const { plan, catalog, join, candidate } = corrected('778868c6dd9eab26d0860b6dfdfc3080');
    const decoded = decodeCrossSourceJoin(join, plan.declaration, catalog, [candidate]);
    expect(describeCrossSourceJoin(decoded)).toContain('grouped by public.encounters.department_id and dbo.orders.order_type');
  });
});

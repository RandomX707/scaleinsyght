import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { CATALOG_TABLE_LIMIT, PROVIDER_ENUM_LIMIT, countEnumValues, narrowToEnumBudget, selectCatalogTables } from '../../apps/api/src/catalog-selection.js';
import { plannerSchema } from '../../apps/api/src/structured-planner.js';

// K22: the provider rejects a structured-output schema with more than 1,000 enum values (HTTP 400,
// invalid_request_error). The planner only narrowed catalogs with more than 30 tables, so two sources of 12 and 7 tables
// (86 columns) produced 1,043-1,277 values and four development-set questions were rejected. This is the catalog of one
// of those rejected requests.
type Fixture = { question: string; rejected_enum_values: number; sources: Array<{ index: number; name: string; type: string; assets: Array<{ qualified_name: string; columns: Array<{ name: string; label: string | null; data_type: string; sensitivity_tags: string[] }> }> }>;
  relationships: Array<{ source_index: number; from_name: string; to_name: string; evidence_method: string; confidence_score: number }> };
const fixture = JSON.parse(readFileSync('tests/fixtures/k22-wide-two-source-catalog.json', 'utf8')) as Fixture;
const tableOf = (field: string) => field.slice(0, field.lastIndexOf('.'));
const joinsWithin = (chosen: Fixture['sources']) => fixture.relationships.filter((join) => { const kept = new Set(chosen[join.source_index]!.assets.map((asset) => asset.qualified_name)); return kept.has(tableOf(join.from_name)) && kept.has(tableOf(join.to_name)); });
const schemaFor = (chosen: Fixture['sources']) => plannerSchema(chosen as never, joinsWithin(chosen) as never, []);
const narrow = (limit: number, joinAllowance: number) => fixture.sources.map((source) => ({ ...source, assets: selectCatalogTables({ question: fixture.question, assets: source.assets,
  joins: fixture.relationships.filter((join) => join.source_index === source.index) as never, limit, joinAllowance }).assets }));

describe('planner response schema within the provider enum limit (K22)', () => {
  it('the rejected request was over the limit although neither source has more than 30 tables', () => {
    expect(fixture.rejected_enum_values).toBeGreaterThan(1000);
    expect(fixture.sources.every((source) => source.assets.length <= CATALOG_TABLE_LIMIT)).toBe(true);
    expect(countEnumValues(schemaFor(fixture.sources))).toBeGreaterThan(PROVIDER_ENUM_LIMIT);
  });
  it('narrowing now fits it within the budget and keeps the tables the question asks about', () => {
    const count = (chosen: Fixture['sources']) => countEnumValues(schemaFor(chosen));
    const fitted = narrowToEnumBudget(narrow, (chosen) => count(chosen) > PROVIDER_ENUM_LIMIT, count);
    expect(fitted).not.toBeNull();
    expect(count(fitted!)).toBeLessThanOrEqual(PROVIDER_ENUM_LIMIT);
    for (const source of fitted!) expect(source.assets.map((asset) => asset.qualified_name).some((name) => /orders/.test(name)), source.name).toBe(true);
  });
  it('a catalog already within the budget is left as it is', () => {
    const small = fixture.sources.map((source) => ({ ...source, assets: source.assets.slice(0, 3) }));
    const count = (chosen: Fixture['sources']) => countEnumValues(schemaFor(chosen));
    expect(narrowToEnumBudget(() => small, (chosen) => count(chosen) > PROVIDER_ENUM_LIMIT, count)).toBe(small);
  });
  it('a catalog that cannot fit even at five tables per source fails before any request is sent', () => {
    expect(narrowToEnumBudget(() => fixture.sources, () => true, () => PROVIDER_ENUM_LIMIT + 1)).toBeNull();
  });
});

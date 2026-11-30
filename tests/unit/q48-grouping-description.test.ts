import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { describePlan } from '../../apps/api/src/structured-planner.js';

/**
 * Q48 regression (known issue K18), from the final live run's recorded verification requests. The planner's plan was the
 * correct one (K16): orders joined to departments, grouped by department_id and shown by department_name. The verifier
 * rejected both recorded plans for our wording ("never merged") and an unchecked uniqueness claim. The fix states the key
 * and the label plainly; this test checks the new lines and the recorded verdicts, with no model call.
 */
type Recording = { purpose: string; request: { messages: Array<{ role: string; content: string }> }; response: { content: string } };
const recorded = (hash: string) => JSON.parse(readFileSync(`tests/fixtures/model-replay/${hash}.json`, 'utf8')) as Recording;
/** The "Plan:" line of a recorded verification request: the user message is JSON whose question carries it. */
const planLine = (hash: string) => { const user = recorded(hash).request.messages.find((message) => message.role === 'user')!; const question = (JSON.parse(user.content) as { question: string }).question;
  return /\nPlan: (.*)\nDoes this plan answer/.exec(question)?.[1] ?? null; };
const catalog = [{ name: 'PostgreSQL testbed', assets: [
  { qualified_name: 'public.orders', columns: [{ name: 'order_id', label: null }, { name: 'department_id', label: null }, { name: 'order_status', label: null }] },
  { qualified_name: 'public.departments', columns: [{ name: 'department_id', label: null }, { name: 'department_name', label: null }] },
] }] as never;
const intent = { kind: 'grouped_join', leftTable: 'public.orders', rightTable: 'public.departments', leftColumn: 'department_id', rightColumn: 'department_id', groupByTable: 'right',
  groupBy: 'department_name', groupKey: 'department_id', aggregate: { operation: 'count' }, filters: [{ column: 'order_status', operator: 'eq', value: 'placed' }], emptyGroups: 'zero', order: 'desc', limit: 100 };

describe('Q48: grouped by department id, shown by department name (K16, K18)', () => {
  it('describePlan now states the key and the label plainly, with no claim the verifier cannot check (fix of K18)', () => {
    // The recorded failing lines (both attempts of the final live run) are no longer produced.
    const keyed = describePlan([{ index: 0, intent, planned: intent } as never], catalog);
    const attached = describePlan([{ index: 0, intent, planned: Object.fromEntries(Object.entries(intent).filter(([key]) => key !== 'groupKey')) } as never], catalog);
    expect(keyed).not.toBe(planLine('0d02017a4231efb9011fbe3fd9aff730'));
    expect(attached).not.toBe(planLine('9e1e9c7782cd3f4775a07f7bf01b73e5'));
    // The model set the key: nothing it is given shows names are unique, so two groups may show the same name.
    expect(keyed).toBe("PostgreSQL testbed: the number of public.orders records, joined to public.departments, grouped by public.departments.department_id; department_name is shown as each group's label, so two groups may show the same department_name, including every public.departments record with none, counted as 0, where order_status eq \"placed\", all groups, sorted highest first");
    // Code attached the key from the profile (decision 45): the label is stated, nothing more.
    expect(attached).toBe("PostgreSQL testbed: the number of public.orders records, joined to public.departments, grouped by public.departments.department_id; department_name is shown as each group's label, including every public.departments record with none, counted as 0, where order_status eq \"placed\", all groups, sorted highest first");
    for (const text of [keyed, attached]) expect(text).not.toMatch(/never merged|exactly one|unique/i);
  });
  it('the verifier rejected both: one reading "never merged" against "by department name", one asking for uniqueness evidence it is not given', () => {
    const verdict = (hash: string) => JSON.parse(recorded(hash).response.content) as { answers_question: boolean; reason: string };
    expect(verdict('0d02017a4231efb9011fbe3fd9aff730')).toMatchObject({ answers_question: false, reason: expect.stringMatching(/same name would not be grouped together/) });
    expect(verdict('9e1e9c7782cd3f4775a07f7bf01b73e5')).toMatchObject({ answers_question: false, reason: expect.stringMatching(/does not establish that department names are unique/) });
    // The verification call is given structural metadata only: no statistics, so no uniqueness evidence.
    expect(JSON.stringify(recorded('9e1e9c7782cd3f4775a07f7bf01b73e5').request)).not.toMatch(/statistical|distinct_count|null_rate/);
  });
});

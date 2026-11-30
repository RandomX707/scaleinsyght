import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { describePlan } from '../../apps/api/src/structured-planner.js';

/**
 * Q48 regression (known issue K18), from the final live run's recorded verification requests. The planner's plan was the
 * correct one (K16): orders joined to departments, grouped by department_id and shown by department_name. describePlan
 * still tells the verifier so, word for word as recorded; the verifier rejected it anyway. This test rebuilds both
 * recorded "Plan:" lines from the decoded plan and checks the recorded verdicts, with no model call.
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
  it('describePlan still states the group key and the shown name, as recorded', () => {
    // Attempt 1: the model set the key itself.
    expect(describePlan([{ index: 0, intent, planned: intent } as never], catalog)).toBe(planLine('0d02017a4231efb9011fbe3fd9aff730'));
    // Attempt 2: code attached the key from the profile (decision 45), with the profile reason.
    const plannedWithoutKey = Object.fromEntries(Object.entries(intent).filter(([key]) => key !== 'groupKey'));
    expect(describePlan([{ index: 0, intent, planned: plannedWithoutKey } as never], catalog)).toBe(planLine('9e1e9c7782cd3f4775a07f7bf01b73e5'));
  });
  it('the verifier rejected both: one reading "never merged" against "by department name", one asking for uniqueness evidence it is not given', () => {
    const verdict = (hash: string) => JSON.parse(recorded(hash).response.content) as { answers_question: boolean; reason: string };
    expect(verdict('0d02017a4231efb9011fbe3fd9aff730')).toMatchObject({ answers_question: false, reason: expect.stringMatching(/same name would not be grouped together/) });
    expect(verdict('9e1e9c7782cd3f4775a07f7bf01b73e5')).toMatchObject({ answers_question: false, reason: expect.stringMatching(/does not establish that department names are unique/) });
    // The verification call is given structural metadata only: no statistics, so no uniqueness evidence.
    expect(JSON.stringify(recorded('9e1e9c7782cd3f4775a07f7bf01b73e5').request)).not.toMatch(/statistical|distinct_count|null_rate/);
  });
});

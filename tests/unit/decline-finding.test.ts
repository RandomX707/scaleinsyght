import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { declineFinding, declineMessage, type DeclineSource } from '../../apps/api/src/decline-finding.js';

// K26: the decline message names the question's words that match nothing in the sources asked about. Checked on the
// recorded declines: the planner input holds the question and the catalog of the sources asked about.
const recorded = (hash: string) => {
  const request = JSON.parse(readFileSync(`tests/fixtures/model-replay/${hash}.json`, 'utf8')).request as { messages: Array<{ role: string; content: string }> };
  const input = JSON.parse(request.messages.find((message) => message.role === 'user')!.content) as { question: string; metadata: { structural: { sources: DeclineSource[] } } };
  const question = /Question: ([\s\S]*?)\nPrior turns:/.exec(input.question)![1]!;
  return { question, sources: input.metadata.structural.sources };
};
const finding = (hash: string, vocabulary?: Record<string, string>) => declineFinding({ ...recorded(hash), vocabulary });

describe('decline finding (K26)', () => {
  it('the K26 negative question names "charges", which no SQL Server or PostgreSQL table or column matches', () => {
    const result = finding('20690aac37107eaaf9f0679311cff562')!;
    expect(result.terms).toEqual(['charges']);
    expect(declineMessage(result)).toMatch(/^No table or column in .+ or .+ matches "charges"\. Closest tables: /);
  });
  it('a vocabulary entry for the word means it is not named', () => {
    expect(finding('20690aac37107eaaf9f0679311cff562', { charge: 'SQL Server orders' })).toBeNull();
  });
  it('the K28 declines (inner and historical) name nothing: every content word matches a table or column', () => {
    expect(finding('b6f6733181007b461caa32d7091b7f12')).toBeNull();
    expect(finding('d5b1d145c0aec2b1453346fdd32b9710')).toBeNull();
  });
  it('the evaluation\'s correct refusals name the missing subject, never ordinary words', () => {
    const named = Object.fromEntries(Object.entries({ Q26: '2e14517e', Q27: '51350e91', Q28: 'b0e5c1e7', Q29: '24a9cb82', Q30: 'e5a61228', Q40: '6776caa0' })
      .map(([id, prefix]) => [id, finding(readdirSync('tests/fixtures/model-replay').find((name) => name.startsWith(prefix))!.replace('.json', ''))?.terms]));
    expect(named).toEqual({ Q26: ['surgery'], Q27: ['ambulance response'], Q28: ['insurance claims'], Q29: ['staff sick'], Q30: ['satisfaction score'], Q40: ['insurance claims'] });
    const ordinary = ['how', 'many', 'what', 'was', 'median', 'average', 'compare', 'number', 'days', 'time', 'died', 'denied', 'recorded', 'within', 'testbed'];
    for (const terms of Object.values(named)) for (const term of terms ?? []) for (const word of term.split(' ')) expect(ordinary).not.toContain(word);
  });
  it('connector types and generic source words are never named (4284: "postgresql" on a SQL Server selection)', () => {
    const sources: DeclineSource[] = [{ name: 'sql', type: 'sql_server', assets: [{ qualified_name: 'dbo.orders', columns: [{ name: 'encounter_id' }] }, { qualified_name: 'dbo.encounters', columns: [{ name: 'encounter_id' }] }] }];
    expect(declineFinding({ question: 'How many SQL Server orders have a matching encounter in the PostgreSQL testbed?', sources })).toBeNull();
    for (const word of ['Snowflake', 'Excel', 'dbt', 'Tableau', 'Power BI', 'database', 'system', 'source', 'table'])
      expect(declineFinding({ question: `How many orders are in the ${word}?`, sources }), word).toBeNull();
  });
  it('a real missing object is still named next to a connector type', () => {
    const sources: DeclineSource[] = [{ name: 'sql', type: 'sql_server', assets: [{ qualified_name: 'dbo.orders', columns: [{ name: 'encounter_id' }] }] }];
    expect(declineFinding({ question: 'How many SQL Server charges have a matching PostgreSQL encounter?', sources })?.terms).toEqual(['charges']);
  });
});

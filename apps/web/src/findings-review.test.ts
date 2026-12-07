import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { FindingsPanel, type Finding } from './findings.js';

it('selects Suggestions when that is the only populated tab in the latest refresh', () => {
  const suggestion: Finding = {
    findingId:'suggestion',connectionId:'source',sourceName:'Warehouse',jobId:'latest',jobType:'nightly',
    kind:'id_match',subject:'left.id → right.id',detail:{},foundAt:'2026-11-25T00:00:00Z',status:'open',decidedAt:null,
  };
  const html=renderToStaticMarkup(createElement(FindingsPanel,{
    data:{findings:[suggestion,{...suggestion,findingId:'earlier',jobId:'earlier',kind:'new_tables'}],
      lastNight:{jobIds:['latest'],scheduled:false,startedAt:suggestion.foundAt,connections:1,profiled:18,listed:18,checked:18,changed:0}},
    decide:async()=>{},
  }));
  expect(html).toMatch(/aria-selected="true"[^>]*>Suggestions 1</);
  expect(html).toContain('Changes 0');
  expect(html).toContain('18 objects checked, 0 changed');
  expect(html).toContain('Approve all suggestions');
  expect(html).not.toContain('Approve all changes');
});

it('counts each listed object once in the latest refresh and says per source what was found (4284, 7 Dec 2026)', () => {
  // The summary read "4 sources refreshed …: 565 objects checked, 0 changed" while test_emr alone listed 579 (547 profiled,
  // 32 not readable) and raised alerts for 33 new objects.
  const sources = [
    { sourceName: 'sql', listed: 7, profiled: 2, inaccessible: 0, changed: 0, newObjects: 0 },
    { sourceName: 'pgs', listed: 7, profiled: 2, inaccessible: 0, changed: 0, newObjects: 0 },
    { sourceName: 'Operations workbook', listed: 4, profiled: 4, inaccessible: 0, changed: 0, newObjects: 0 },
    { sourceName: 'test_emr', listed: 579, profiled: 547, inaccessible: 32, changed: 0, newObjects: 33 },
  ];
  const html = renderToStaticMarkup(createElement(FindingsPanel, {
    data: { findings: [], lastNight: { jobIds: ['a', 'b', 'c', 'd'], scheduled: false, startedAt: '2026-12-07T07:19:53Z', finishedAt: '2026-12-07T12:15:09Z', connections: 4, profiled: 555, listed: 597, checked: 565, changed: 0, sources } },
    decide: async () => {},
  }));
  expect(html).toContain('597 objects listed, 555 profiled, 10 not profiled by scope, 32 not readable, 0 changed, 33 new');
  expect(html).toContain('<b>test_emr</b>: 579 objects listed, 547 profiled, 32 not readable, 0 changed, 33 new');
  expect(html).toContain('<b>sql</b>: 7 objects listed, 2 profiled, 5 not profiled by scope, 0 changed, 0 new');
  expect(html).not.toContain('565 objects checked');
});

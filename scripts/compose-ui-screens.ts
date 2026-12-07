import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';

// Builds the 2880x900 app-and-prototype pairs in docs/ui/screens (app on the left, prototype on the right) from
// captures already on disk: app captures from the walkthroughs, prototype captures of docs/prototype/index.html.
// A prototype image wider than 1440 px (an existing pair) contributes its right half.
type Pair = { out: string; app: string; prototype: string };
const pairs: Pair[] = [
  { out: 'my-agent', app: 'docs/acceptance/phase5/my-agent.png', prototype: 'docs/acceptance/phase5/prototype/my-agent.png' },

  { out: 'usage', app: 'docs/acceptance/phase5/usage.png', prototype: 'docs/acceptance/phase5/prototype/usage.png' },
  { out: 'bi-reports', app: 'docs/acceptance/s8/bi-reports.png', prototype: 'docs/acceptance/s8/prototype/bi-reports.png' },
  { out: 'login', app: 'docs/acceptance/phase0/login.png', prototype: 'docs/acceptance/phase0/prototype/login.png' },
  { out: 'dictionary-landing', app: 'docs/acceptance/s9/landing.png', prototype: 'docs/acceptance/s9/prototype/landing.png' },
  { out: 'dictionary-table', app: 'docs/acceptance/s9/table.png', prototype: 'docs/acceptance/s9/prototype/table.png' },
  { out: 'dictionary-procedure', app: 'docs/acceptance/s9/procedure.png', prototype: 'docs/acceptance/s9/prototype/proc.png' },
  { out: 'dictionary-procedure-sql', app: 'docs/acceptance/s9/procedure-sql.png', prototype: 'docs/acceptance/s9/prototype/proc-sql.png' },
  { out: 'dictionary-encrypted', app: 'docs/acceptance/s9/encrypted.png', prototype: 'docs/acceptance/s9/prototype/encrypted.png' },
  { out: 'dictionary-search', app: 'docs/acceptance/s9/search.png', prototype: 'docs/acceptance/s9/prototype/search.png' },
  // Item 5: the offline export (left) beside the app's Dictionary (right), not the prototype.
  { out: 'dictionary-export-vs-app', app: 'docs/acceptance/s9/export-viewer.png', prototype: 'docs/acceptance/s9/procedure.png' },
  { out: 'dictionary-export-notice', app: 'docs/acceptance/s9/export-notice.png', prototype: 'docs/acceptance/s9/prototype/landing.png' },
  { out: 'agents', app: 'docs/acceptance/s13/agents.png', prototype: 'docs/acceptance/s13/prototype/agents.png' },
  { out: 'dictionary-function-returns', app: 'docs/acceptance/s9/function-returns.png', prototype: 'docs/acceptance/s9/prototype/proc.png' },
  { out: 'dictionary-approve-all', app: 'docs/acceptance/s9/approve-all.png', prototype: 'docs/acceptance/s9/prototype/table.png' },
  { out: 'dictionary-excel', app: 'docs/acceptance/s9/excel.png', prototype: 'docs/acceptance/s9/prototype/table.png' },
  { out: 'dictionary-dbt', app: 'docs/acceptance/s9/dbt.png', prototype: 'docs/acceptance/s9/prototype/table.png' },
  { out: 'dictionary-tableau', app: 'docs/acceptance/s9/tableau.png', prototype: 'docs/acceptance/s9/prototype/proc-sql.png' },
  { out: 'controls', app: 'docs/acceptance/s10/controls.png', prototype: 'docs/acceptance/s10/prototype/controls.png' },
  { out: 'home-plan-live', app: 'docs/acceptance/s11/plan-live.png', prototype: 'docs/acceptance/s11/prototype/plan-live.png' },
  { out: 'home-sentence', app: 'docs/acceptance/s11/sentence.png', prototype: 'docs/acceptance/s11/prototype/answer.png' },
  { out: 'home-small-table', app: 'docs/acceptance/s11/small-table.png', prototype: 'docs/acceptance/s11/prototype/answer.png' },
  { out: 'home-chart', app: 'docs/acceptance/s11/chart.png', prototype: 'docs/acceptance/s11/prototype/answer.png' },
  { out: 'home-compact-table', app: 'docs/acceptance/s11/compact-table.png', prototype: 'docs/acceptance/s11/prototype/answer.png' },
  { out: 'home-follow-ups', app: 'docs/acceptance/s11/follow-ups.png', prototype: 'docs/acceptance/s11/prototype/answer.png' },
  { out: 'home-refusal', app: 'docs/acceptance/s11/refusal.png', prototype: 'docs/acceptance/s11/prototype/answer.png' },
  { out: 'dictionary-er-neighbourhood', app: 'docs/acceptance/s9/er.png', prototype: 'docs/ui/screens/er-explorer.png' },
  // Lineage with many connections: the systems map above the detailed graph (stubbed in phase3.spec.ts), beside the prototype's Lineage tab.
  { out: 'lineage-systems-map', app: 'docs/acceptance/lineage-map/systems-map.png', prototype: 'docs/ui/screens/lineage-table.png' },
  // Decision 81: Collections on Lineage (a selected collection cutting a path), Connectors (overlapping membership) and
  // Agents (the collating source groups explanation), from tests/e2e/collections.spec.ts.
  { out: 'lineage-collections', app: 'docs/acceptance/collections/lineage.png', prototype: 'docs/ui/screens/lineage-table.png' },
  { out: 'connectors-collections', app: 'docs/acceptance/collections/connectors.png', prototype: 'docs/ui/screens/connectors.png' },
  { out: 'agents-collections', app: 'docs/acceptance/collections/agents.png', prototype: 'docs/ui/screens/agents.png' },
  // The Collection dropdown (it replaced the tabs), open, from tests/e2e/collections.spec.ts.
  { out: 'lineage-collection-dropdown', app: 'docs/acceptance/collections/lineage-dropdown.png', prototype: 'docs/ui/screens/lineage-table.png' },
  { out: 'connectors-collection-dropdown', app: 'docs/acceptance/collections/connectors-dropdown.png', prototype: 'docs/ui/screens/connectors.png' },
  // Connector icons (decision 82) and the full warehouse-suspended reason, from tests/e2e/connector-icons.spec.ts,
  // lineage-icons.spec.ts and profile-skip-reason.spec.ts. Prototype halves are the right halves of existing pairs.
  { out: 'connectors-icons', app: 'docs/acceptance/connector-icons/connectors.png', prototype: 'docs/ui/screens/connectors.png' },
  { out: 'connector-add-flow-icon', app: 'docs/acceptance/connector-icons/add-connector.png', prototype: 'docs/ui/screens/connector-add-flow.png' },
  { out: 'home-source-icons', app: 'docs/acceptance/connector-icons/chat-sources.png', prototype: 'docs/ui/screens/home.png' },
  { out: 'lineage-icons-map', app: 'docs/acceptance/connector-icons/lineage-map.png', prototype: 'docs/ui/screens/lineage-table.png' },
  { out: 'lineage-icons-graph', app: 'docs/acceptance/connector-icons/lineage-graph.png', prototype: 'docs/ui/screens/lineage-table.png' },
  { out: 'profile-warehouse-skipped', app: 'docs/acceptance/connector-icons/profile-skipped.png', prototype: 'docs/ui/screens/profile.png' },
  // Logos on every other screen that shows a connection (decision 82, part (c)), from tests/e2e/connector-icons.spec.ts.
  { out: 'agents-logos', app: 'docs/acceptance/connector-icons/agents.png', prototype: 'docs/ui/screens/agents.png' },
  { out: 'controls-logos', app: 'docs/acceptance/connector-icons/controls.png', prototype: 'docs/ui/screens/controls.png' },
  { out: 'profile-logos', app: 'docs/acceptance/connector-icons/profile.png', prototype: 'docs/ui/screens/profile.png' },
  { out: 'profile-last-completed', app: 'docs/acceptance/profile-open/last-completed.png', prototype: 'docs/ui/screens/profile.png' },
  { out: 'profile-last-failed', app: 'docs/acceptance/profile-open/last-failed-nightly.png', prototype: 'docs/ui/screens/profile.png' },
  { out: 'dictionary-logos', app: 'docs/acceptance/connector-icons/dictionary.png', prototype: 'docs/ui/screens/dictionary.png' },
  { out: 'er-explorer-logos', app: 'docs/acceptance/connector-icons/er-explorer.png', prototype: 'docs/ui/screens/er-explorer.png' },
  { out: 'er-full-large', app: 'docs/acceptance/er-full/large-fitted.png', prototype: 'docs/ui/screens/er-explorer.png' },
  { out: 'er-full-large-open', app: 'docs/acceptance/er-full/large-table-open.png', prototype: 'docs/ui/screens/er-explorer.png' },
  { out: 'new-objects-connector-card', app: 'docs/acceptance/new-objects/connector-card.png', prototype: 'docs/ui/screens/connectors.png' },
  { out: 'new-objects-profile-banner', app: 'docs/acceptance/new-objects/profile-banner.png', prototype: 'docs/ui/screens/profile.png' },
  { out: 'manage-connection-panel', app: 'docs/acceptance/manage/panel.png', prototype: 'docs/ui/screens/connectors.png' },
  { out: 'new-objects-approval-matrix', app: 'docs/acceptance/new-objects/approval-matrix.png', prototype: 'docs/ui/screens/approval-matrix.png' },
  { out: 'er-full-small', app: 'docs/acceptance/er-full/small-fitted.png', prototype: 'docs/ui/screens/er-explorer.png' },
  { out: 'bi-reports-logos', app: 'docs/acceptance/connector-icons/bi-reports.png', prototype: 'docs/ui/screens/bi-reports.png' },
  { out: 'id-trace-logos', app: 'docs/acceptance/connector-icons/id-trace.png', prototype: 'docs/ui/screens/id-trace.png' },
  { out: 'my-agent-logos', app: 'docs/acceptance/connector-icons/my-agent.png', prototype: 'docs/ui/screens/my-agent.png' },
];
const only = process.argv.slice(2);
const dataUrl = (path: string) => `data:image/png;base64,${readFileSync(resolve(path)).toString('base64')}`;
mkdirSync('docs/ui/screens', { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 2880, height: 900 } });
for (const pair of pairs.filter((item) => !only.length || only.includes(item.out))) {
  await page.setContent(`<body style="margin:0;display:flex;width:2880px;height:900px;overflow:hidden;background:#fff">
    <div style="width:1440px;height:900px;overflow:hidden"><img src="${dataUrl(pair.app)}" style="display:block;width:1440px"></div>
    <div style="width:1440px;height:900px;overflow:hidden;position:relative"><img id="p" src="${dataUrl(pair.prototype)}" style="display:block;position:absolute;top:0;right:0"></div></body>`);
  await page.waitForFunction(() => [...document.images].every((image) => image.complete));
  await page.screenshot({ path: `docs/ui/screens/${pair.out}.png`, clip: { x: 0, y: 0, width: 2880, height: 900 } });
  process.stdout.write(`docs/ui/screens/${pair.out}.png\n`);
}
await browser.close();

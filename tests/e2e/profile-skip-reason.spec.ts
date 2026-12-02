import { expect, test } from '@playwright/test';
import { signInToTestWorkspace } from '../support/e2e-auth.js';

// Decision 73: a nightly run skipped because the Snowflake warehouse was suspended is by design; its reason must show
// in full. The profile and connection list are stubbed (a controlled fixture: this proves layout, not the runner).
const reason = 'The nightly run was skipped because the warehouse was suspended or stopped. Allow the nightly run to resume it in Controls, or profile now.';
const connection = '00000000-0000-4000-8000-0000000000c1';

for (const width of [1440, 1024]) test(`profile_page_shows_the_full_warehouse_suspended_reason_at_${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await signInToTestWorkspace(page, 'phase3-lineage@synthetic.example');
  await page.route('**/api/connections/*/profile', (route) => route.fulfill({ json: { classifications: [], profile: { state: 'CANCELLED', phase: 'listing', failure_code: 'source_warehouse_suspended', listed_count: 0, planned_count: 0, profiled_count: 0, dataset_count: 0 } } }));
  await page.goto(`/profile/${connection}`);
  const message = page.locator('.profile-failure').getByRole('alert');
  await expect(message).toHaveText(reason);
  const overview = (await page.locator('.profile-overview').boundingBox())!; const box = (await message.boundingBox())!;
  // Its own line inside the card, never a narrow column: at most three lines, nothing clipped.
  expect(box.x + box.width).toBeLessThanOrEqual(overview.x + overview.width);
  expect(box.width).toBeGreaterThan(400);
  expect(box.height).toBeLessThanOrEqual(3 * 24);
  expect(await page.locator('.profile-overview').evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(page.getByRole('button', { name: 'Run profile now' })).toBeVisible(); // the only starter (2 Dec 2026)
  if (width === 1440) await page.screenshot({ path: 'docs/acceptance/connector-icons/profile-skipped.png', animations: 'disabled' });
});

test('connector_card_shows_the_full_warehouse_suspended_line', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await signInToTestWorkspace(page, 'phase3-lineage@synthetic.example');
  await page.route('**/api/connections', (route) => route.request().method() !== 'GET' ? route.continue() : route.fulfill({ json: { connections: [
    { connectionId: connection, connectorType: 'snowflake', displayName: 'Aurora Cloud', status: 'active', agentId: 'a1', lastJobState: 'CANCELLED', lastJobAt: '2026-12-01T10:44:00Z', lastJobFailure: 'source_warehouse_suspended', lastCompletedAt: '2026-11-30T19:56:00Z' }] } }));
  await page.goto('/connectors');
  const card = page.locator('.connector-card').filter({ hasText: 'Aurora Cloud' });
  const badge = card.getByText('Skipped: warehouse suspended', { exact: true });
  await expect(badge).toBeVisible();
  const line = card.getByText(/^Nightly run skipped .*: the warehouse was suspended or stopped, and Controls does not allow the nightly run to resume it\. Last completed profile: /);
  await expect(line).toBeVisible();
  const outer = (await card.boundingBox())!;
  for (const part of [badge, line]) { const b = (await part.boundingBox())!; expect(b.x + b.width).toBeLessThanOrEqual(outer.x + outer.width); }
});

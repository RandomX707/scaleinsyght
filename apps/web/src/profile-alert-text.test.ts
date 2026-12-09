import { describe, expect, it } from 'vitest';
import { alertReason, profileAlertText } from './profile-alert-text.js';

// Decision 102: the alert's words reuse the connector card's reasons; a code never reaches the screen.
describe('profile alert text', () => {
  it('names the source, since when, how many times and the last reason in plain words', () => {
    const text = profileAlertText('Riverside Aurora', { since: '2026-12-05T14:24:00.000Z', count: 3, lastReason: 'source_warehouse_suspended', lastState: 'CANCELLED' }, '2026-12-05T14:24:00.000Z', 'open');
    expect(text).toMatch(/^Riverside Aurora: no profile has completed since Dec 5, .+; 3 failed or skipped\. Last reason: The nightly run was skipped because the warehouse was suspended/);
    expect(profileAlertText('Riverside Aurora', { since: '2026-12-05T14:24:00.000Z', count: 1, lastReason: 'source_unreachable', lastState: 'FAILED' }, '2026-12-05T14:24:00.000Z', 'resolved'))
      .toMatch(/failed or were skipped 1 time from Dec 5, .+; a profile has completed since\.$/);
  });

  it('never shows a reason code', () => {
    for (const [state, reason] of [['FAILED', 'source_unreachable'], ['FAILED', 'discovery_abandoned'], ['FAILED', 'discovery_failed'], ['FAILED', 'snowflake_query_denied'],
      ['PARTIAL', 'relationships_failed'], ['CANCELLED', 'source_warehouse_suspended'], ['SKIPPED', 'night_window_closed']] as const) {
      expect(alertReason(state, reason), `${state} ${reason}`).not.toMatch(/_/);
    }
    expect(alertReason('SKIPPED', 'night_window_closed')).toBe('The nightly run was skipped because the worker was not running during the night window.');
  });
});

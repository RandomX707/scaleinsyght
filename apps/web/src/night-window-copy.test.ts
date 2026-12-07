import { expect, it } from 'vitest';
import { profileStatus } from './profile-progress.js';
import { groupNotifications } from './notifications.js';

// Decision 87: a night skipped because the window closed is never silent. The connector card and the notification say
// the same thing; the card shows it until a profile runs again.
it('a skipped night shows on the card and as a notification in the same words', () => {
  const card = profileStatus({ state: 'COMPLETED', at: '2026-12-06T20:00:00Z', completedAt: '2026-12-06T20:00:00Z', nightlySkippedAt: '2026-12-07T00:10:00Z' });
  expect(card.badge).toBe('Nightly skipped');
  expect(card.line).toMatch(/^Nightly skipped: worker was not running during the night window\. Last completed profile: /);
  // While a profile is queued or running, that is shown instead.
  expect(profileStatus({ state: 'RUNNING', nightlySkippedAt: '2026-12-07T00:10:00Z' }).badge).toBe('Profiling');
  const [group] = groupNotifications([{ notificationId: 'n1', type: 'nightly_skipped', summary: { windowEnd: '2026-12-06T23:30:00Z' }, readAt: null, createdAt: '2026-12-07T00:10:00Z', connectionId: 'c1', sourceName: 'Keystone' }],
    new Date('2026-12-07T06:00:00Z'));
  expect(group!.line).toBe('Keystone: Nightly skipped: worker was not running during the night window');
  expect(group!.detail).toBe('Nightly skipped');
  expect(group!.href).toBe('/profile/c1');
});

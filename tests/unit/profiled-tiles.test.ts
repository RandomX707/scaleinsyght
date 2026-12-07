import { expect, it } from 'vitest';
import { profiledTiles } from '../../apps/web/src/profiled-tiles.js';

// 7 Dec 2026: an object the latest profile found unchanged says when it was last checked and since when it is unchanged.
it('shows last checked and unchanged since for an unchanged object, and last profiled otherwise', () => {
  expect(profiledTiles({ lastProfiled: '2026-12-05T04:30:00Z', lastChecked: '2026-12-07T14:13:08Z', unchanged: true }, 'en-GB'))
    .toEqual([[new Date('2026-12-07T14:13:08Z').toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }), 'last checked'], ['5 Dec', 'unchanged since']]);
  expect(profiledTiles({ lastProfiled: '2026-12-07T14:13:08Z', lastChecked: '2026-12-07T14:13:08Z', unchanged: false }, 'en-GB').map(([, label]) => label)).toEqual(['last profiled']);
  expect(profiledTiles({ lastProfiled: null })).toEqual([['—', 'last profiled']]);
});

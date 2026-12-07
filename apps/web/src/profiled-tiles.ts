/**
 * When an object was last looked at (7 Dec 2026). An object the latest profile found unchanged keeps its last version,
 * so "last profiled 5 Dec" read as if it had not been checked since; it shows when it was last checked and since when
 * it is unchanged. Shared by the Dictionary page and its Markdown and Word export.
 */
export type ProfiledStats = { lastProfiled: string | null; lastChecked?: string | null; unchanged?: boolean };
export function profiledTiles(stats: ProfiledStats, locale?: string): Array<[string, string]> {
  const at = (value: string) => new Date(value).toLocaleString(locale ?? 'en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const day = (value: string) => new Date(value).toLocaleDateString(locale ?? 'en-GB', { day: 'numeric', month: 'short' });
  if (stats.unchanged && stats.lastChecked && stats.lastProfiled) return [[at(stats.lastChecked), 'last checked'], [day(stats.lastProfiled), 'unchanged since']];
  return [[stats.lastProfiled ? at(stats.lastProfiled) : '—', 'last profiled']];
}

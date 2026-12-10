import { failureCopy } from './profile-progress.js';

/**
 * Decision 102: the words for a connection's profile alert (Approval matrix) and its notification. The reason is the
 * same sentence the connector card and the Profile page use; a code never reaches the screen.
 */
export function alertReason(state: string, reason: string): string {
  if (reason === 'night_window_closed') return 'The nightly run was skipped because the worker was not running during the night window.';
  return failureCopy({ state: state === 'SKIPPED' ? 'CANCELLED' : state, failure_code: reason });
}

const when = (iso: string) => new Date(iso).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

/** "Riverside Aurora: no profile has completed since Dec 5, 7:54 PM; 3 failed or skipped. Last reason: …" */
export function profileAlertText(source: string, detail: Record<string, unknown>, foundAt: string, status: string): string {
  const times = Number(detail.count ?? 1);
  const since = typeof detail.since === 'string' ? detail.since : foundAt;
  const reason = alertReason(String(detail.lastState ?? 'FAILED'), String(detail.lastReason ?? ''));
  if (status === 'resolved') return `${source}: profiles failed or were skipped ${times.toLocaleString('en-US')} ${times === 1 ? 'time' : 'times'} from ${when(since)}; a profile has completed since.`;
  return `${source}: no profile has completed since ${when(since)}; ${times.toLocaleString('en-US')} failed or skipped. Last reason: ${reason}`;
}

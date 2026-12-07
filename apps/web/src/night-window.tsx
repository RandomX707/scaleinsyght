import React, { useEffect, useState } from 'react';
import { Button, Input } from '@scaleinsyght/ui';

/**
 * Decision 87 (3 Dec 2026): the tenant's night window in Controls. Nightly refreshes run at fixed slots inside it, in
 * the tenant's time zone, spread evenly by activation order; a night missed because the worker was not running is
 * skipped once the window closes, never run in the day. An admin changes it; others see it.
 */
type NightWindow = { start: string; end: string; timeZone: string; admin: boolean; connections: Array<{ connectionId: string; name: string; nextRunAt: string | null; estimatedMinutes: number | null }> };
type Api = <T>(url: string, init?: RequestInit) => Promise<T>;

export function NightWindowCard(props: { api: Api; onTimeZone?: (timeZone: string) => void }) {
  const [window, setWindow] = useState<NightWindow | null>(null);
  const [draft, setDraft] = useState({ start: '01:00', end: '05:00', timeZone: 'Asia/Kolkata' });
  const [status, setStatus] = useState('');
  const apply = (next: NightWindow) => { setWindow(next); setDraft({ start: next.start, end: next.end, timeZone: next.timeZone }); };
  useEffect(() => { void props.api<NightWindow>('/api/tenant/night-window').then(apply).catch(() => setStatus('The night window could not be loaded.')); }, []);
  const save = async () => {
    setStatus('');
    try { const saved = await props.api<NightWindow>('/api/tenant/night-window', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(draft) }); apply(saved); props.onTimeZone?.(saved.timeZone); setStatus('Night window saved. Each source runs at its new slot from the next night.'); }
    catch { setStatus('The night window was not saved. Check the times and the time zone.'); }
  };
  const local = (at: string | null) => at ? new Date(at).toLocaleString('en-GB', { timeZone: window?.timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Not booked yet';
  const disabled = !window?.admin;
  return <article className="night-window" aria-labelledby="night-window-title">
    <h2 id="night-window-title">Night window</h2>
    <p>Nightly refreshes run inside this window, each source at its own time. If the worker was not running when the window closed, that night is skipped and you are told; it never runs during the day.</p>
    <div className="night-window-fields">
      <label>Starts<Input type="time" aria-label="Night window starts" value={draft.start} disabled={disabled} onChange={(event) => setDraft({ ...draft, start: event.target.value })}/></label>
      <label>Ends<Input type="time" aria-label="Night window ends" value={draft.end} disabled={disabled} onChange={(event) => setDraft({ ...draft, end: event.target.value })}/></label>
      <label>Time zone<Input aria-label="Night window time zone" value={draft.timeZone} disabled={disabled} onChange={(event) => setDraft({ ...draft, timeZone: event.target.value })}/></label>
    </div>
    {disabled ? <p className="faint">Only a workspace admin can change the night window.</p> : <Button variant="primary" onClick={() => void save()}>Save night window</Button>}
    {status && <p role="status">{status}</p>}
    {window && window.connections.length > 0 && <table className="night-window-slots"><caption>Next nightly refresh of each source</caption>
      <thead><tr><th scope="col">Source</th><th scope="col">Next refresh</th><th scope="col">Last nightly run took</th></tr></thead>
      <tbody>{window.connections.map((item) => <tr key={item.connectionId}><td>{item.name}</td><td>{local(item.nextRunAt)}</td><td>{item.estimatedMinutes == null ? 'Not run yet' : `${item.estimatedMinutes.toLocaleString('en-US')} min`}</td></tr>)}</tbody></table>}
  </article>;
}

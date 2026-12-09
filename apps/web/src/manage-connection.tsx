import { ConnectorGrantsPanel } from './connector-grants-panel.js';
import type { GrantsType } from './connector-grants.js';
import React, { useEffect, useState } from 'react';
import { Button, FileInput, Input, Modal, Select, Textarea } from '@scaleinsyght/ui';

/**
 * Decision 89 (7 Dec 2026): one Manage panel per connection: its name, its credentials (only the password, key, user
 * and role; host, port, account and database stay as they are), its scope with a link to Controls (scope is edited in
 * Controls only), its time limits, its collections, and Remove. Every change needs the tenant admin right.
 */
type Api = <T>(url: string, init?: RequestInit) => Promise<T>;
type Manage = { connectionId: string; displayName: string; connectorType: string; identity: Record<string, unknown> | null; credentialFields: string[]; admin: boolean;
  scope: { profiled: number; listOnly: number; excluded: number; inaccessible: number; holdNewObjects: boolean };
  warehouse?: { current: { id: string; name: string; type: string } | null; choices: Array<{ id: string; name: string; type: string }> } | null;
  askAccess?: AskAccess | null };
// Decision 99 (K44): who can ask about a source. The member list comes only to those who may change it.
type AskAccess = { mode: 'workspace' | 'selected'; ownerId: string | null; canChange: boolean; canAsk: boolean; askers: string[]; members: Array<{ userId: string; displayName: string; email: string }> };
type Limits = { connectMs: number | null; profileMs: number | null; analyticMs: number | null; effectiveConnectMs?: number; effectiveProfileMs?: number; effectiveAnalyticMs?: number };
type Collections = { collections: Array<{ id: string; name: string; connectionIds: string[] }> };

const IDENTITY_LABEL: Record<string, string> = { host: 'Host', port: 'Port', database: 'Database', username: 'User', sslMode: 'TLS', account: 'Account', warehouse: 'Warehouse',
  role: 'Role', authMethod: 'Signs in with', httpPath: 'HTTP path', catalog: 'Catalog', clientId: 'Client ID' };
const AUTH_LABEL: Record<string, string> = { key_pair: 'Key pair', password: 'Password', pat: 'Access token', oauth_m2m: 'OAuth client' };
const LIMITED = ['postgres', 'sql_server', 'snowflake', 'databricks', 'excel'];
const count = (value: number) => value.toLocaleString('en-US');
const seconds = (ms: number | null | undefined) => ms == null ? '' : String(Math.round(ms / 1000));

export function ManageConnectionPanel(props: { connectionId: string; api: Api; onClose: () => void; onChanged: () => Promise<void>; onRemove: () => void; openControls: () => void; errorText: (error: string) => string }) {
  const { api, connectionId } = props;
  const [manage, setManage] = useState<Manage | null>(null); const [error, setError] = useState(''); const [message, setMessage] = useState('');
  const [name, setName] = useState(''); const [change, setChange] = useState<Record<string, string>>({}); const [writeWarning, setWriteWarning] = useState(false);
  const [limits, setLimits] = useState<{ connect: string; profile: string; analytic: string } | null>(null); const [defaults, setDefaults] = useState<Record<string, string>>({});
  const [collections, setCollections] = useState<Collections['collections']>([]); const [busy, setBusy] = useState('');
  // Decision 89 (8 Dec 2026): dbt moves from its stored import; a Tableau workbook is needed in the same step.
  const [move, setMove] = useState<{ target: string; workbook: File | null; round: number }>({ target: '', workbook: null, round: 0 });
  const [moveError, setMoveError] = useState('');
  const [ask, setAsk] = useState<{ mode: 'workspace' | 'selected'; chosen: string[] } | null>(null);
  const load = async () => {
    const found = await api<Manage>(`/api/connections/${connectionId}/manage`); setManage(found); setName(found.displayName);
    setAsk(found.askAccess ? { mode: found.askAccess.mode, chosen: found.askAccess.askers } : null);
    setChange(found.connectorType === 'snowflake' ? { authMethod: String(found.identity?.authMethod ?? 'key_pair') } : found.connectorType === 'databricks' ? { authMethod: String(found.identity?.authMethod ?? 'pat') } : {});
    if (LIMITED.includes(found.connectorType)) {
      const loaded = await api<Limits>(`/api/connections/${connectionId}/query-limits`);
      setLimits({ connect: seconds(loaded.connectMs), profile: seconds(loaded.profileMs), analytic: seconds(loaded.analyticMs) });
      setDefaults({ connect: seconds(loaded.effectiveConnectMs), profile: seconds(loaded.effectiveProfileMs), analytic: seconds(loaded.effectiveAnalyticMs) });
    }
    setCollections((await api<Collections>('/api/collections')).collections);
  };
  const changeWarehouse = async () => {
    if (!manage) return; setMoveError(''); setMessage('');
    const body: Record<string, unknown> = manage.connectorType === 'dbt' ? { warehouseConnectionId: move.target } : { warehouseConnectionId: move.target, workbook: await move.workbook!.text() };
    setBusy('warehouse');
    try {
      const done = await api<{ relinked?: { sourcesNotFound: string[]; modelsNeedingManifest: string[] } }>(`/api/connections/${connectionId}/warehouse`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const name = manage.warehouse?.choices.find((choice) => choice.id === move.target)?.name ?? 'the new warehouse';
      setMove({ target: '', workbook: null, round: move.round + 1 });
      await load(); await props.onChanged();
      const missing = done.relinked?.sourcesNotFound.length ?? 0; const models = done.relinked?.modelsNeedingManifest.length ?? 0;
      setMessage([`Now built on ${name}. Lineage against the previous warehouse is kept as history.`,
        missing ? (missing === 1 ? '1 source wasn\'t found in the new warehouse; it stays a gap until the warehouse has it.' : `${missing.toLocaleString()} sources weren't found in the new warehouse; they stay gaps until the warehouse has them.`) : '',
        models ? `Column lineage for ${models === 1 ? '1 model' : `${models.toLocaleString()} models`} needs a manifest built for ${name}.` : ''].filter(Boolean).join(' '));
    } catch (reason: unknown) { setMoveError(`${props.errorText(reason instanceof Error ? reason.message : 'warehouse_change_failed')} Nothing was changed.`); }
    finally { setBusy(''); }
  };
  useEffect(() => { void load().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'The connection could not be loaded.')); }, [connectionId]);
  const act = async (label: string, work: () => Promise<string>) => {
    setBusy(label); setError(''); setMessage('');
    try { setMessage(await work()); } catch (reason) { setError(reason instanceof Error ? props.errorText(reason.message) : 'The change could not be saved.'); } finally { setBusy(''); }
  };
  const json = (body: unknown) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const rename = () => act('name', async () => { await api(`/api/connections/${connectionId}`, { method: 'PATCH', ...json({ displayName: name }) }); await props.onChanged(); await load(); return 'Name saved.'; });
  const saveCredentials = (connectAnyway: boolean) => act('credentials', async () => {
    const filled = Object.fromEntries(Object.entries(change).filter(([, value]) => value !== ''));
    try { await api(`/api/connections/${connectionId}/credentials`, { method: 'POST', ...json({ change: filled, connectAnyway }) }); }
    catch (reason) { if ((reason as { code?: string }).code === 'connection_write_capable_unconfirmed') { setWriteWarning(true); return 'This login can create or change objects. Save it anyway, or use a read-only login.'; } throw reason; }
    setWriteWarning(false); setChange((current) => (current.authMethod ? { authMethod: current.authMethod } : {})); await load(); return 'Connection test passed. The new credentials are saved.';
  });
  const saveLimits = () => act('limits', async () => {
    const ms = (value: string) => value.trim() === '' ? null : Math.round(Number(value) * 1000);
    await api(`/api/connections/${connectionId}/query-limits`, { method: 'PUT', ...json({ connectMs: ms(limits!.connect), profileMs: ms(limits!.profile), analyticMs: ms(limits!.analytic) }) });
    return 'Time limits saved.';
  });
  // Shown at once, saved, then read back; a failed save puts the stored memberships back.
  const toggleCollection = (id: string, member: boolean) => {
    setCollections((current) => current.map((item) => item.id !== id ? item : { ...item, connectionIds: member ? [...item.connectionIds, connectionId] : item.connectionIds.filter((value) => value !== connectionId) }));
    return act(`collection-${id}`, async () => {
      try { await api(`/api/collections/${id}`, { method: 'PATCH', ...json(member ? { add: [connectionId], remove: [] } : { add: [], remove: [connectionId] }) }); }
      finally { setCollections((await api<Collections>('/api/collections')).collections); }
      await props.onChanged(); return 'Collections saved.';
    });
  };
  const saveAsk = () => act('ask', async () => {
    await api(`/api/connections/${connectionId}/ask-access`, { method: 'PUT', ...json({ mode: ask!.mode, members: ask!.mode === 'selected' ? ask!.chosen : [] }) });
    await load(); return 'Saved. Who can ask about this source has changed.';
  });
  const askChanged = (access: AskAccess, current: { mode: string; chosen: string[] }) => current.mode !== access.mode
    || (current.mode === 'selected' && [...current.chosen].sort().join() !== [...access.askers].sort().join());
  const field = (key: string, label: string, type = 'text') => <label key={key}>{label}<Input aria-label={label} type={type} value={change[key] ?? ''} disabled={!manage?.admin}
    placeholder={type === 'password' ? 'Leave blank to keep' : String(manage?.identity?.[key] ?? '')} onChange={(event) => setChange({ ...change, [key]: event.target.value })}/></label>;
  const type = manage?.connectorType; const auth = change.authMethod;

  return <Modal title={manage ? `Manage ${manage.displayName}` : 'Manage connection'} open onClose={props.onClose}>
    {!manage ? <p role="status">{error || 'Loading…'}</p> : <div className="manage-connection">
      {!manage.admin && <p className="faint">Only a workspace admin can change a connection.</p>}
      <section aria-labelledby="manage-name"><h3 id="manage-name">Name</h3>
        <div className="manage-row"><Input aria-label="Connection name" value={name} maxLength={120} disabled={!manage.admin} onChange={(event) => setName(event.target.value)}/>
          <Button size="small" disabled={!manage.admin || !name.trim() || name.trim() === manage.displayName || busy !== ''} onClick={() => void rename()}>Save name</Button></div>
        <p className="faint">The name is only how it is shown; its agent, history and lineage stay the same.</p></section>

      {manage.identity && <section aria-labelledby="manage-credentials"><h3 id="manage-credentials">Credentials</h3>
        <dl className="manage-identity">{Object.entries(manage.identity).map(([key, value]) => <React.Fragment key={key}><dt>{IDENTITY_LABEL[key] ?? key}</dt><dd>{key === 'authMethod' ? AUTH_LABEL[String(value)] ?? String(value) : String(value)}</dd></React.Fragment>)}</dl>
        <p className="faint">To change the host, port, account or database, add a new connection instead: it would be a different source, and this one keeps its history.</p>
        <div className="manage-fields">
          {(type === 'postgres' || type === 'sql_server') && <>{field('username', 'User')}{field('password', 'New password', 'password')}</>}
          {type === 'snowflake' && <>{field('username', 'User')}{field('role', 'Role')}
            <label>Signs in with<Select aria-label="Signs in with" value={auth} disabled={!manage.admin} onChange={(event) => setChange({ ...change, authMethod: event.target.value })}><option value="key_pair">Key pair</option><option value="password">Password</option></Select></label>
            {auth === 'password' ? field('password', 'New password', 'password') : <><label>New private key (PEM)<Textarea aria-label="New private key (PEM)" rows={4} value={change.privateKey ?? ''} disabled={!manage.admin} placeholder="Leave blank to keep" onChange={(event) => setChange({ ...change, privateKey: event.target.value })}/></label>{field('passphrase', 'Key passphrase (optional)', 'password')}</>}</>}
          {type === 'databricks' && <><label>Signs in with<Select aria-label="Signs in with" value={auth} disabled={!manage.admin} onChange={(event) => setChange({ ...change, authMethod: event.target.value })}><option value="pat">Access token</option><option value="oauth_m2m">OAuth client</option></Select></label>
            {auth === 'pat' ? field('token', 'New access token', 'password') : <>{field('clientId', 'Client ID')}{field('clientSecret', 'New client secret', 'password')}</>}</>}
        </div>
        <p className="faint">Nothing is saved unless the connection test passes with the new credentials.</p>
        {/* K42: the exact grants this connector type needs, with this connection's names filled in. */}
        {(['postgres', 'sql_server', 'snowflake', 'databricks'] as const).includes(type as GrantsType) && <ConnectorGrantsPanel type={type as GrantsType}
          names={{ database: String(manage.identity.database ?? ''), login: String(change.username || (manage.identity.username ?? manage.identity.clientId ?? '')), role: String(change.role || (manage.identity.role ?? '')),
            warehouse: String(manage.identity.warehouse ?? ''), catalog: String(manage.identity.catalog ?? '') }}/>}
        <div className="manage-row"><Button size="small" variant="primary" disabled={!manage.admin || busy !== '' || !Object.entries(change).some(([key, value]) => key !== 'authMethod' && value !== '') && change.authMethod === (manage.identity.authMethod ?? change.authMethod)} onClick={() => void saveCredentials(false)}>{busy === 'credentials' ? 'Testing…' : 'Test and save'}</Button>
          {writeWarning && <Button size="small" disabled={busy !== ''} onClick={() => void saveCredentials(true)}>Save anyway</Button>}</div></section>}

      {manage.warehouse && <section aria-labelledby="manage-warehouse"><h3 id="manage-warehouse">Warehouse</h3>
        <p>Built on <b>{manage.warehouse.current?.name ?? 'no active warehouse'}</b>.</p>
        <p className="faint">{type === 'dbt'
          ? 'To build on another warehouse, choose it. The project is relinked from its last import: sources the new warehouse does not have stay as gaps, and lineage against the current warehouse is kept as history.'
          : 'To build on another warehouse, choose it and give the workbook for that warehouse: which tables each data source reads is recorded only in the workbook. Lineage against the current warehouse is kept as history.'}</p>
        <div className="manage-fields" key={move.round}>
          <label>New warehouse<Select aria-label="New warehouse" value={move.target} disabled={!manage.admin || busy !== ''} onChange={(event) => setMove({ ...move, target: event.target.value })}>
            <option value="">Choose a warehouse</option>{manage.warehouse.choices.map((choice) => <option key={choice.id} value={choice.id}>{choice.name}</option>)}</Select></label>
          {type === 'tableau' && <div className="manage-file"><span aria-hidden="true">Tableau workbook (.twb)</span><FileInput label="Tableau workbook (.twb)" accept=".twb" onChange={(event) => setMove({ ...move, workbook: event.target.files?.[0] ?? null })}/></div>}
        </div>
        {moveError && <p role="alert" className="error">{moveError}</p>}
        <div className="manage-row"><Button size="small" variant="primary" disabled={!manage.admin || busy !== '' || !move.target || (type === 'tableau' && !move.workbook)} onClick={() => void changeWarehouse()}>{busy === 'warehouse' ? 'Importing…' : 'Change warehouse'}</Button>
          <Button size="small" disabled={busy !== ''} onClick={() => { setMove({ target: '', workbook: null, round: move.round + 1 }); setMoveError(''); }}>Cancel</Button></div></section>}

      {manage.askAccess && ask && <section aria-labelledby="manage-ask"><h3 id="manage-ask">Who can ask about this source</h3>
        {manage.askAccess.canChange ? <>
          <div className="manage-choices" role="radiogroup" aria-labelledby="manage-ask">
            <label><Input type="radio" name="ask-access" checked={ask.mode === 'workspace'} disabled={busy !== ''} onChange={() => setAsk({ ...ask, mode: 'workspace' })}/>Everyone in the workspace</label>
            <label><Input type="radio" name="ask-access" checked={ask.mode === 'selected'} disabled={busy !== ''} onChange={() => setAsk({ ...ask, mode: 'selected' })}/>Only people I choose</label>
          </div>
          {ask.mode === 'selected' && <ul className="manage-collections" aria-label="People who can ask">{manage.askAccess.members.map((member) => { const owner = member.userId === manage.askAccess!.ownerId;
            return <li key={member.userId}><label><Input type="checkbox" disabled={owner || busy !== ''} checked={owner || ask.chosen.includes(member.userId)}
              onChange={(event) => setAsk({ ...ask, chosen: event.target.checked ? [...ask.chosen, member.userId] : ask.chosen.filter((id) => id !== member.userId) })}/>
              {member.displayName || member.email}{owner ? ' (added this source)' : ''}</label></li>; })}</ul>}
          <p className="faint">This lets people ask questions about the source. It never lets them change the connection, and every question runs with the asker's own access.</p>
          <Button size="small" disabled={busy !== '' || !askChanged(manage.askAccess, ask)} onClick={() => void saveAsk()}>{busy === 'ask' ? 'Saving…' : 'Save who can ask'}</Button>
        </> : <p>{manage.askAccess.mode === 'workspace' ? 'Everyone in the workspace can ask about this source.' : manage.askAccess.canAsk ? 'Only the people chosen can ask about this source, and you are one of them.' : 'Only the people chosen can ask about this source.'}
          <span className="faint"> Only a workspace admin or the person who added it can change this.</span></p>}</section>}

      <section aria-labelledby="manage-scope"><h3 id="manage-scope">Scope</h3>
        <p>{count(manage.scope.profiled)} profiled · {count(manage.scope.listOnly)} listed only · {count(manage.scope.excluded)} excluded{manage.scope.inaccessible ? ` · ${count(manage.scope.inaccessible)} not accessible` : ''}</p>
        <p className="faint">New objects: {manage.scope.holdNewObjects ? 'held until approved' : 'profiled when inside scope, with an alert'}.</p>
        <Button size="small" onClick={props.openControls}>Change scope in Controls</Button></section>

      {limits && <section aria-labelledby="manage-limits"><h3 id="manage-limits">Time limits</h3>
        <div className="manage-fields">{([['connect', 'Connect (seconds)'], ['profile', 'Profiling query (seconds)'], ['analytic', 'Analytic query (seconds)']] as const).map(([key, label]) =>
          <label key={key}>{label}<Input aria-label={label} inputMode="numeric" value={limits[key]} disabled={!manage.admin} placeholder={defaults[key] ? `Default: ${defaults[key]}` : 'Default'} onChange={(event) => setLimits({ ...limits, [key]: event.target.value })}/></label>)}</div>
        <Button size="small" disabled={!manage.admin || busy !== ''} onClick={() => void saveLimits()}>Save time limits</Button></section>}

      <section aria-labelledby="manage-collections"><h3 id="manage-collections">Collections</h3>
        {collections.length ? <ul className="manage-collections">{collections.map((item) => { const member = item.connectionIds.includes(connectionId);
          return <li key={item.id}><label><Input type="checkbox" checked={member} disabled={busy !== ''} onChange={(event) => void toggleCollection(item.id, event.target.checked)}/>{item.name}</label></li>; })}</ul>
          : <p className="faint">No collections yet. Create them with Manage collections on the Connectors page.</p>}</section>

      <section aria-labelledby="manage-remove"><h3 id="manage-remove">Remove</h3>
        <p className="faint">Its agent is retired and it is no longer profiled or queried. Everything already learned stays as history.</p>
        <Button size="small" onClick={props.onRemove}>Remove connection</Button></section>

      {message && <p role="status">{message}</p>}{error && <p role="alert" className="error">{error}</p>}
    </div>}
  </Modal>;
}

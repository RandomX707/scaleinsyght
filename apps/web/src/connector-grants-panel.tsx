import React, { useState } from 'react';
import { Button } from '@scaleinsyght/ui';
import { connectorGrants, type GrantsNames, type GrantsType } from './connector-grants.js';

/** K42: the grants this connector type's read-only login needs, with Copy. Collapsed until opened. */
export function ConnectorGrantsPanel(props: { type: GrantsType; names: GrantsNames }) {
  const grants = connectorGrants(props.type, props.names);
  const [copied, setCopied] = useState('');
  const copy = (label: string, text: string) => { void navigator.clipboard?.writeText(text).then(() => setCopied(label)).catch(() => setCopied('')); };
  return <details className="connector-grants">
    <summary>Grants this login needs</summary>
    <p>Read access, so Scale Insyght can profile the objects. It only reads; every statement goes through the SQL guard.</p>
    <pre aria-label="Read access grants"><code>{grants.read}</code></pre>
    <Button size="small" type="button" onClick={() => copy('read', grants.read)}>{copied === 'read' ? 'Copied' : 'Copy read grants'}</Button>
    <p>{grants.metadataNote}</p>
    {grants.metadata && <><pre aria-label="Metadata-only grants"><code>{grants.metadata}</code></pre>
      <Button size="small" type="button" onClick={() => copy('metadata', grants.metadata!)}>{copied === 'metadata' ? 'Copied' : 'Copy metadata grant'}</Button></>}
  </details>;
}

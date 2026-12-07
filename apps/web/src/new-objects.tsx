import React, { useState } from 'react';
import { Button } from '@scaleinsyght/ui';
import { CHOICE_LABELS, newObjectsText, type NewObjectsAlert, type NewObjectsChoice, type NewObjectsStatus } from './new-objects-text.js';

export { CHOICE_DONE, CHOICE_LABELS, newObjectCounts, newObjectsText, type NewObjectsAlert, type NewObjectsChoice, type NewObjectsStatus } from './new-objects-text.js';

/** The three actions for one alert. Outside scope or held, nothing is profiled, sampled or queried until "Add to scope". */
export function NewObjectsChoices(props: { findingId: string; status: NewObjectsStatus; decide: (findingId: string, choice: NewObjectsChoice) => Promise<void>; disabled?: boolean }) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const pick = (choice: NewObjectsChoice) => { setBusy(true); setError('');
    props.decide(props.findingId, choice).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'The choice could not be saved.')).finally(() => setBusy(false)); };
  return <span className="held-choices">
    {CHOICE_LABELS[props.status].map(([choice, label], index) =>
      <Button key={choice} size="small" variant={index === 0 ? 'primary' : 'secondary'} disabled={busy || props.disabled} onClick={() => pick(choice)}>{label}</Button>)}
    {error && <span role="alert" className="error">{error}</span>}
  </span>;
}

/** Shown on the connector card and the Profile page until each alert is answered. */
export function NewObjectsBanner(props: { sourceName: string; items: NewObjectsAlert[]; decide: (findingId: string, choice: NewObjectsChoice) => Promise<void> }) {
  if (!props.items.length) return null;
  return <div className="held-banner" role="region" aria-label="New objects found">
    {props.items.map((item) => <div key={item.findingId} className="held-banner__item">
      <p>{newObjectsText(props.sourceName, item)}{(item.status === 'outside' || item.status === 'held') && <> <span className="faint">Recorded by name and type only until you choose.</span></>}</p>
      <NewObjectsChoices findingId={item.findingId} status={item.status} decide={props.decide} />
    </div>)}
  </div>;
}

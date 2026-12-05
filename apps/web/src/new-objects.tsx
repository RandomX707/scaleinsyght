import React, { useState } from 'react';
import { Button } from '@scaleinsyght/ui';

import { heldQuestion, type HeldObjects, type NewObjectsChoice } from './new-objects-text.js';

export { CHOICE_DONE, heldCounts, heldQuestion, type HeldObjects, type NewObjectsChoice } from './new-objects-text.js';

/** The three choices for one question. Nothing in it is profiled, sampled or queried until a person picks Profile. */
export function HeldChoices(props: { findingId: string; decide: (findingId: string, choice: NewObjectsChoice) => Promise<void>; disabled?: boolean }) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const pick = (choice: NewObjectsChoice) => { setBusy(true); setError('');
    props.decide(props.findingId, choice).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'The choice could not be saved.')).finally(() => setBusy(false)); };
  return <span className="held-choices">
    <Button size="small" variant="primary" disabled={busy || props.disabled} onClick={() => pick('profile')}>Profile</Button>
    <Button size="small" disabled={busy || props.disabled} onClick={() => pick('list_only')}>List only</Button>
    <Button size="small" disabled={busy || props.disabled} onClick={() => pick('exclude')}>Exclude</Button>
    {error && <span role="alert" className="error">{error}</span>}
  </span>;
}

/** The banner on the connector card and the Profile page: one line per schema with held objects. */
export function HeldBanner(props: { sourceName: string; items: HeldObjects[]; decide: (findingId: string, choice: NewObjectsChoice) => Promise<void> }) {
  if (!props.items.length) return null;
  return <div className="held-banner" role="region" aria-label="New objects waiting for a decision">
    {props.items.map((item) => <div key={item.findingId} className="held-banner__item">
      <p>{heldQuestion(props.sourceName, item)} <span className="faint">Recorded by name only until you choose.</span></p>
      <HeldChoices findingId={item.findingId} decide={props.decide} />
    </div>)}
  </div>;
}

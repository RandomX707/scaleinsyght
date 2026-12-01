import { expect, it } from 'vitest';
import { proposeCollections } from '../../apps/api/src/collection-proposals.js';

// Acceptance case propose_collections_from_current_lineage (docs/phases/collections.md): transitive components across
// declared, parsed and probable-copy links, unknown copy direction, duplicate and reversed links, deterministic names;
// observed links, self links and unknown connections are ignored (stale, rejected and structural ones are filtered in SQL,
// covered by tests/contracts/c1_collections_are_tenant_isolated.test.ts).
it('propose_collections_from_current_lineage', () => {
  const connections = ['Zulu', 'Alpha', 'Beta', 'Delta', 'Unprofiled', 'Observed'].map(name => ({ id: name, name }));
  expect(proposeCollections(connections, [
    { from: 'Zulu', to: 'Alpha', methods: ['parsed'] },
    { from: 'Alpha', to: 'Zulu', methods: ['parsed'] },
    { from: 'Alpha', to: 'Beta', methods: ['declared'] },
    { from: 'Delta', to: 'Beta', methods: ['inferred'], probableCopy: { direction: 'unknown' } },
    { from: 'Alpha', to: 'Observed', methods: ['observed'] },
    { from: 'Unprofiled', to: 'Unprofiled', methods: ['declared'] },
    { from: 'Alpha', to: 'missing', methods: ['declared'] },
  ])).toEqual([{ name: 'Alpha + Beta + Delta + Zulu', connectionIds: ['Alpha', 'Beta', 'Delta', 'Zulu'] }]);
});

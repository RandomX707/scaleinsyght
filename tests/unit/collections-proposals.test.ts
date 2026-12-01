import { expect, it } from 'vitest';
import { proposeCollections } from '../../apps/api/src/collection-proposals.js';

it('proposes deterministic transitive components from declared, parsed and probable-copy lineage', () => {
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

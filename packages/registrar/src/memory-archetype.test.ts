// GAP-116 (AM1, #775): the archetype a cartridge declares, canonical, for the factory to set on every run.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { memoryArchetypeOf } from './catalog.js';

describe('memoryArchetypeOf', () => {
  it('reads memory.archetype, then persistence.archetype, and resolves the pre-AM1 aliases', () => {
    assert.deepEqual(memoryArchetypeOf({ memory: { archetype: 'team-member' } }), { memoryArchetype: 'team-member' });
    assert.deepEqual(memoryArchetypeOf({ memory: { archetype: 'ephemeral' } }), { memoryArchetype: 'purpose-built' });
    assert.deepEqual(memoryArchetypeOf({ memory: { archetype: 'episodic' } }), { memoryArchetype: 'personal-assistant' });
    assert.deepEqual(memoryArchetypeOf({ persistence: { archetype: 'workspace' } }), { memoryArchetype: 'team-member' });
    assert.deepEqual(memoryArchetypeOf({ memory: { archetype: 'purpose-built' }, persistence: { archetype: 'workspace' } }), { memoryArchetype: 'purpose-built' });
  });
  it('names nothing for a missing, malformed or unknown declaration', () => {
    for (const c of [{}, { memory: {} }, { memory: 'x' }, { memory: { archetype: 7 } }, { memory: { archetype: 'chatty' } }, { persistence: null }]) {
      assert.deepEqual(memoryArchetypeOf(c as never), {}, JSON.stringify(c));
    }
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentRecord } from '../api/types.js';
import { FACTORY_SYSTEM_SERVICES, isFixtureAgent, visibleAgents } from './fleet-model.js';

const agent = (id: string, fixture?: boolean): AgentRecord => ({ id, name: id, version: '1.0.0', state: 'SLEEPING', model: 'm', ...(fixture === undefined ? {} : { fixture }) });

describe('visibleAgents', () => {
  const all = [agent('donna'), agent('echo-agent', true), agent('llm-summarizer', true), agent('nova', false)];
  it('hides fixtures by default and keeps everything else in order', () => {
    assert.deepEqual(visibleAgents(all, false).map((a) => a.id), ['donna', 'nova']);
  });
  it('shows fixtures when asked', () => {
    assert.deepEqual(visibleAgents(all, true).map((a) => a.id), ['donna', 'echo-agent', 'llm-summarizer', 'nova']);
  });
  it('treats only an explicit true as a fixture', () => {
    assert.equal(isFixtureAgent({}), false);
    assert.equal(isFixtureAgent({ fixture: true }), true);
  });
});

describe('factory services', () => {
  it('lists the two former built-in rows as services, not agents', () => {
    assert.deepEqual(FACTORY_SYSTEM_SERVICES.map((s) => s.id), ['gatekeeper-ingress', 'keymaster']);
  });
});

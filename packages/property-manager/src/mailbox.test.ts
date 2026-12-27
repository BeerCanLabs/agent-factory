import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRunStore, deliverToMailbox, type PropertyManagerState } from './index.js';

const message = (messageId: string, channelId = 'c1') => ({ channelId, messageId, content: messageId });

function fixture() {
  const runs = new MemoryRunStore();
  const state = { runs, agents: new Map(), idleTimers: new Map(), mailboxes: new Map() } as unknown as PropertyManagerState;
  const waiting = () => (state.mailboxes?.get('a')?.messages ?? []).map((m) => (m.payload as { content?: string }).content);
  return { runs, state, waiting };
}

describe('RT3 the mailbox takes each message once', () => {
  it('RT3 a message sent again under the same id is not delivered twice, before or after it is read', () => {
    const { state, waiting } = fixture();
    deliverToMailbox(state, 'a', message('m1'));
    deliverToMailbox(state, 'a', message('m1'));
    assert.deepEqual(waiting(), ['m1']);
    state.mailboxes!.get('a')!.messages.shift();
    deliverToMailbox(state, 'a', message('m1'));
    assert.deepEqual(waiting(), []);
  });

  it('RT3 a message that started a run is not also delivered to it', () => {
    const { runs, state, waiting } = fixture();
    runs.create({ agentId: 'a', state: 'WORKING', actor: 'x', trigger: 'conversation', input: message('m1') });
    deliverToMailbox(state, 'a', message('m1'));
    assert.deepEqual(waiting(), []);
  });

  it('RT3 the same id in another channel, another agent, and messages with no id are all delivered', () => {
    const { state, waiting } = fixture();
    deliverToMailbox(state, 'a', message('m1'));
    deliverToMailbox(state, 'a', message('m1', 'c2'));
    deliverToMailbox(state, 'b', message('m1'));
    deliverToMailbox(state, 'a', { content: 'plain' });
    deliverToMailbox(state, 'a', { content: 'plain' });
    assert.deepEqual(waiting(), ['m1', 'm1', 'plain', 'plain']);
    assert.equal(state.mailboxes!.get('b')!.messages.length, 1);
  });
});

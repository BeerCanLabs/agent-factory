import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ConversationHolders,
  CONVERSATION_HOLD_IDLE_MS_DEFAULT,
  conversationHoldIdleMs,
} from './conversation-handoff.js';

describe('conversation hand-off holds (#1330)', () => {
  it('defaults the idle TTL to two hours and reads FACTORY_CONVERSATION_HOLD_IDLE_MS', () => {
    assert.equal(conversationHoldIdleMs({}), CONVERSATION_HOLD_IDLE_MS_DEFAULT);
    assert.equal(conversationHoldIdleMs({ FACTORY_CONVERSATION_HOLD_IDLE_MS: '60000' }), 60_000);
    assert.equal(conversationHoldIdleMs({ FACTORY_CONVERSATION_HOLD_IDLE_MS: '0' }), 0);
    assert.equal(conversationHoldIdleMs({ FACTORY_CONVERSATION_HOLD_IDLE_MS: 'nope' }), CONVERSATION_HOLD_IDLE_MS_DEFAULT);
  });

  it('expires a hold after the idle TTL and keeps a touched hold', () => {
    let now = Date.parse('2026-12-21T16:45:29.000Z');
    const holders = new ConversationHolders({ now: () => now, idleMs: 2 * 60 * 60 * 1000 });
    holders.set('person', 'console', {
      from: 'manager',
      holder: 'builder',
      summary: 'budgets',
      at: new Date(now).toISOString(),
    });
    now += 60 * 60 * 1000;
    holders.touch('person', 'console');
    now += 90 * 60 * 1000;
    assert.equal(holders.get('person', 'console')?.holder, 'builder', 'a turn within the TTL keeps the hold');
    now += 2 * 60 * 60 * 1000;
    assert.equal(holders.get('person', 'console'), undefined, 'idle past the TTL drops the hold');
  });

  it('clears every hold whose holder is the reset agent', () => {
    const holders = new ConversationHolders({ idleMs: 0 });
    holders.set('a', 'console', { from: 'manager', holder: 'finley', summary: 's', at: new Date().toISOString() });
    holders.set('b', 'console', { from: 'manager', holder: 'builder', summary: 's', at: new Date().toISOString() });
    holders.set('a', 'discord', { from: 'manager', holder: 'finley', summary: 's', at: new Date().toISOString() });
    const cleared = holders.clearHolder('finley');
    assert.equal(cleared.length, 2);
    assert.equal(holders.get('a', 'console'), undefined);
    assert.equal(holders.get('a', 'discord'), undefined);
    assert.equal(holders.get('b', 'console')?.holder, 'builder');
  });
});

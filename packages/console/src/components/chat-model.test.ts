import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  activeHandoff,
  associateRepliesWithTurns,
  displayChatText,
  formatChatTimestamp,
  isHiddenChatStatus,
  nextPollDelay,
  noReplyReason,
  POLL_AWAITING_MAX_MS,
  POLL_IDLE_MAX_MS,
  POLL_MIN_MS,
  speakerLabel,
  stampOperatorTurnId,
} from './chat-model.js';
import type { ConversationEntry } from './unread-dm-model.js';

describe('#1329 chat model', () => {
  it('formats a local timestamp without the raw ISO string', () => {
    const formatted = formatChatTimestamp('2026-12-21T16:50:10.605Z', new Date('2026-12-21T18:00:00Z'));
    assert.doesNotMatch(formatted, /2026-12-21T16:50:10/);
    assert.ok(formatted.length > 0);
  });

  it('strips [no tools called] and ISO prefixes from visible text', () => {
    assert.equal(displayChatText('Hello there\n[no tools called]'), 'Hello there');
    assert.equal(displayChatText('[2026-12-21T16:50:10.605Z] Hello', '[no tools called]'), 'Hello');
    assert.equal(displayChatText('Answer\n-# [no tools called]'), 'Answer');
  });

  it('hides Turn handed to live-run status lines', () => {
    assert.equal(isHiddenChatStatus("[2026-12-21T16:50:10.605Z] Turn handed to Donna's live run."), true);
    assert.equal(isHiddenChatStatus('Donna is SLEEPING.'), false);
  });

  it('pairs a delayed reply with the operator turn it answers', () => {
    const entries: ConversationEntry[] = [
      { id: 'op-1', kind: 'operator', at: 't1', text: 'First question', orderSeq: 10, turnId: 'turn-1' },
      { id: 'op-2', kind: 'operator', at: 't2', text: 'Second question', orderSeq: 10, turnId: 'turn-2' },
      { id: 'reply-15', kind: 'reply', agentName: 'Donna', text: 'Answer one', at: 't3', seq: 15, turnId: 'turn-1' },
      { id: 'reply-20', kind: 'reply', agentName: 'Donna', text: 'Answer two', at: 't4', seq: 20, turnId: 'turn-2' },
    ];
    assert.deepEqual(
      associateRepliesWithTurns(entries).map((e) => e.text),
      ['First question', 'Answer one', 'Second question', 'Answer two'],
    );
  });

  it('stamps the operator message it is given with the returned turnId', () => {
    const stamped = stampOperatorTurnId(
      [{ id: 'op-1', kind: 'operator', at: 't1', text: 'Hello', orderSeq: 1 }],
      'turn-9',
      'op-1',
    );
    assert.equal(stamped[0].kind, 'operator');
    assert.equal(stamped[0].turnId, 'turn-9');
  });

  it('two overlapping sends resolving out of order each keep their own turnId', () => {
    let entries: ConversationEntry[] = [
      { id: 'op-a', kind: 'operator', at: 't1', text: 'First', orderSeq: 1 },
      { id: 'op-b', kind: 'operator', at: 't2', text: 'Second', orderSeq: 1 },
    ];
    // The second send's response lands first.
    entries = stampOperatorTurnId(entries, 'turn-b', 'op-b');
    entries = stampOperatorTurnId(entries, 'turn-a', 'op-a');
    const byId = Object.fromEntries(entries.map((e) => [e.id, e.turnId]));
    assert.deepEqual(byId, { 'op-a': 'turn-a', 'op-b': 'turn-b' });

    entries = [
      ...entries,
      { id: 'reply-5', kind: 'reply', agentName: 'Donna', text: 'Answer two', at: 't3', seq: 5, turnId: 'turn-b' },
      { id: 'reply-6', kind: 'reply', agentName: 'Donna', text: 'Answer one', at: 't4', seq: 6, turnId: 'turn-a' },
    ];
    assert.deepEqual(
      associateRepliesWithTurns(entries).map((e) => e.text),
      ['First', 'Answer one', 'Second', 'Answer two'],
    );
  });

  it('leaves entries alone when the sent bubble is gone', () => {
    const entries: ConversationEntry[] = [{ id: 'op-1', kind: 'operator', at: 't1', text: 'Hello', orderSeq: 1 }];
    assert.equal(stampOperatorTurnId(entries, 'turn-9', 'op-missing')[0].turnId, undefined);
  });

  it('labels a holder reply as speaking for the open agent', () => {
    assert.equal(
      speakerLabel({
        replyAgentId: 'finley',
        openAgentId: 'factory-manager',
        openAgentName: 'Factory Manager',
        fleet: [{ id: 'finley', name: 'Chuck Finley' }],
        fallbackName: 'Factory Manager',
      }),
      'Chuck Finley (for Factory Manager)',
    );
    assert.equal(
      speakerLabel({
        replyAgentId: 'donna',
        openAgentId: 'donna',
        openAgentName: 'Donna',
        fleet: [{ id: 'donna', name: 'Donna' }],
        fallbackName: 'Donna',
      }),
      'Donna',
    );
  });

  it('shows a hand-off only when another agent holds the conversation', () => {
    assert.equal(activeHandoff({ holder: 'finley', frontDoor: 'factory-manager' }, 'factory-manager')?.holder, 'finley');
    assert.equal(activeHandoff({ holder: 'factory-manager', frontDoor: 'factory-manager' }, 'factory-manager'), null);
    assert.equal(activeHandoff(null, 'factory-manager'), null);
    assert.equal(activeHandoff(undefined, 'factory-manager'), null);
  });
});

describe('GAP-439 chat polling and the no-reply reason', () => {
  it('backs off: doubles with nothing new, capped short while awaiting and long when idle, and resets on news', () => {
    assert.equal(nextPollDelay(POLL_MIN_MS, { gotNew: false, awaiting: true }), 2 * POLL_MIN_MS);
    assert.equal(nextPollDelay(POLL_AWAITING_MAX_MS, { gotNew: false, awaiting: true }), POLL_AWAITING_MAX_MS);
    assert.equal(nextPollDelay(POLL_AWAITING_MAX_MS, { gotNew: false, awaiting: false }), 2 * POLL_AWAITING_MAX_MS);
    assert.equal(nextPollDelay(POLL_IDLE_MAX_MS, { gotNew: false, awaiting: false }), POLL_IDLE_MAX_MS);
    assert.equal(nextPollDelay(POLL_IDLE_MAX_MS, { gotNew: true, awaiting: false }), POLL_MIN_MS);
    assert.equal(nextPollDelay(0, { gotNew: false, awaiting: true }), POLL_MIN_MS);
  });

  it('names the reason in plain words', () => {
    assert.match(noReplyReason('Ada', { state: 'FAILED', error: 'upstream model 502' }), /^Ada could not answer: its AI model could not be reached\./);
    assert.match(noReplyReason('Ada', { state: 'FAILED', error: 'boom in a tool' }), /^Ada could not answer: its work stopped with an error\./);
    assert.match(noReplyReason('Ada', { state: 'DONE' }), /^Ada finished without replying here\./);
    assert.match(noReplyReason('Ada', null), /^No reply from Ada after a minute\. It may not be able to reach its AI model\./);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ConsoleReplyItem, UnreadDmsSummary } from '../api/types.js';
import {
  buildUnreadAgentEntries,
  initialInfoEntry,
  mergeConversationReplies,
  refreshUnreadSummary,
  resolveUnreadTotal,
  unreadDmAriaLabel,
} from './unread-dm-model.js';

describe('#782 unread-dm-model', () => {
  it('AC 5: formats accessible screen reader labels (singular and plural)', () => {
    assert.equal(unreadDmAriaLabel(2), '2 unread messages from your agents');
    assert.equal(unreadDmAriaLabel(1), '1 unread message from your agents');
    assert.equal(unreadDmAriaLabel(2, 'Donna'), '2 unread messages from Donna');
    assert.equal(unreadDmAriaLabel(1, 'Donna'), '1 unread message from Donna');
  });

  it('AC 1 & AC 4: builds sorted per-agent unread list and filters zero/invalid counts', () => {
    const entries = buildUnreadAgentEntries(
      [
        { id: 'donna', name: 'Donna' },
        { id: 'higgins', name: 'Higgins' },
        { id: 'coach', name: 'Coach' },
      ],
      { donna: 2, higgins: 0, coach: -1, unknown: 3 },
    );
    assert.deepEqual(entries, [
      { agentId: 'unknown', agentName: 'unknown', count: 3 },
      { agentId: 'donna', agentName: 'Donna', count: 2 },
    ]);
    assert.equal(resolveUnreadTotal(undefined, { donna: 2, higgins: 0 }), 2);
    assert.equal(resolveUnreadTotal(0, { donna: 2 }), 0);
  });

  it('AC 2: merges replies and unprompted console DMs in seq order without duplicates', () => {
    const base = [
      initialInfoEntry('donna', 'Donna', 'SLEEPING'),
      { id: 'op-1', kind: 'operator' as const, at: '2026-12-07T00:00:01Z', text: 'Hello', orderSeq: 10 },
    ];
    const items: ConsoleReplyItem[] = [
      { seq: 25, runId: 'run-2', content: 'Third item: DM follow-up', at: '2026-12-07T00:00:04Z', kind: 'dm', unprompted: true, unread: false },
      { seq: 15, turnId: 'turn-1', runId: 'run-1', content: 'First item: reply', at: '2026-12-07T00:00:02Z' },
      { seq: 20, runId: 'run-1', content: 'Earlier DM', at: '2026-12-07T00:00:03Z', kind: 'dm', unprompted: true, unread: false },
      { seq: 5, turnId: 'turn-0', runId: 'run-0', content: 'Pre-prompt reply', at: '2026-12-07T00:00:00Z' },
    ];
    const merged = mergeConversationReplies(base, items, 'Donna');
    assert.deepEqual(
      merged.map((e) => ({ kind: e.kind, text: e.text })),
      [
        { kind: 'info', text: base[0].text },
        { kind: 'reply', text: 'Pre-prompt reply' },
        { kind: 'operator', text: 'Hello' },
        { kind: 'reply', text: 'First item: reply' },
        { kind: 'dm', text: 'Earlier DM' },
        { kind: 'dm', text: 'Third item: DM follow-up' },
      ],
    );

    // Re-applying overlapping sequence numbers is strictly idempotent.
    const again = mergeConversationReplies(merged, [items[0], items[2]], 'Donna');
    assert.deepEqual(again, merged);
  });

  it('AC 3: refreshUnreadSummary updates state from polling without throwing on transient errors', async () => {
    let state: UnreadDmsSummary = { total: 0, byAgent: {} };
    let calls = 0;
    const fetchFn = async (): Promise<UnreadDmsSummary> => {
      calls += 1;
      if (calls === 1) return { total: 2, byAgent: { donna: 2 } };
      if (calls === 2) throw new Error('network glitch');
      return { total: 0, byAgent: {} };
    };

    await refreshUnreadSummary(fetchFn, (next) => {
      state = next;
    });
    assert.deepEqual(state, { total: 2, byAgent: { donna: 2 } });

    // Transient failure preserves existing count instead of flickering to zero.
    await refreshUnreadSummary(fetchFn, (next) => {
      state = next;
    });
    assert.deepEqual(state, { total: 2, byAgent: { donna: 2 } });

    // Subsequent poll clears back to 0 when read.
    await refreshUnreadSummary(fetchFn, (next) => {
      state = next;
    });
    assert.deepEqual(state, { total: 0, byAgent: {} });
  });
});

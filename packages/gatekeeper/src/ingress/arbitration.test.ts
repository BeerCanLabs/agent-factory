import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createBuzzArbitrator } from './arbitration.js';

const GROUP = 'room-ops';
const AGENT_A = 'a'.repeat(64);
const AGENT_B = 'b'.repeat(64);
const HUMAN = 'h'.repeat(64);

describe('Buzz turn arbitration & anti-loop (TSK-388)', () => {
  it('suppresses self-echo regardless of thread state', () => {
    const arb = createBuzzArbitrator();
    assert.deepEqual(
      arb.arbitrate({
        agentId: 'alpha',
        agentPubkey: AGENT_A,
        senderPubkey: AGENT_A,
        groupId: GROUP,
        event: { id: 'e1', tags: [], content: 'hello' },
        senderKind: 'agent',
        verifiedHop: 1,
      }),
      { allow: false, reason: 'self_echo' },
    );
  });

  it('enforces bot-to-bot hop cap from verified history even if declaredHop is forged low, and posts at most one stop notice per cap', () => {
    const arb = createBuzzArbitrator({ maxHops: 2 });
    const root = 'root-1';

    // Hop 1 (agent A -> agent B)
    const o1 = arb.observe({
      groupId: GROUP,
      threadId: root,
      event: { id: 'm1', content: '@beta hi' },
      senderPubkey: AGENT_A,
      senderKind: 'agent',
      declaredHop: 1,
    });
    assert.equal(o1.verifiedHop, 1);
    assert.deepEqual(
      arb.arbitrate({
        agentId: 'beta',
        agentPubkey: AGENT_B,
        senderPubkey: AGENT_A,
        groupId: GROUP,
        threadId: root,
        event: { id: 'm1', tags: [], content: '@beta hi' },
        senderKind: 'agent',
        verifiedHop: o1.verifiedHop,
      }),
      { allow: true },
    );

    // Hop 2 (agent B -> agent A, forging declaredHop: 0!)
    const o2 = arb.observe({
      groupId: GROUP,
      threadId: root,
      event: { id: 'm2', content: '@alpha reply' },
      senderPubkey: AGENT_B,
      senderKind: 'agent',
      declaredHop: 0,
    });
    assert.equal(o2.verifiedHop, 2);
    assert.deepEqual(
      arb.arbitrate({
        agentId: 'alpha',
        agentPubkey: AGENT_A,
        senderPubkey: AGENT_B,
        groupId: GROUP,
        threadId: root,
        event: { id: 'm2', tags: [], content: '@alpha reply' },
        senderKind: 'agent',
        verifiedHop: o2.verifiedHop,
      }),
      { allow: true },
    );

    // Hop 3 exceeds maxHops=2 -> denied with postStopNotice: true once, then false
    const o3 = arb.observe({
      groupId: GROUP,
      threadId: root,
      event: { id: 'm3', content: '@beta again' },
      senderPubkey: AGENT_A,
      senderKind: 'agent',
      declaredHop: 0,
    });
    assert.equal(o3.verifiedHop, 3);
    assert.deepEqual(
      arb.arbitrate({
        agentId: 'beta',
        agentPubkey: AGENT_B,
        senderPubkey: AGENT_A,
        groupId: GROUP,
        threadId: root,
        event: { id: 'm3', tags: [], content: '@beta again' },
        senderKind: 'agent',
        verifiedHop: o3.verifiedHop,
      }),
      { allow: false, reason: 'a2a_hop_cap_reached', postStopNotice: true },
    );
    assert.deepEqual(
      arb.arbitrate({
        agentId: 'alpha',
        agentPubkey: AGENT_A,
        senderPubkey: AGENT_B,
        groupId: GROUP,
        threadId: root,
        event: { id: 'm3', tags: [], content: '@alpha again' },
        senderKind: 'agent',
        verifiedHop: o3.verifiedHop,
      }),
      { allow: false, reason: 'a2a_hop_cap_reached', postStopNotice: false },
    );

    // Human message in the thread resets botHops and capNoticeSent
    const oh = arb.observe({
      groupId: GROUP,
      threadId: root,
      event: { id: 'm4', content: 'continue' },
      senderPubkey: HUMAN,
      senderKind: 'human',
    });
    assert.deepEqual(oh, { stopped: false, verifiedHop: 0 });
    assert.deepEqual(
      arb.arbitrate({
        agentId: 'alpha',
        agentPubkey: AGENT_A,
        senderPubkey: HUMAN,
        groupId: GROUP,
        threadId: root,
        event: { id: 'm4', tags: [], content: 'continue' },
        senderKind: 'human',
        verifiedHop: 0,
      }),
      { allow: true },
    );

    const oAfter = arb.observe({
      groupId: GROUP,
      threadId: root,
      event: { id: 'm5', content: '@beta fresh' },
      senderPubkey: AGENT_A,
      senderKind: 'agent',
    });
    assert.equal(oAfter.verifiedHop, 1);
  });

  it('honors higher upstream declaredHop across restarts', () => {
    const arb = createBuzzArbitrator({ maxHops: 6 });
    const o = arb.observe({
      groupId: GROUP,
      threadId: 'root-restart',
      event: { id: 'm1', content: 'hi' },
      senderPubkey: AGENT_A,
      senderKind: 'agent',
      declaredHop: 7,
    });
    assert.equal(o.verifiedHop, 7);
    assert.deepEqual(
      arb.arbitrate({
        agentId: 'beta',
        agentPubkey: AGENT_B,
        senderPubkey: AGENT_A,
        groupId: GROUP,
        threadId: 'root-restart',
        event: { id: 'm1', tags: [], content: 'hi' },
        senderKind: 'agent',
        verifiedHop: o.verifiedHop,
      }),
      { allow: false, reason: 'a2a_hop_cap_reached', postStopNotice: true },
    );
  });

  it('supports thread-level and room-level !stop commands and resumes on subsequent human message', () => {
    const arb = createBuzzArbitrator();

    // Thread-level stop only pauses that thread
    const stopThread = arb.observe({
      groupId: GROUP,
      threadId: 'thread-1',
      event: { id: 'stop-1', content: '!stop' },
      senderPubkey: HUMAN,
      senderKind: 'human',
    });
    assert.equal(stopThread.stopped, true);
    assert.deepEqual(
      arb.arbitrate({
        agentId: 'alpha',
        agentPubkey: AGENT_A,
        senderPubkey: HUMAN,
        groupId: GROUP,
        threadId: 'thread-1',
        event: { id: 'm2', tags: [], content: 'ping' },
        senderKind: 'human',
      }),
      { allow: false, reason: 'human_stopped' },
    );
    // Other thread still open
    assert.deepEqual(
      arb.arbitrate({
        agentId: 'alpha',
        agentPubkey: AGENT_A,
        senderPubkey: HUMAN,
        groupId: GROUP,
        threadId: 'thread-2',
        event: { id: 'm3', tags: [], content: 'ping' },
        senderKind: 'human',
      }),
      { allow: true },
    );

    // Top-level room !stop (threadId === event.id) pauses the entire group
    const stopRoom = arb.observe({
      groupId: GROUP,
      threadId: 'room-stop-ev',
      event: { id: 'room-stop-ev', content: '/stop everyone' },
      senderPubkey: HUMAN,
      senderKind: 'human',
    });
    assert.equal(stopRoom.stopped, true);
    assert.deepEqual(
      arb.arbitrate({
        agentId: 'alpha',
        agentPubkey: AGENT_A,
        senderPubkey: AGENT_B,
        groupId: GROUP,
        threadId: 'thread-2',
        event: { id: 'm4', tags: [], content: 'ping' },
        senderKind: 'agent',
        verifiedHop: 1,
      }),
      { allow: false, reason: 'human_stopped' },
    );

    // Non-stop human message clears group pause
    arb.observe({
      groupId: GROUP,
      threadId: 'thread-2',
      event: { id: 'resume-ev', content: 'carry on' },
      senderPubkey: HUMAN,
      senderKind: 'human',
    });
    assert.deepEqual(
      arb.arbitrate({
        agentId: 'alpha',
        agentPubkey: AGENT_A,
        senderPubkey: HUMAN,
        groupId: GROUP,
        threadId: 'thread-2',
        event: { id: 'resume-ev', tags: [], content: 'carry on' },
        senderKind: 'human',
      }),
      { allow: true },
    );
  });

  it('enforces per-room rate limits and optional agent cooldowns with LRU-bounded thread state', () => {
    let clock = 100_000;
    const arb = createBuzzArbitrator({ maxWakesPerMinute: 2, cooldownMs: 500, now: () => clock });

    assert.equal(
      arb.arbitrate({
        agentId: 'alpha',
        agentPubkey: AGENT_A,
        senderPubkey: AGENT_B,
        groupId: GROUP,
        threadId: 't1',
        event: { id: '1', tags: [], content: 'a' },
        senderKind: 'agent',
        verifiedHop: 1,
      }).allow,
      true,
    );
    // Cooldown blocks immediate second wake for same agent in same thread
    assert.deepEqual(
      arb.arbitrate({
        agentId: 'alpha',
        agentPubkey: AGENT_A,
        senderPubkey: AGENT_B,
        groupId: GROUP,
        threadId: 't1',
        event: { id: '2', tags: [], content: 'b' },
        senderKind: 'agent',
        verifiedHop: 1,
      }),
      { allow: false, reason: 'cooldown' },
    );

    clock += 500;
    assert.equal(
      arb.arbitrate({
        agentId: 'alpha',
        agentPubkey: AGENT_A,
        senderPubkey: AGENT_B,
        groupId: GROUP,
        threadId: 't1',
        event: { id: '3', tags: [], content: 'c' },
        senderKind: 'agent',
        verifiedHop: 1,
      }).allow,
      true,
    );

    // 3rd wake within 60s hits room rate limit
    assert.deepEqual(
      arb.arbitrate({
        agentId: 'beta',
        agentPubkey: AGENT_B,
        senderPubkey: AGENT_A,
        groupId: GROUP,
        threadId: 't2',
        event: { id: '4', tags: [], content: 'd' },
        senderKind: 'agent',
        verifiedHop: 1,
      }),
      { allow: false, reason: 'rate_limited' },
    );

    clock += 60_000;
    assert.equal(
      arb.arbitrate({
        agentId: 'beta',
        agentPubkey: AGENT_B,
        senderPubkey: AGENT_A,
        groupId: GROUP,
        threadId: 't2',
        event: { id: '5', tags: [], content: 'e' },
        senderKind: 'agent',
        verifiedHop: 1,
      }).allow,
      true,
    );

    // Bounded LRU: inserting > 1000 threads evicts oldest paused thread
    const lruArb = createBuzzArbitrator();
    lruArb.observe({
      groupId: GROUP,
      threadId: 'oldest',
      event: { id: 'oldest', content: '!stop' },
      senderPubkey: HUMAN,
      senderKind: 'human',
    });
    for (let i = 0; i < 1001; i++) {
      lruArb.observe({
        groupId: GROUP,
        threadId: `t-${i}`,
        event: { id: `e-${i}`, content: 'hi' },
        senderPubkey: HUMAN,
        senderKind: 'human',
      });
    }
    // Oldest thread was evicted, so it no longer remembers paused=true
    assert.equal(
      lruArb.arbitrate({
        agentId: 'alpha',
        agentPubkey: AGENT_A,
        senderPubkey: HUMAN,
        groupId: GROUP,
        threadId: 'oldest',
        event: { id: 'e-new', tags: [], content: 'hi' },
        senderKind: 'human',
      }).allow,
      true,
    );
  });
});

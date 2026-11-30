/**
 * Buzz (NIP-29) turn arbitration and anti-loop controller (GAP-304 / TSK-388).
 *
 * Enforces deterministic bot-to-bot hop caps (`MAX_A2A_HOPS`), per-room wake rate limits,
 * optional agent cooldowns, self-echo suppression, and human preemption (`!stop` / `!pause` / `/stop`
 * and human thread/room resets).
 *
 * Hop counts are tracked from verified room history and never trusted downward from inbound tags,
 * while still honoring higher upstream declared hops across process restarts.
 */
import {
  DEFAULT_MAX_A2A_HOPS,
  extractThreadRoot,
  isHumanStopCommand,
  parseA2ATag,
  type A2ASenderKind,
} from '@beercanlabs/factory-contract';

export type BuzzArbitrationDecision =
  | { allow: true }
  | { allow: false; reason: string; postStopNotice?: boolean };

export type BuzzObserveInput = {
  groupId: string;
  threadId: string;
  event: { id: string; content: string };
  senderPubkey: string;
  senderActor?: string;
  senderKind: 'human' | 'agent';
  declaredHop?: number;
};

export type BuzzObserveResult = {
  stopped: boolean;
  verifiedHop: number;
};

export type BuzzArbitrateContext = {
  agentId: string;
  agentPubkey: string;
  senderPubkey: string;
  senderActor?: string;
  groupId: string;
  event: { id: string; tags: string[][]; content: string };
  threadId?: string;
  senderKind?: A2ASenderKind;
  verifiedHop?: number;
};

export type BuzzArbitratorOptions = {
  maxHops?: number;
  maxWakesPerMinute?: number;
  cooldownMs?: number;
  now?: () => number;
};

type ThreadState = {
  botHops: number;
  paused: boolean;
  capNoticeSent: boolean;
  lastAgentWakeAt: Map<string, number>;
};

type GroupState = {
  paused: boolean;
  wakeTimestamps: number[];
};

const MAX_THREADS = 1000;
const RATE_WINDOW_MS = 60_000;

export function createBuzzArbitrator(opts: BuzzArbitratorOptions = {}) {
  const maxHops = opts.maxHops ?? DEFAULT_MAX_A2A_HOPS;
  const maxWakesPerMinute = opts.maxWakesPerMinute ?? 20;
  const cooldownMs = opts.cooldownMs ?? 0;
  const now = opts.now ?? (() => Date.now());

  const threads = new Map<string, ThreadState>();
  const groups = new Map<string, GroupState>();

  function touchThread(groupId: string, threadId: string): ThreadState {
    const key = `${groupId}\0${threadId}`;
    let state = threads.get(key);
    if (state) {
      threads.delete(key);
      threads.set(key, state);
      return state;
    }
    state = { botHops: 0, paused: false, capNoticeSent: false, lastAgentWakeAt: new Map() };
    threads.set(key, state);
    if (threads.size > MAX_THREADS) {
      const oldest = threads.keys().next().value;
      if (oldest !== undefined) threads.delete(oldest);
    }
    return state;
  }

  function getGroup(groupId: string): GroupState {
    let g = groups.get(groupId);
    if (!g) {
      g = { paused: false, wakeTimestamps: [] };
      groups.set(groupId, g);
    }
    return g;
  }

  function observe(input: BuzzObserveInput): BuzzObserveResult {
    const thread = touchThread(input.groupId, input.threadId);
    const group = getGroup(input.groupId);

    if (input.senderKind === 'human') {
      thread.botHops = 0;
      thread.capNoticeSent = false;
      if (isHumanStopCommand(input.event.content)) {
        thread.paused = true;
        if (input.threadId === input.event.id) {
          group.paused = true;
        }
        return { stopped: true, verifiedHop: 0 };
      }
      thread.paused = false;
      group.paused = false;
      return { stopped: false, verifiedHop: 0 };
    }

    const declared =
      typeof input.declaredHop === 'number' && Number.isFinite(input.declaredHop)
        ? Math.max(0, Math.floor(input.declaredHop))
        : 0;
    const verifiedHop = Math.max(thread.botHops + 1, declared);
    thread.botHops = verifiedHop;
    return { stopped: false, verifiedHop };
  }

  function arbitrate(ctx: BuzzArbitrateContext): BuzzArbitrationDecision {
    if (ctx.senderPubkey === ctx.agentPubkey) {
      return { allow: false, reason: 'self_echo' };
    }

    const threadId = ctx.threadId ?? extractThreadRoot(ctx.event);
    const thread = touchThread(ctx.groupId, threadId);
    const group = getGroup(ctx.groupId);

    if (thread.paused || group.paused) {
      return { allow: false, reason: 'human_stopped' };
    }

    const senderKind = ctx.senderKind ?? parseA2ATag(ctx.event.tags)?.senderKind ?? 'human';
    if (senderKind === 'system-notice') {
      return { allow: false, reason: 'system_notice' };
    }

    const t = now();
    while (group.wakeTimestamps.length > 0 && t - group.wakeTimestamps[0] >= RATE_WINDOW_MS) {
      group.wakeTimestamps.shift();
    }
    if (group.wakeTimestamps.length >= maxWakesPerMinute) {
      return { allow: false, reason: 'rate_limited' };
    }

    const verifiedHop =
      ctx.verifiedHop ?? (senderKind === 'agent' ? Math.max(thread.botHops, parseA2ATag(ctx.event.tags)?.hop ?? 0) : 0);
    if (senderKind === 'agent' && verifiedHop > maxHops) {
      const postStopNotice = !thread.capNoticeSent;
      thread.capNoticeSent = true;
      return { allow: false, reason: 'a2a_hop_cap_reached', postStopNotice };
    }

    if (cooldownMs > 0 && senderKind === 'agent') {
      const last = thread.lastAgentWakeAt.get(ctx.agentId);
      if (last !== undefined && t - last < cooldownMs) {
        return { allow: false, reason: 'cooldown' };
      }
      thread.lastAgentWakeAt.set(ctx.agentId, t);
    }

    group.wakeTimestamps.push(t);
    return { allow: true };
  }

  return { observe, arbitrate };
}

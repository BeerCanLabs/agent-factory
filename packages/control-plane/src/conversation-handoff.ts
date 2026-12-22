/**
 * E7-S7 (#1218): conversation hand-off. One agent (the front door) hands a person's conversation to another agent on its
 * admin-set `handoffAgents` allow-list; later turns from that person on that surface route to the holder, with the hand-off
 * summary and page context, until the holder hands it back. The holder is held in memory only: a restart returns every
 * conversation to the front door. The holder never widens privileges: it acts as the person under its own policy.
 *
 * Holds expire after an idle TTL (default 2 hours, `FACTORY_CONVERSATION_HOLD_IDLE_MS`), refreshed on turns while held.
 * Resetting the holder agent, or an operator `POST /api/v1/agents/:id/handback`, also returns the conversation.
 *
 *   POST /api/v1/runs/:id/handoff   { to, summary, pageContext? }  (the handing agent's run token)
 *   POST /api/v1/runs/:id/handback  {}                              (the holder's run token)
 *   POST /api/v1/agents/:id/handback {}                             (the signed-in person, their own conversation)
 */
import type http from 'node:http';
import { authenticateRun, json, readJson, type FactoryState } from './app.js';

export type ConversationHold = {
  from: string;
  grantedBy?: string;
  holder: string;
  summary: string;
  pageContext?: unknown;
  at: string;
  /** Last turn while held; idle expiry uses this, falling back to `at`. */
  lastActivityAt?: string;
};

export type ActiveHandoff = {
  holder: string;
  frontDoor: string;
  handedAt: string;
  summary?: string;
};

const BACKGROUND_TRIGGERS = new Set(['schedule', 'cron', 'smoke', 'webhook', 'agent', 'system']);
const SUMMARY_MAX = 8_000;
const CONTEXT_MAX = 8_000;

/** Default idle TTL for an abandoned hand-off: two hours. */
export const CONVERSATION_HOLD_IDLE_MS_DEFAULT = 2 * 60 * 60 * 1000;

/** Idle TTL in milliseconds. `0` disables expiry. Invalid values fall back to the default. */
export function conversationHoldIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FACTORY_CONVERSATION_HOLD_IDLE_MS;
  if (raw === undefined || raw === '') return CONVERSATION_HOLD_IDLE_MS_DEFAULT;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : CONVERSATION_HOLD_IDLE_MS_DEFAULT;
}

export class ConversationHolders {
  private readonly holds = new Map<string, ConversationHold>();
  private readonly now: () => number;
  private readonly idleMs: number;

  constructor(opts?: { now?: () => number; idleMs?: number }) {
    this.now = opts?.now ?? (() => Date.now());
    this.idleMs = opts?.idleMs ?? conversationHoldIdleMs();
  }

  private static key(actor: string, surface: string): string {
    return `${surface}\u0000${actor}`;
  }

  private static split(key: string): { actor: string; surface: string } {
    const sep = key.indexOf('\u0000');
    return { surface: key.slice(0, sep), actor: key.slice(sep + 1) };
  }

  private expired(hold: ConversationHold): boolean {
    if (this.idleMs <= 0) return false;
    const stamp = Date.parse(hold.lastActivityAt ?? hold.at);
    if (Number.isNaN(stamp)) return false;
    return this.now() - stamp >= this.idleMs;
  }

  get(actor: string, surface: string): ConversationHold | undefined {
    const key = ConversationHolders.key(actor, surface);
    const hold = this.holds.get(key);
    if (!hold) return undefined;
    if (this.expired(hold)) {
      this.holds.delete(key);
      return undefined;
    }
    return hold;
  }

  set(actor: string, surface: string, hold: ConversationHold): void {
    const at = hold.at;
    this.holds.set(ConversationHolders.key(actor, surface), {
      ...hold,
      lastActivityAt: hold.lastActivityAt ?? at,
    });
  }

  touch(actor: string, surface: string): void {
    const hold = this.get(actor, surface);
    if (!hold) return;
    hold.lastActivityAt = new Date(this.now()).toISOString();
    this.holds.set(ConversationHolders.key(actor, surface), hold);
  }

  clear(actor: string, surface: string): boolean {
    return this.holds.delete(ConversationHolders.key(actor, surface));
  }

  /** Every live hold, dropping any that have gone idle. */
  list(): Array<{ actor: string; surface: string; hold: ConversationHold }> {
    const out: Array<{ actor: string; surface: string; hold: ConversationHold }> = [];
    for (const key of [...this.holds.keys()]) {
      const { actor, surface } = ConversationHolders.split(key);
      const hold = this.get(actor, surface);
      if (hold) out.push({ actor, surface, hold });
    }
    return out;
  }

  /** Drop every hold whose holder is `holder`. Returns the holds that were cleared. */
  clearHolder(holder: string): Array<{ actor: string; surface: string; hold: ConversationHold }> {
    const cleared: Array<{ actor: string; surface: string; hold: ConversationHold }> = [];
    for (const entry of this.list()) {
      if (entry.hold.holder !== holder) continue;
      this.holds.delete(ConversationHolders.key(entry.actor, entry.surface));
      cleared.push(entry);
    }
    return cleared;
  }
}

export function holdersOf(state: FactoryState): ConversationHolders {
  const s = state as FactoryState & { conversationHolders?: ConversationHolders };
  return (s.conversationHolders ??= new ConversationHolders());
}

export function handoffAgentsOf(state: FactoryState, agentId: string): string[] {
  const list = state.policies.has(agentId) ? state.policies.get(agentId).handoffAgents : undefined;
  return Array.isArray(list) ? list.filter((a): a is string => typeof a === 'string' && a.length > 0) : [];
}

function ledger(state: FactoryState, action: string, agentId: string, actor: string, runId?: string, person?: { actor: string; surface: string }): void {
  // `subject` is the person whose conversation moved and `surface` where; `agentId` is the agent it went to (or came back to).
  state.ledger.append({ timestamp: new Date().toISOString(), agentId, ...(runId ? { runId } : {}), type: 'action', action, actor, ...(person ? { subject: person.actor, surface: person.surface } : {}) });
}

/** Who a hand-off is for, or why there is no one: scheduled, helper and system turns never hand a conversation off. */
function personOf(run: { trigger: string; parentRunId?: string; caller?: { actor?: string; channel?: string } }): { actor: string; surface: string } | undefined {
  if (run.parentRunId || BACKGROUND_TRIGGERS.has(run.trigger)) return undefined;
  const actor = run.caller?.actor;
  if (!actor || actor.startsWith('factory:') || actor.startsWith('system')) return undefined;
  return { actor, surface: run.caller?.channel ?? 'console' };
}

function actorsOf(actor: string, aliases?: ReadonlySet<string>): Set<string> {
  const out = new Set<string>([actor]);
  if (aliases) for (const a of aliases) out.add(a);
  return out;
}

function toActive(hold: ConversationHold): ActiveHandoff {
  return {
    holder: hold.holder,
    frontDoor: hold.from,
    handedAt: hold.at,
    ...(hold.summary ? { summary: hold.summary } : {}),
  };
}

/** The caller's live hand-off whose front door is `agentId`, or null. Prefers the console surface. */
export function activeHandoffFor(
  state: FactoryState,
  agentId: string,
  actor: string,
  aliases?: ReadonlySet<string>,
): ActiveHandoff | null {
  const wanted = actorsOf(actor, aliases);
  const matches = holdersOf(state).list().filter((e) => wanted.has(e.actor) && e.hold.from === agentId);
  const preferred = matches.find((e) => e.surface === 'console') ?? matches[0];
  return preferred ? toActive(preferred.hold) : null;
}

/** Clear every hold pointing at `holderId` (used when that agent is reset). */
export function clearHoldsForHolder(state: FactoryState, holderId: string, actor: string): number {
  const cleared = holdersOf(state).clearHolder(holderId);
  for (const entry of cleared) {
    ledger(state, 'HANDBACK', entry.hold.from, actor, undefined, { actor: entry.actor, surface: entry.surface });
  }
  return cleared.length;
}

/**
 * Operator hand-back: the signed-in person returns their own conversation with `agentId` (the front door) from whoever
 * currently holds it. `cleared` is false when there was no live hold.
 */
export function operatorHandback(
  state: FactoryState,
  agentId: string,
  actor: string,
  aliases?: ReadonlySet<string>,
): { ok: true; returnedTo: string; cleared: boolean } {
  const wanted = actorsOf(actor, aliases);
  const holders = holdersOf(state);
  let cleared = false;
  for (const entry of holders.list()) {
    if (!wanted.has(entry.actor) || entry.hold.from !== agentId) continue;
    holders.clear(entry.actor, entry.surface);
    ledger(state, 'HANDBACK', entry.hold.from, actor, undefined, { actor: entry.actor, surface: entry.surface });
    cleared = true;
  }
  return { ok: true, returnedTo: agentId, cleared };
}

export async function handleConversationHandoff(
  state: FactoryState,
  run: NonNullable<Awaited<ReturnType<typeof authenticateRun>>>,
  kind: 'handoff' | 'handback',
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const runActor = `run:${run.agentId}:${run.runId}`;
  const holders = holdersOf(state);
  const person = personOf(run as never);
  if (kind === 'handback') {
    const hold = person ? holders.get(person.actor, person.surface) : undefined;
    if (!person || !hold || hold.holder !== run.agentId) return json(res, 409, { error: 'not_the_holder' });
    holders.clear(person.actor, person.surface);
    ledger(state, 'HANDBACK', hold.from, runActor, run.runId, person);
    return json(res, 200, { ok: true, returnedTo: hold.from });
  }
  const body = (await readJson(req)) as { to?: unknown; summary?: unknown; pageContext?: unknown };
  const to = typeof body.to === 'string' ? body.to : '';
  const refuse = (status: number, error: string) => {
    ledger(state, 'HANDOFF_REFUSED', to || run.agentId, runActor, run.runId, person);
    return json(res, status, { error, message: `${run.agentId} may not hand off to ${to || '(none)'}` });
  };
  const caller = state.agents.get(run.agentId);
  if (!person || !caller || caller.ephemeral) return refuse(403, 'handoff_not_allowed');
  if (!to || to === run.agentId || !handoffAgentsOf(state, run.agentId).includes(to) || !state.agents.has(to)) return refuse(403, 'handoff_not_allowed');
  const existing = holders.get(person.actor, person.surface);
  if (existing && existing.holder !== run.agentId) return refuse(409, 'conversation_held_elsewhere');
  const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
  if (!summary || summary.length > SUMMARY_MAX) return refuse(400, `summary is required, at most ${SUMMARY_MAX} characters`);
  if (body.pageContext !== undefined && JSON.stringify(body.pageContext).length > CONTEXT_MAX) return refuse(400, 'pageContext is too large');
  const at = new Date().toISOString();
  holders.set(person.actor, person.surface, {
    from: existing?.from ?? run.agentId,
    grantedBy: run.agentId,
    holder: to,
    summary,
    ...(body.pageContext !== undefined ? { pageContext: body.pageContext } : {}),
    at,
    lastActivityAt: at,
  });
  ledger(state, 'HANDOFF', to, runActor, run.runId, person);
  json(res, 200, { ok: true, holder: to });
}

/**
 * Where a person's turn to `agentId` goes: the holder, when this person holds a hand-off from that agent and the holder
 * still exists; otherwise the agent itself. The payload carries the hand-off summary and page context.
 */
export function routeToHolder(state: FactoryState, agentId: string, actor: string, surface: string, payload: unknown): { agentId: string; payload: unknown } {
  const holders = holdersOf(state);
  const hold = holders.get(actor, surface);
  if (!hold || hold.from !== agentId || hold.holder === agentId) return { agentId, payload };
  const holder = state.agents.get(hold.holder);
  // A hold is only as good as the allow-list of the agent that granted it (the previous holder, for a chained hand-off): a removed or vanished holder drops the hold.
  if (!holder || !handoffAgentsOf(state, hold.grantedBy ?? agentId).includes(hold.holder)) {
    holders.clear(actor, surface);
    return { agentId, payload };
  }
  holders.touch(actor, surface);
  const base = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : { text: payload };
  return {
    agentId: hold.holder,
    payload: { ...base, handoff: { from: hold.from, summary: hold.summary, ...(hold.pageContext !== undefined ? { pageContext: hold.pageContext } : {}) } },
  };
}

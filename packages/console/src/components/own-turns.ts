// GAP-451 (d17 round 3, demo d5): the person's own sent chat messages, kept by the console for this browser tab.
// The factory records only the agent's replies to a console turn (`GET /api/v1/agents/:id/replies`) and keeps a turn's
// id, agent and sender, never its text, so the console keeps the person's side of the chat on screen itself. This is
// display, not the agent's memory: what the agent remembers stays in its own notebook (the Donna Test).
import { associateRepliesWithTurns } from './chat-model.js';
import type { ConversationEntry, LocalConversationEntry, ServerConversationEntry } from './unread-dm-model.js';

const KEY_PREFIX = 'factory.chat.ownTurns.v1';
/** The most sent messages kept per person and agent; older ones fall off first. */
export const OWN_TURNS_KEPT = 200;

export type OwnTurn = Pick<LocalConversationEntry, 'id' | 'text' | 'at' | 'orderSeq' | 'turnId'>;

function storage(): Storage | undefined {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : undefined;
  } catch {
    return undefined;
  }
}

/** One key per signed-in person and agent, so one person never sees another's messages in a shared tab. */
export function ownTurnsKey(actor: string, agentId: string): string {
  return `${KEY_PREFIX}:${actor}:${agentId}`;
}

function valid(t: unknown): t is OwnTurn {
  if (!t || typeof t !== 'object') return false;
  const o = t as Record<string, unknown>;
  return typeof o.id === 'string' && typeof o.text === 'string' && typeof o.at === 'string';
}

/** The person's sent messages to this agent, oldest first, as chat bubbles. Nothing when no one is signed in. */
export function loadOwnTurns(actor: string | undefined, agentId: string): LocalConversationEntry[] {
  const store = storage();
  if (!actor || !store) return [];
  try {
    const raw = JSON.parse(store.getItem(ownTurnsKey(actor, agentId)) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter(valid).map((t) => ({
      id: t.id,
      kind: 'operator' as const,
      text: t.text,
      at: t.at,
      ...(typeof t.orderSeq === 'number' ? { orderSeq: t.orderSeq } : {}),
      ...(typeof t.turnId === 'string' && t.turnId ? { turnId: t.turnId } : {}),
    }));
  } catch {
    return [];
  }
}

/** Keep (or update, by id) one sent message. A full or blocked store only means the message is not kept. */
export function rememberOwnTurn(actor: string | undefined, agentId: string, turn: OwnTurn): void {
  const store = storage();
  if (!actor || !store) return;
  const kept: OwnTurn[] = loadOwnTurns(actor, agentId).map(({ id, text, at, orderSeq, turnId }) => ({ id, text, at, orderSeq, turnId }));
  const index = kept.findIndex((t) => t.id === turn.id);
  if (index >= 0) kept[index] = { ...kept[index], ...turn };
  else kept.push(turn);
  try {
    store.setItem(ownTurnsKey(actor, agentId), JSON.stringify(kept.slice(-OWN_TURNS_KEPT)));
  } catch {
    // storage full or turned off: the message still shows until the page is left
  }
}

/** Forget one sent message, for a send the factory refused, so it does not come back without its error. */
export function forgetOwnTurn(actor: string | undefined, agentId: string, id: string): void {
  const store = storage();
  if (!actor || !store) return;
  const kept = loadOwnTurns(actor, agentId).filter((t) => t.id !== id);
  try {
    store.setItem(ownTurnsKey(actor, agentId), JSON.stringify(kept.map(({ id: i, text, at, orderSeq, turnId }) => ({ id: i, text, at, orderSeq, turnId }))));
  } catch {
    // nothing to do
  }
}

/**
 * Add kept sent messages that are not on screen yet, in the order they were sent among the agent's replies: each one
 * goes after the replies the console had seen when it was sent, and a reply to it goes right after it.
 */
export function withOwnTurns(entries: ReadonlyArray<ConversationEntry>, kept: ReadonlyArray<LocalConversationEntry>): ConversationEntry[] {
  const have = new Set(entries.map((e) => e.id));
  const missing = kept.filter((t) => !have.has(t.id));
  if (missing.length === 0) return [...entries];
  const isServer = (e: ConversationEntry): e is ServerConversationEntry => e.kind === 'reply' || e.kind === 'dm';
  const server = entries.filter(isServer).sort((a, b) => a.seq - b.seq);
  const local = [...entries.filter((e) => !isServer(e)), ...missing] as LocalConversationEntry[];
  const info = local.filter((e) => e.kind === 'info');
  const rest = local.filter((e) => e.kind !== 'info').sort((a, b) => (a.orderSeq ?? Infinity) - (b.orderSeq ?? Infinity) || a.at.localeCompare(b.at));
  const out: ConversationEntry[] = [...info];
  let i = 0;
  for (const entry of rest) {
    const upTo = entry.orderSeq ?? Infinity;
    while (i < server.length && server[i].seq <= upTo) out.push(server[i++]);
    out.push(entry);
  }
  while (i < server.length) out.push(server[i++]);
  return associateRepliesWithTurns(out);
}

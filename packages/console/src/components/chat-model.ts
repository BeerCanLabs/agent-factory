import type { AgentRecord, ConsoleHandoff, ConsoleReplyItem } from '../api/types.js';
import type { ConversationEntry, LocalConversationEntry, ServerConversationEntry } from './unread-dm-model.js';

const ISO_PREFIX = /^\[\d{4}-\d{2}-\d{2}T[^\]]+\]\s*/;
const HANDOFF_STATUS = /Turn handed to .+ live run\.?$/i;
const NO_TOOLS = /(?:\n|^)\s*(?:-#\s*)?\[no tools called\]\s*$/i;
const FOOTNOTE_LINE = /(?:\n|^)\s*(?:-#\s*)?\[[^\]]*(?:no tools called|model failed over)[^\]]*\]\s*$/i;

/** Human-readable local time for a chat bubble, e.g. `1:25 AM` or `Dec 21, 1:25 AM`. */
export function formatChatTimestamp(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return time;
  const day = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `${day}, ${time}`;
}

/** Drop ISO prefixes, delivery-status lines, and internal footnotes from visible chat text. */
export function displayChatText(raw: string, footnote?: string): string {
  let text = raw.replace(/\r\n/g, '\n').replace(ISO_PREFIX, '');
  text = text.replace(NO_TOOLS, '').replace(FOOTNOTE_LINE, '');
  if (footnote && /no tools called/i.test(footnote)) {
    text = text.replace(NO_TOOLS, '');
  }
  return text.replace(/[ \t]+\n/g, '\n').trimEnd();
}

export function isHiddenChatStatus(text: string): boolean {
  return HANDOFF_STATUS.test(text.replace(ISO_PREFIX, '').trim());
}

export function resolveAgentName(
  agentId: string | undefined,
  fleet: ReadonlyArray<Pick<AgentRecord, 'id' | 'name'>>,
  fallback: string,
): string {
  if (!agentId) return fallback;
  return fleet.find((a) => a.id === agentId)?.name ?? agentId;
}

/** Label a reply bubble. A holder answering on another agent's page is named as speaking for the open agent. */
export function speakerLabel(opts: {
  replyAgentId?: string;
  openAgentId: string;
  openAgentName: string;
  fleet: ReadonlyArray<Pick<AgentRecord, 'id' | 'name'>>;
  fallbackName: string;
}): string {
  const { replyAgentId, openAgentId, openAgentName, fleet, fallbackName } = opts;
  if (!replyAgentId || replyAgentId === openAgentId) return fallbackName || openAgentName;
  const speaker = resolveAgentName(replyAgentId, fleet, replyAgentId);
  return `${speaker} (for ${openAgentName})`;
}

export function activeHandoff(
  handoff: ConsoleHandoff | null | undefined,
  openAgentId: string,
): ConsoleHandoff | null {
  if (!handoff || typeof handoff.holder !== 'string' || !handoff.holder) return null;
  if (handoff.holder === openAgentId) return null;
  return handoff;
}

/**
 * Stamp the operator bubble `entryId` (captured when that message was sent) with the turn id the send returned. Two
 * overlapping sends can resolve in either order, so the bubble is found by id, never by position.
 */
export function stampOperatorTurnId(
  entries: ReadonlyArray<ConversationEntry>,
  turnId: string,
  entryId: string,
): ConversationEntry[] {
  const index = entries.findIndex((entry) => entry.kind === 'operator' && entry.id === entryId);
  if (index === -1) return [...entries];
  const next = [...entries];
  next[index] = { ...(next[index] as LocalConversationEntry), turnId };
  return associateRepliesWithTurns(next);
}

/**
 * Place each reply immediately after the operator turn it answers when both carry the same `turnId`.
 * Replies whose turn is not in this session keep their existing order.
 */
export function associateRepliesWithTurns(entries: ReadonlyArray<ConversationEntry>): ConversationEntry[] {
  const operatorTurns = new Set(
    entries.filter((e): e is LocalConversationEntry => e.kind === 'operator' && Boolean(e.turnId)).map((e) => e.turnId!),
  );
  if (operatorTurns.size === 0) return [...entries];

  const repliesByTurn = new Map<string, ServerConversationEntry[]>();
  for (const entry of entries) {
    if ((entry.kind === 'reply' || entry.kind === 'dm') && entry.turnId && operatorTurns.has(entry.turnId)) {
      const list = repliesByTurn.get(entry.turnId) ?? [];
      list.push(entry);
      repliesByTurn.set(entry.turnId, list);
    }
  }
  for (const list of repliesByTurn.values()) list.sort((a, b) => a.seq - b.seq);

  const placed = new Set<string>();
  const out: ConversationEntry[] = [];
  for (const entry of entries) {
    if ((entry.kind === 'reply' || entry.kind === 'dm') && entry.turnId && operatorTurns.has(entry.turnId)) {
      continue;
    }
    out.push(entry);
    if (entry.kind === 'operator' && entry.turnId) {
      for (const reply of repliesByTurn.get(entry.turnId) ?? []) {
        if (placed.has(reply.id)) continue;
        placed.add(reply.id);
        out.push(reply);
      }
    }
  }
  return out;
}

export function visibleChatEntries(entries: ReadonlyArray<ConversationEntry>): ConversationEntry[] {
  return entries.filter((entry) => !(entry.kind === 'system' && isHiddenChatStatus(entry.text)));
}

export function replyItemAgentId(item: Pick<ConsoleReplyItem, 'agentId'>): string | undefined {
  return typeof item.agentId === 'string' && item.agentId ? item.agentId : undefined;
}

/** GAP-439: how long the chat waits for a reply before it stops waiting and says why. */
export const NO_REPLY_AFTER_MS = 60_000;

/** GAP-439: reply polling. Fast while a reply is awaited, slower when idle, and never more often than every second. */
export const POLL_MIN_MS = 1_000;
export const POLL_AWAITING_MAX_MS = 8_000;
export const POLL_IDLE_MAX_MS = 30_000;

/**
 * The wait before the next replies poll: back to the minimum when something arrived, otherwise doubled up to a cap that
 * is short while a reply is awaited and long when the chat is idle.
 */
export function nextPollDelay(previousMs: number, opts: { gotNew: boolean; awaiting: boolean }): number {
  if (opts.gotNew) return POLL_MIN_MS;
  const cap = opts.awaiting ? POLL_AWAITING_MAX_MS : POLL_IDLE_MAX_MS;
  return Math.min(cap, Math.max(POLL_MIN_MS, previousMs * 2));
}

const MODEL_TROUBLE = /model|provider|egress|route|upstream|ECONNREFUSED|ENOTFOUND|timed? ?out|\b50[234]\b|unreachable|connect/i;

/**
 * GAP-439: the plain sentence when no reply came within a minute. A run the factory reports as failed with a model or
 * connection error says the AI model could not be reached; a run that finished without a reply says so; with nothing
 * known it says no reply came and the likely reason.
 */
export function noReplyReason(name: string, run?: { state?: string; error?: string } | null): string {
  const state = run?.state ?? '';
  const error = run?.error ?? '';
  if (/FAILED|TIMED_OUT|CANCELLED|PRE_FLIGHT_MISSING_SECRET/.test(state) || error) {
    if (!error || MODEL_TROUBLE.test(error)) return `${name} could not answer: its AI model could not be reached. Open Status to check it, then send again.`;
    return `${name} could not answer: its work stopped with an error. Open Status to check it, then send again.`;
  }
  if (state === 'DONE') return `${name} finished without replying here. It may have answered on another channel.`;
  return `No reply from ${name} after a minute. It may not be able to reach its AI model. Open Status to check it, then send again.`;
}

/** GAP-451 (d5): one of the person's conversations with an agent, as the agent listed it (AM5). */
export type ConversationListItem = { id: string; name: string; is_active?: boolean; turn_count?: number };

/** GAP-451 (d5): where "My conversations" stands: asked, a list, an empty list, or no usable answer. */
export type ConversationsAnswer =
  | { status: 'asking' }
  | { status: 'listed'; items: ConversationListItem[] }
  | { status: 'none' }
  | { status: 'unanswered' };

/** Read the agent's answer to a list request. A list with nothing usable in it is an empty list. */
export function conversationsAnswerFrom(answer: unknown): ConversationsAnswer {
  const list = answer && typeof answer === 'object' ? (answer as { conversations?: unknown }).conversations : undefined;
  if (!Array.isArray(list)) return { status: 'unanswered' };
  const items = list.filter(
    (c): c is ConversationListItem => Boolean(c) && typeof c === 'object' && typeof (c as ConversationListItem).id === 'string' && typeof (c as ConversationListItem).name === 'string',
  );
  return items.length ? { status: 'listed', items } : { status: 'none' };
}

/** The plain sentence beside My conversations; empty when the list itself is shown. */
export function conversationsLine(name: string, answer: ConversationsAnswer): string {
  switch (answer.status) {
    case 'asking':
      return `Asking ${name} for your conversations…`;
    case 'none':
      return `${name} has no past conversations with you to list.`;
    case 'unanswered':
      return `${name} did not send a list of your conversations, so there are none to show here.`;
    default:
      return '';
  }
}

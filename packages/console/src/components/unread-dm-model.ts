import type { AgentRecord, ConsoleReplyItem, UnreadDmsSummary } from '../api/types.js';
import { associateRepliesWithTurns, displayChatText } from './chat-model.js';
import { agentState, plainState } from '../copy/plain-state.js';

export interface UnreadAgentEntry {
  agentId: string;
  agentName: string;
  count: number;
}

export type LocalConversationEntry = {
  id: string;
  kind: 'system' | 'error' | 'operator' | 'info';
  text: string;
  at: string;
  orderSeq?: number;
  turnId?: string;
};

export type ServerConversationEntry = {
  id: string;
  kind: 'reply' | 'dm';
  agentName: string;
  text: string;
  footnote?: string;
  at: string;
  seq: number;
  turnId?: string;
  agentId?: string;
};

export type ConversationEntry = LocalConversationEntry | ServerConversationEntry;

/** Accessible count text required by #782 AC 5 (e.g. "2 unread messages from your agents"). */
export function unreadDmAriaLabel(count: number, agentName?: string): string {
  const unit = count === 1 ? 'unread message' : 'unread messages';
  return agentName ? `${count} ${unit} from ${agentName}` : `${count} ${unit} from your agents`;
}

export function normalizeUnreadCount(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/** Sort positive per-agent unread counts with human-friendly agent names for the sidebar. */
export function buildUnreadAgentEntries(
  agents: ReadonlyArray<Pick<AgentRecord, 'id' | 'name'>>,
  byAgent: Readonly<Record<string, number>> = {},
): UnreadAgentEntry[] {
  const names = new Map(agents.map((a) => [a.id, a.name]));
  const out: UnreadAgentEntry[] = [];
  for (const [agentId, raw] of Object.entries(byAgent)) {
    const count = normalizeUnreadCount(raw);
    if (count === 0) continue;
    out.push({ agentId, agentName: names.get(agentId) ?? agentId, count });
  }
  out.sort((a, b) => b.count - a.count || a.agentName.localeCompare(b.agentName));
  return out;
}

/** Resolve overall unread badge count, preferring the server total or summing positive per-agent counts. */
export function resolveUnreadTotal(
  total: number | undefined,
  byAgent: Readonly<Record<string, number>> = {},
): number {
  if (typeof total === 'number' && Number.isFinite(total)) return normalizeUnreadCount(total);
  let sum = 0;
  for (const raw of Object.values(byAgent)) sum += normalizeUnreadCount(raw);
  return sum;
}

const CHAT_HEADER_TAIL = 'Messages you send here go to the agent; its replies and private messages appear below.';

export function initialInfoEntry(agentId: string, agentName: string, state: string): ConversationEntry {
  return {
    id: `info-${agentId}`,
    kind: 'info',
    at: new Date().toISOString(),
    text: `${agentName}: ${plainState(state)}. ${CHAT_HEADER_TAIL}`,
  };
}

/** GAP-439: the chat header, from the live agent record (agentState), so it moves with Agents and the agent page. */
export function chatHeaderLine(agent: Pick<AgentRecord, 'name' | 'state' | 'placement' | 'budget'>): string {
  return `${agent.name}: ${agentState(agent)}. ${CHAT_HEADER_TAIL}`;
}

export function isDmReplyItem(item: Pick<ConsoleReplyItem, 'kind' | 'unprompted'>): boolean {
  return item.kind === 'dm' || item.unprompted === true;
}

/**
 * Merge server replies and unprompted DMs into the conversation stream without duplicating
 * existing sequence numbers, keeping all server-sequenced entries ordered ascending by `seq`.
 */
export function mergeConversationReplies(
  existing: ReadonlyArray<ConversationEntry>,
  incoming: ReadonlyArray<ConsoleReplyItem>,
  agentName: string,
): ConversationEntry[] {
  if (incoming.length === 0) return [...existing];

  const seenSeq = new Set<number>();
  for (const entry of existing) {
    if (entry.kind === 'reply' || entry.kind === 'dm') seenSeq.add(entry.seq);
  }

  const additions: ServerConversationEntry[] = [];
  for (const item of [...incoming].sort((a, b) => a.seq - b.seq)) {
    if (seenSeq.has(item.seq)) continue;
    seenSeq.add(item.seq);
    additions.push({
      id: `${isDmReplyItem(item) ? 'dm' : 'reply'}-${item.seq}`,
      kind: isDmReplyItem(item) ? 'dm' : 'reply',
      agentName,
      text: displayChatText(item.content, item.footnote),
      at: item.at,
      seq: item.seq,
      ...(item.turnId ? { turnId: item.turnId } : {}),
      ...(item.agentId ? { agentId: item.agentId } : {}),
    });
  }

  if (additions.length === 0) return [...existing];

  const headerAndLocal: LocalConversationEntry[] = [];
  const serverEntries: ServerConversationEntry[] = [];
  for (const entry of existing) {
    if (entry.kind === 'reply' || entry.kind === 'dm') {
      serverEntries.push(entry);
    } else {
      headerAndLocal.push(entry as LocalConversationEntry);
    }
  }
  const sortedServer = [...serverEntries, ...additions].sort((a, b) => a.seq - b.seq);

  // Interleave local prompts relative to their recorded baseline sequence so pre-existing DMs stay above later prompts.
  const result: ConversationEntry[] = [];
  let sIdx = 0;
  for (const entry of headerAndLocal) {
    if (entry.orderSeq !== undefined) {
      while (sIdx < sortedServer.length && sortedServer[sIdx].seq <= entry.orderSeq) {
        result.push(sortedServer[sIdx++]);
      }
    } else if (entry.kind === 'info') {
      result.push(entry);
      continue;
    } else {
      while (sIdx < sortedServer.length) result.push(sortedServer[sIdx++]);
    }
    result.push(entry);
  }
  while (sIdx < sortedServer.length) result.push(sortedServer[sIdx++]);
  return associateRepliesWithTurns(result);
}

/** Fetch unread summary for the console poller without failing the surrounding refresh on transient errors. */
export async function refreshUnreadSummary(
  fetchUnread: () => Promise<UnreadDmsSummary>,
  apply: (summary: UnreadDmsSummary) => void,
): Promise<void> {
  try {
    const res = await fetchUnread();
    apply({
      total: normalizeUnreadCount(res?.total),
      byAgent: res?.byAgent && typeof res.byAgent === 'object' ? { ...res.byAgent } : {},
    });
  } catch {
    // Keep existing badge count on transient errors.
  }
}

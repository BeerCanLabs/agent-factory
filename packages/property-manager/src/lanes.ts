/**
 * Which of an agent's runs wait for each other (DESIGN_AUTHORITY.md §6.18 RT9).
 *
 * An agent that serves no team runs one job at a time. An agent that serves teams runs its jobs side by side, with no
 * limit per team; only the messages of one conversation keep their order. A conversation is a lane: it has at most one
 * live run, and what comes later goes to that run or waits behind it. Every other job is alone in its lane.
 *
 * A lane is one team's: the same person or channel talking for two teams is two conversations.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Run } from './runs.js';

export type LanePolicies = { has(agentId: string): boolean; get(agentId: string): { teams?: string[] } };

/** True when this agent's jobs may run at the same time. */
export function runsSideBySide(policies: LanePolicies, agentId: string): boolean {
  return policies.has(agentId) && (policies.get(agentId).teams?.length ?? 0) > 0;
}

/** The lane of a conversation, or a lane of its own for any other job. */
export function laneOf(teamId: string | undefined, conversation?: string): string {
  if (!conversation) return `j-${randomUUID()}`;
  return `c-${createHash('sha256').update(JSON.stringify([teamId ?? null, conversation])).digest('hex').slice(0, 32)}`;
}

/**
 * The conversation a turn belongs to, from the reply address the factory set on it: a chat channel or thread, or one
 * person's conversation in the console. Undefined for input that is not a turn.
 */
export function conversationOf(input: unknown, actor?: string): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const { replyTo, conversationId } = input as { replyTo?: { channel?: unknown; channelId?: unknown; threadId?: unknown }; conversationId?: unknown };
  if (!replyTo || typeof replyTo.channel !== 'string') return undefined;
  if (typeof replyTo.channelId === 'string') return JSON.stringify([replyTo.channel, replyTo.channelId, typeof replyTo.threadId === 'string' ? replyTo.threadId : null]);
  return JSON.stringify([replyTo.channel, actor?.toLowerCase() ?? null, typeof conversationId === 'string' ? conversationId : null]);
}

/** The key of what a lane keeps apart: its mailbox, its idle timer. The agent's own id when it has no lanes. */
export const boxKey = (run: Pick<Run, 'agentId' | 'lane'>): string => (run.lane ? `${run.agentId}\n${run.lane}` : run.agentId);

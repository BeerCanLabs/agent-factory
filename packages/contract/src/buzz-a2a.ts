/**
 * Buzz (NIP-29) Agent-to-Agent (A2A) envelope helpers (GAP-304 / TSK-388).
 *
 * Pure tag parsing/building, NIP-10 thread root extraction, `@handle` mention extraction,
 * and human stop-command detection shared by Gatekeeper ingress and egress.
 */

export const DEFAULT_MAX_A2A_HOPS = 6;
export const A2A_TAG = 'a2a';
export const A2A_VERSION = 'v1';

export type A2ASenderKind = 'human' | 'agent' | 'system-notice';

export type A2AMetadata = {
  version: 'v1';
  senderKind: A2ASenderKind;
  hop: number;
  taskRef?: string;
};

const VALID_SENDER_KINDS = new Set<A2ASenderKind>(['human', 'agent', 'system-notice']);
const NON_NEG_INT = /^(?:0|[1-9]\d*)$/;

/**
 * Parses an A2A tag `['a2a', 'v1', senderKind, hopStr, taskRef?]` from a Nostr event's tag list.
 * Returns `undefined` if absent or malformed.
 */
export function parseA2ATag(tags: string[][]): A2AMetadata | undefined {
  if (!Array.isArray(tags)) return undefined;
  for (const tag of tags) {
    if (!Array.isArray(tag) || tag[0] !== A2A_TAG) continue;
    if (tag[1] !== A2A_VERSION) continue;
    const senderKind = tag[2] as A2ASenderKind;
    if (!VALID_SENDER_KINDS.has(senderKind)) continue;
    const hopStr = tag[3];
    if (typeof hopStr !== 'string') continue;

    let hop: number;
    if (senderKind === 'system-notice' && hopStr === 'cap') {
      hop = 0;
    } else if (NON_NEG_INT.test(hopStr)) {
      const parsed = Number(hopStr);
      if (!Number.isSafeInteger(parsed)) continue;
      hop = parsed;
    } else {
      continue;
    }

    const taskRef = typeof tag[4] === 'string' && tag[4].length > 0 ? tag[4] : undefined;
    return {
      version: A2A_VERSION,
      senderKind,
      hop,
      ...(taskRef !== undefined ? { taskRef } : {}),
    };
  }
  return undefined;
}

/**
 * Builds a canonical `['a2a', 'v1', senderKind, hopStr, taskRef?]` tag.
 */
export function buildA2ATag(meta: A2AMetadata): string[] {
  if (meta.version !== A2A_VERSION) {
    throw new RangeError(`unsupported A2A version: ${String(meta.version)}`);
  }
  if (!VALID_SENDER_KINDS.has(meta.senderKind)) {
    throw new RangeError(`invalid A2A senderKind: ${String(meta.senderKind)}`);
  }
  let hopStr: string;
  if (meta.senderKind === 'system-notice' && meta.hop === 0) {
    hopStr = 'cap';
  } else {
    if (!Number.isSafeInteger(meta.hop) || meta.hop < 0) {
      throw new RangeError(`invalid A2A hop: ${String(meta.hop)}`);
    }
    hopStr = String(meta.hop);
  }
  const tag = [A2A_TAG, A2A_VERSION, meta.senderKind, hopStr];
  if (typeof meta.taskRef === 'string' && meta.taskRef.length > 0) {
    tag.push(meta.taskRef);
  }
  return tag;
}

/**
 * Extracts the NIP-10 thread root event ID from `['e', id, _, 'root' | 'reply']`:
 * prefers `'root'`, then `'reply'`, then the first `['e', id]` tag, falling back to `event.id`.
 */
export function extractThreadRoot(event: { id: string; tags: string[][] }): string {
  const tags = Array.isArray(event.tags) ? event.tags : [];
  let firstReply: string | undefined;
  let firstE: string | undefined;
  for (const tag of tags) {
    if (!Array.isArray(tag) || tag[0] !== 'e' || typeof tag[1] !== 'string' || tag[1].length === 0) continue;
    if (tag[3] === 'root') return tag[1];
    if (tag[3] === 'reply' && firstReply === undefined) firstReply = tag[1];
    if (firstE === undefined) firstE = tag[1];
  }
  return firstReply ?? firstE ?? event.id;
}

/**
 * Extracts lowercase unique `@<slug>` handle mentions from message content.
 * Ignores email addresses or hyphen-prefixed tokens such as `user@example.com` or `foo-@bar`.
 */
export function extractHandleMentions(content: string): string[] {
  if (typeof content !== 'string' || content.length === 0) return [];
  const out = new Set<string>();
  const re = /(?:^|[^\w-])@([a-z0-9][a-z0-9_-]{0,63})\b/gi;
  for (const m of content.matchAll(re)) {
    if (m[1]) out.add(m[1].toLowerCase());
  }
  return [...out];
}

/**
 * Returns true if the message content starts with a human stop/pause command (`!stop`, `!pause`, `/stop`).
 */
export function isHumanStopCommand(content: string): boolean {
  return typeof content === 'string' && /^\s*(?:!stop|!pause|\/stop)\b/i.test(content);
}

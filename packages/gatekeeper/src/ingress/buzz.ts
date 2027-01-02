// GAP-304 / TSK-387 (#708, epic #690), §6.3 P1/E1-E12/S1, §6.12 A2: the Buzz engagement head. Buzz is a Nostr group chat
// (NIP-29) behind a NIP-42 authenticated relay. This head holds one WebSocket to the relay, listens to the allowlisted
// groups, and turns an *addressed, signature-verified, identity-linked* message into a wake on the shared wake path
// (`wake.ts`), exactly as Discord and Slack do. It is perimeter only (Donna Test): who may wake whom, never what an agent says.
//
// Closed by default:
//   - no `BUZZ_RELAY_URL` (or no groups): the head is `sleeping` on /healthz and nothing connects; boot never fails.
//   - every inbound event's id hash and BIP-340 signature are verified BEFORE anything else looks at it.
//   - a sender whose pubkey is not identity-linked (provider `buzz`, canonical 64-hex) is dropped and logged; it never wakes.
//   - S1: this process never holds an nsec. NIP-42 AUTH is signed, and an agent's pubkey is looked up, through the
//     control plane's gatekeeper exchange (`buzz-exchange.ts`); the wake carries only the verified requester.
// Hosted (the factory holds the key) and self-held (AGY, Grok, Claude, ...) senders are the same here: a pubkey.
// Presence (GAP-057/TSK-050 mirrored on Buzz): for HOSTED agents only, the head publishes kind 20001 (content `online` |
// `away` | `offline`) signed through the same exchange: starting -> away, available -> online (never before the run is
// ready), asleep -> offline; refreshed about every 60 s (the relay's TTL is 180 s); republished on (re)connect from the
// agent list; `offline` on stop. Self-held agents publish their own presence; the factory never does for them.
// Logs carry reasons and short pubkey/event-id prefixes only, never message content (no prompt bodies).
import { WebSocket } from 'ws';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import type { AgentActivity, Presence } from './index.js';
import type { WakePath } from './wake.js';
import { UnauthorizedCallerError, WakeRefusedError, unauthorizedCallerText, NotStartedError, notStartedText, TeamRefusedError, teamRefusedText, wakeRefusedText, wakeRequester } from './wake.js';
import {
  TYPING_MIN_GAP_MS,
  applyActivityToStats,
  emptyRunStats,
  formatSummary,
  isBackgroundTrigger,
  isInternalActivity,
  isMessagingActivity,
  isModelActivity,
  renderProgressText,
  type ProgressStats,
  type RunStatsCounters,
} from './progress.js';
import type { BuzzExchange, NostrEvent } from '../buzz-exchange.js';
import {
  A2A_TAG,
  A2A_VERSION,
  DEFAULT_MAX_A2A_HOPS,
  extractHandleMentions,
  extractThreadRoot,
  parseA2ATag,
  type A2ASenderKind,
} from '@beercanlabs/factory-contract';
import { createBuzzArbitrator, type BuzzArbitrationDecision } from './arbitration.js';

export type { BuzzArbitrationDecision };

export const BUZZ_PROVIDER = 'buzz';
export const BUZZ_PROFILE_KIND = 0;
export const BUZZ_GROUP_MESSAGE_KIND = 9;
export const BUZZ_GROUP_METADATA_KIND = 39000;
export const BUZZ_GROUP_MEMBERS_KIND = 39002;
export const BUZZ_MEMBER_ADDED_KIND = 44100;
export const BUZZ_MEMBER_REMOVED_KIND = 44101;
const AUTH_KIND = 22242;
export const BUZZ_PRESENCE_KIND = 20001;
export const BUZZ_TYPING_KIND = 20002;
export const BUZZ_MESSAGE_EDIT_KIND = 40003;
export type BuzzPresenceStatus = 'online' | 'away' | 'offline';
/** Discord's three states on Buzz. */
export const buzzPresenceOf = (p: Presence): BuzzPresenceStatus => (p === 'available' ? 'online' : p === 'starting' ? 'away' : 'offline');
const SUB_ID = 'buzz-head';
const GROUP_ROSTER_SUB_ID = 'buzz-group-roster';
const GROUP_NOTIF_SUB_ID = 'buzz-group-notif';
const DM_DISC_SUB_ID = 'buzz-dm-disc';
const DM_NOTIF_SUB_ID = 'buzz-dm-notif';
const DM_MSG_SUB_ID = 'buzz-dm-msgs';
const DM_CHECK_PREFIX = 'buzz-dm-chk:';
const DM_SUB_DEBOUNCE_MS = 20;
const GROUP_ID = /^[\w.'-]{1,128}$/;
const HOSTED_AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const MAX_SEEN = 5000;
const PUBKEY_RECHECK_MS = 5 * 60 * 1000;
const PING_MS = 30_000;
const PRESENCE_REFRESH_MS = 60_000;

export type BuzzConfig = { relayUrl?: string; groups: string[]; inviteCode?: string; maxA2aHops?: number; relayPubkey?: string };

/** `BUZZ_RELAY_URL` (ws/wss), `BUZZ_GROUPS` (comma-separated NIP-29 group ids), optional `BUZZ_INVITE_CODE`, `MAX_A2A_HOPS`, and `BUZZ_RELAY_PUBKEY`. Anything invalid leaves the head sleeping. */
export function buzzConfigFromEnv(env: Record<string, string | undefined> = process.env): BuzzConfig {
  const groups = [...new Set((env.BUZZ_GROUPS ?? '').split(',').map((g) => g.trim()).filter(Boolean))];
  const bad = groups.filter((g) => !GROUP_ID.test(g));
  if (bad.length) console.error(`[gatekeeper-ingress:buzz] ignoring ${bad.length} invalid group id(s) in BUZZ_GROUPS`);
  const raw = env.BUZZ_RELAY_URL?.trim();
  let relayUrl: string | undefined;
  if (raw) {
    try {
      const u = new URL(raw);
      if (u.protocol === 'ws:' || u.protocol === 'wss:') relayUrl = u.toString();
      else console.error('[gatekeeper-ingress:buzz] BUZZ_RELAY_URL must be a ws:// or wss:// URL; head stays sleeping');
    } catch {
      console.error('[gatekeeper-ingress:buzz] BUZZ_RELAY_URL is not a URL; head stays sleeping');
    }
  }
  const inviteCode = env.BUZZ_INVITE_CODE?.trim() || undefined;
  const rawMaxHops = env.MAX_A2A_HOPS?.trim();
  let maxA2aHops: number | undefined;
  if (rawMaxHops) {
    if (/^\d+$/.test(rawMaxHops)) maxA2aHops = Number(rawMaxHops);
    else console.error('[gatekeeper-ingress:buzz] MAX_A2A_HOPS must be a non-negative integer; using default');
  }
  const rawRelayPubkey = env.BUZZ_RELAY_PUBKEY?.trim();
  let relayPubkey: string | undefined;
  if (rawRelayPubkey) {
    if (HEX64_ANY.test(rawRelayPubkey)) relayPubkey = rawRelayPubkey.toLowerCase();
    else console.error('[gatekeeper-ingress:buzz] BUZZ_RELAY_PUBKEY must be a 64-char hex pubkey; ignoring');
  }
  return {
    relayUrl,
    groups: groups.filter((g) => GROUP_ID.test(g)),
    ...(inviteCode ? { inviteCode } : {}),
    ...(maxA2aHops !== undefined ? { maxA2aHops } : {}),
    ...(relayPubkey ? { relayPubkey } : {}),
  };
}

/** NIP-01: the event id is the sha256 of the canonical serialization. */
export function nostrEventId(e: Pick<NostrEvent, 'pubkey' | 'created_at' | 'kind' | 'tags' | 'content'>): string {
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]))));
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX64_ANY = /^[0-9a-fA-F]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

/** A well-formed NIP-01 event, narrowed; undefined for anything else. Does not check the hash or signature. */
export function parseNostrEvent(v: unknown): NostrEvent | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const e = v as Record<string, unknown>;
  if (typeof e.id !== 'string' || !HEX64.test(e.id)) return undefined;
  if (typeof e.pubkey !== 'string' || !HEX64.test(e.pubkey)) return undefined;
  if (typeof e.sig !== 'string' || !HEX128.test(e.sig)) return undefined;
  if (!Number.isSafeInteger(e.kind) || !Number.isSafeInteger(e.created_at) || typeof e.content !== 'string') return undefined;
  if (!Array.isArray(e.tags) || !e.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string'))) return undefined;
  return e as unknown as NostrEvent;
}

/** BIP-340: the id must be the hash of the event and the signature must be the author's over that id. Never throws. */
export function verifyNostrEvent(e: NostrEvent): boolean {
  try {
    if (nostrEventId(e) !== e.id) return false;
    return schnorr.verify(hexToBytes(e.sig), hexToBytes(e.id), hexToBytes(e.pubkey));
  } catch {
    return false;
  }
}

/** The group a NIP-29 event belongs to (its first `h` tag). */
export const groupOf = (e: NostrEvent): string | undefined => e.tags.find((t) => t[0] === 'h' && typeof t[1] === 'string')?.[1];

/** A verified, linked, group-allowlisted event addressed (p-tag or @handle) to one hosted agent. */
export type BuzzAddressed = {
  agentId: string;
  agentPubkey: string;
  senderPubkey: string;
  /** The principal actor the sender's pubkey is linked to. */
  senderActor?: string;
  groupId: string;
  event: NostrEvent;
  threadId?: string;
  senderKind?: A2ASenderKind;
  verifiedHop?: number;
  direct?: boolean;
  /** #769: the DM has exactly the agent and one other member (a room or a multi-party DM is a group). */
  oneToOne?: boolean;
  /** #786: pubkeys in this room/DM (excluding the target agent itself) and whether membership is complete. */
  audienceParticipants?: string[];
  audienceComplete?: boolean;
};
/**
 * THE one hook for #709 (mention scoping, hop caps, cooldowns, `!stop`). It runs after verification, the closed link
 * policy and addressing, and before the wake; a `{ allow: false }` drops the event (reason logged, no content).
 */
export type BuzzArbitration = (ctx: BuzzAddressed) => BuzzArbitrationDecision | Promise<BuzzArbitrationDecision>;

/** Default: addressed events only (the head only calls the hook for those), and a hosted agent never answers its own echo. */
export const defaultBuzzArbitration: BuzzArbitration = (ctx) =>
  ctx.senderPubkey === ctx.agentPubkey ? { allow: false, reason: 'self_echo' } : { allow: true };

export type BuzzStatus = { buzz: 'sleeping' | 'awake' };
/** What `http.ts` mounts: health, activity, and the control plane's presence notices (same shape as the Slack/Discord adapters). */
export type BuzzHttpAdapter = {
  status(): BuzzStatus;
  onAgentIdle(agentId: string): Promise<void>;
  onAgentStarting(agentId: string): Promise<void>;
  onAgentWorking(agentId: string): Promise<void>;
  onAgentActivity?(agentId: string, activity: AgentActivity): Promise<void>;
};

export type BuzzHead = BuzzHttpAdapter & {
  /** The hosted agents the factory knows (call on every factory poll). Connects once at least one has a pubkey. */
  reconcile(agents: Array<{ agentId: string; presence?: Presence; name?: string; about?: string }>): Promise<void>;
  /** Ends the connection and stops reconnecting. */
  stop(): Promise<void>;
};

export type BuzzHeadOptions = BuzzConfig & {
  exchange: BuzzExchange;
  wake: WakePath;
  arbitrate?: BuzzArbitration;
  /** Reconnect backoff: first delay and ceiling (ms). Default 1 s doubling to 60 s, ±20% jitter. */
  backoff?: { initialMs?: number; maxMs?: number };
  /** How often online/away is republished while it holds (the relay forgets after 180 s). Default 60 s. */
  presenceRefreshMs?: number;
  /** How long a turn may go without activity before the ingress goes silent. Default: `GATEKEEPER_INGRESS_TURN_LEASE_MS` or 30 s. */
  turnLeaseMs?: number;
  /** How often typing (kind 20002) is re-sent while working/standing by. Default 7 s. */
  typingIntervalMs?: number;
  /** Cold-wake standby warning edit delay. Default 90 s. */
  standbyWarnMs?: number;
  /** Cold-wake standby failure edit delay. Default 180 s. */
  standbyFailMs?: number;
  /** Whether to post and live-edit status cards (kind 9 + kind 40003). Default: true. */
  progressMessage?: boolean;
  now?: () => number;
  log?: (line: string) => void;
  /** Tests: inject fetch for NIP-98 invite claiming (`POST /api/invites/claim`). */
  fetch?: typeof fetch;
};

type StandbySession = {
  key: string;
  agentId: string;
  groupId: string;
  label: string;
  messageId?: string;
  postingMessage?: Promise<string | undefined>;
  typingInterval: NodeJS.Timeout;
  warnTimer: NodeJS.Timeout;
  failTimer: NodeJS.Timeout;
};

type ActiveTurnSession = {
  key: string;
  agentId: string;
  groupId: string;
  threadTags: string[][];
  progressMessageId?: string;
  postingPromise?: Promise<string | undefined>;
  runId?: string;
  queuedWake?: boolean;
  statsByRunId: Map<string, RunStatsCounters>;
  stats: ProgressStats;
  typingInterval?: NodeJS.Timeout;
  lastActivityAt: number;
  lastTypingAt: number;
  editTimer?: NodeJS.Timeout;
  lastEditAt: number;
  dirty: boolean;
  finalized?: boolean;
  finalizeFailed?: boolean;
  finalText?: string;
};

const MAX_OWN_INDICATORS = 2000;
const turnKey = (agentId: string, groupId: string) => `${agentId}:${groupId}`;

type DmChannelState = { participants: Set<string>; everGroup?: boolean };
type RoomRosterState = {
  members: Set<string>;
  complete: boolean;
  publicOpen?: boolean;
  createdAt: number;
  eventId: string;
  issuerPubkey?: string;
};
type DmMetaRecord = {
  createdAt: number;
  eventId: string;
  issuerPubkey: string;
  inactive: boolean;
  participants: Set<string>;
  everGroup?: boolean;
};
type AgentState = { pubkey?: string; checkedAt: number; presence: Presence; name?: string; about?: string };
type AgentConn = {
  agentId: string;
  ws?: WebSocket;
  open: boolean;
  authOk: boolean;
  eose: boolean;
  subscribed: boolean;
  subRejected: boolean;
  challenge?: string;
  authedInflight: boolean;
  pendingAuthId?: string;
  joinedGroups: boolean;
  dmChannels: Map<string, DmChannelState>;
  dmMetaRecords: Map<string, DmMetaRecord>;
  dmDiscEose: boolean;
  dmSubscribed: boolean;
  pendingDmReplaySince?: number;
  dmSubTimer?: NodeJS.Timeout;
  attempts: number;
  timer?: NodeJS.Timeout;
  pinger?: NodeJS.Timeout;
  refresher?: NodeJS.Timeout;
};

export function createBuzzHead(opts: BuzzHeadOptions): BuzzHead {
  const log = opts.log ?? ((l: string) => console.log(`[gatekeeper-ingress:buzz] ${l}`));
  const now = opts.now ?? (() => Date.now());
  const maxHops = opts.maxA2aHops ?? DEFAULT_MAX_A2A_HOPS;
  const arbitrator = createBuzzArbitrator({ maxHops, now });
  const arbitrate = opts.arbitrate ?? arbitrator.arbitrate;
  const doFetch = opts.fetch ?? fetch;
  const initialMs = opts.backoff?.initialMs ?? 1000;
  const maxMs = opts.backoff?.maxMs ?? 60_000;
  const enabled = !!opts.relayUrl && opts.groups.length > 0;
  const groups = new Set(opts.groups);
  const configuredRelayPubkey = opts.relayPubkey && HEX64_ANY.test(opts.relayPubkey) ? opts.relayPubkey.toLowerCase() : undefined;
  const turnLeaseMs = opts.turnLeaseMs ?? (Number(process.env.GATEKEEPER_INGRESS_TURN_LEASE_MS) || 30_000);
  const typingIntervalMs = opts.typingIntervalMs ?? 7000;
  const standbyWarnMs = opts.standbyWarnMs ?? 90_000;
  const standbyFailMs = opts.standbyFailMs ?? 180_000;
  const progressEnabled = opts.progressMessage !== false;
  const agents = new Map<string, AgentState>();
  const conns = new Map<string, AgentConn>();
  const seen = new Set<string>();
  const inflightEvents = new Set<string>();
  const dmSeen = new Set<string>();
  const dmInflight = new Set<string>();
  const dmCursors = new Map<string, number>();
  const standbySessions = new Map<string, StandbySession>();
  const activeTurns = new Map<string, ActiveTurnSession>();
  const ownIndicatorIds = new Set<string>();
  const recentUnauthorized = new Map<string, number>();
  const editChains = new Map<string, Promise<void>>();
  const lastEditCreatedAt = new Map<string, number>();
  const replySeqByKey = new Map<string, number>();
  const roomRosters = new Map<string, RoomRosterState>();
  let cursor = Math.floor(now() / 1000);
  const getDmCursor = (agentId: string): number => {
    let cur = dmCursors.get(agentId);
    if (cur === undefined) {
      cur = Math.floor(now() / 1000);
      dmCursors.set(agentId, cur);
    }
    return cur;
  };
  let subscriberAgentId: string | undefined;
  const lastPresence = new Map<string, BuzzPresenceStatus>();
  const presenceQueue = new Map<string, Promise<void>>();
  const lastProfile = new Map<string, string>();
  const profileQueue = new Map<string, Promise<void>>();
  const inviteClaimed = new Set<string>();
  const inviteInflight = new Map<string, Promise<boolean>>();
  let stopped = false;

  const hosted = () => [...agents].filter(([, a]) => a.pubkey).map(([agentId, a]) => ({ agentId, pubkey: a.pubkey as string }));
  const short = (s: string) => s.slice(0, 8);
  const agentLabel = (agentId: string) => agents.get(agentId)?.name?.trim() || agentId;

  function markOwnIndicator(eventId: string) {
    ownIndicatorIds.add(eventId);
    if (ownIndicatorIds.size > MAX_OWN_INDICATORS) {
      ownIndicatorIds.delete(ownIndicatorIds.values().next().value as string);
    }
  }

  function statusThreadTags(ev: NostrEvent, isDirect: boolean, hasExplicitThread: boolean): string[][] {
    if (isDirect && !hasExplicitThread) return [];
    const rawRoot = extractThreadRoot(ev);
    const evId = ev.id.toLowerCase();
    const root = typeof rawRoot === 'string' && HEX64_ANY.test(rawRoot) ? rawRoot.toLowerCase() : evId;
    return root === evId ? [['e', root, '', 'root']] : [['e', root, '', 'root'], ['e', evId, '', 'reply']];
  }

  async function publishSignedEvent(
    agentId: string,
    template: { kind: number; tags: string[][]; content: string },
    publishOpts?: { trackIndicator?: boolean; createdAt?: number; shouldAbort?: () => boolean },
  ): Promise<string | undefined> {
    if (stopped || publishOpts?.shouldAbort?.()) return undefined;
    const conn = conns.get(agentId);
    const sock = conn?.ws;
    if (!conn || !sock || !conn.open || !conn.authOk) return undefined;
    try {
      const ev = await opts.exchange.sign(agentId, {
        kind: template.kind,
        created_at: publishOpts?.createdAt ?? Math.floor(now() / 1000),
        tags: template.tags,
        content: template.content,
      });
      if (publishOpts?.trackIndicator) markOwnIndicator(ev.id);
      if (stopped || conn.ws !== sock || !conn.open || publishOpts?.shouldAbort?.()) return undefined;
      sock.send(JSON.stringify(['EVENT', ev]));
      return ev.id;
    } catch {
      return undefined;
    }
  }

  function publishTyping(agentId: string, groupId: string, threadTags: string[][]): void {
    void publishSignedEvent(agentId, {
      kind: BUZZ_TYPING_KIND,
      tags: [['h', groupId], ...threadTags],
      content: '',
    });
  }

  async function publishStatusMessage(
    agentId: string,
    groupId: string,
    content: string,
    threadTags: string[][],
    shouldAbort?: () => boolean,
  ): Promise<string | undefined> {
    return publishSignedEvent(
      agentId,
      {
        kind: BUZZ_GROUP_MESSAGE_KIND,
        tags: [['h', groupId], ...threadTags, [A2A_TAG, A2A_VERSION, 'system-notice', '0', 'status']],
        content,
      },
      { trackIndicator: true, shouldAbort },
    );
  }

  async function editStatusMessage(
    agentId: string,
    groupId: string,
    targetId: string,
    content: string,
    shouldAbort?: () => boolean,
  ): Promise<void> {
    const prev = editChains.get(targetId) ?? Promise.resolve();
    const next = prev.then(async () => {
      if (stopped || shouldAbort?.()) return;
      const minSec = (lastEditCreatedAt.get(targetId) ?? 0) + 1;
      const createdAt = Math.max(Math.floor(now() / 1000), minSec);
      const sentId = await publishSignedEvent(
        agentId,
        {
          kind: BUZZ_MESSAGE_EDIT_KIND,
          tags: [['h', groupId], ['e', targetId], [A2A_TAG, A2A_VERSION, 'system-notice', '0', 'status']],
          content,
        },
        { createdAt, shouldAbort },
      );
      if (sentId) {
        lastEditCreatedAt.delete(targetId);
        lastEditCreatedAt.set(targetId, createdAt);
        if (lastEditCreatedAt.size > MAX_OWN_INDICATORS) {
          lastEditCreatedAt.delete(lastEditCreatedAt.keys().next().value as string);
        }
      }
    });
    const tracked = next.finally(() => {
      if (editChains.get(targetId) === tracked) editChains.delete(targetId);
    });
    editChains.set(targetId, tracked);
    await tracked;
  }

  function clearStandbySession(key: string): void {
    const s = standbySessions.get(key);
    if (!s) return;
    clearInterval(s.typingInterval);
    clearTimeout(s.warnTimer);
    clearTimeout(s.failTimer);
    standbySessions.delete(key);
  }

  function clearActiveTurn(key: string): void {
    const t = activeTurns.get(key);
    if (!t) return;
    clearInterval(t.typingInterval);
    clearTimeout(t.editTimer);
    activeTurns.delete(key);
  }

  function clearAgentStatuses(agentId: string): void {
    for (const [k, s] of standbySessions) {
      if (s.agentId === agentId) clearStandbySession(k);
    }
    for (const [k, t] of activeTurns) {
      if (t.agentId === agentId) clearActiveTurn(k);
    }
  }

  async function finalizeTurn(key: string, failed = false): Promise<void> {
    const turn = activeTurns.get(key);
    if (!turn) return;
    if (turn.finalized) {
      clearActiveTurn(key);
      return;
    }
    const summary = formatSummary(turn.stats, failed, now());
    turn.finalized = true;
    turn.finalizeFailed = failed;
    turn.finalText = summary;
    clearInterval(turn.typingInterval);
    clearTimeout(turn.editTimer);
    turn.editTimer = undefined;
    activeTurns.delete(key);
    const pendingPost = turn.postingPromise;
    let msgId = turn.progressMessageId;
    if (!msgId && pendingPost) {
      msgId = await pendingPost.catch(() => undefined);
    }
    if (!msgId) return;
    await editStatusMessage(turn.agentId, turn.groupId, msgId, summary);
  }

  function scheduleEdit(turn: ActiveTurnSession): void {
    if (!turn.progressMessageId && !turn.postingPromise) return;
    turn.dirty = true;
    if (turn.editTimer) return;
    const waitMs = Math.max(0, turn.lastEditAt + 1000 - now());
    turn.editTimer = setTimeout(async () => {
      turn.editTimer = undefined;
      if (turn.finalized || !turn.dirty) return;
      turn.dirty = false;
      turn.lastEditAt = now();
      if (!turn.progressMessageId && turn.postingPromise) {
        turn.progressMessageId = await turn.postingPromise.catch(() => undefined);
      }
      if (turn.finalized || !turn.progressMessageId) return;
      await editStatusMessage(
        turn.agentId,
        turn.groupId,
        turn.progressMessageId,
        renderProgressText(turn.stats.recentLines),
        () => turn.finalized === true,
      );
      // Late edit guard (#676): ensure a finalized turn summary or refusal is never overwritten by an in-flight Working edit.
      if (turn.finalized && turn.progressMessageId) {
        const finalContent = turn.finalText ?? formatSummary(turn.stats, turn.finalizeFailed === true, now());
        await editStatusMessage(turn.agentId, turn.groupId, turn.progressMessageId, finalContent);
      }
    }, waitMs);
    turn.editTimer.unref?.();
  }

  function startStandbySession(agentId: string, groupId: string, threadTags: string[][]): StandbySession {
    const key = turnKey(agentId, groupId);
    const existing = standbySessions.get(key);
    if (existing) return existing;
    const label = agentLabel(agentId);
    publishTyping(agentId, groupId, threadTags);
    const typingInterval = setInterval(() => {
      publishTyping(agentId, groupId, threadTags);
    }, typingIntervalMs);
    typingInterval.unref?.();

    const session: StandbySession = {
      key,
      agentId,
      groupId,
      label,
      typingInterval,
      warnTimer: setTimeout(async () => {
        const cur = standbySessions.get(key);
        if (!cur) return;
        const msgId = cur.messageId ?? (await cur.postingMessage?.catch(() => undefined));
        if (msgId && standbySessions.get(key) === cur) {
          void editStatusMessage(
            agentId,
            groupId,
            msgId,
            `⏳ *This is taking longer than expected. Still waiting on ${label}...*`,
            () => standbySessions.get(key) !== cur,
          );
        }
      }, standbyWarnMs),
      failTimer: setTimeout(async () => {
        const cur = standbySessions.get(key);
        if (!cur) return;
        const failText = `❌ *Failed to wake ${label} within 3 minutes. Please try your message again, or check the Factory Console.*`;
        const turn = activeTurns.get(key);
        if (turn) {
          turn.finalized = true;
          turn.finalizeFailed = true;
          turn.finalText = failText;
        }
        clearStandbySession(key);
        clearActiveTurn(key);
        const msgId = cur.messageId ?? (await cur.postingMessage?.catch(() => undefined));
        if (msgId) {
          void editStatusMessage(agentId, groupId, msgId, failText);
        }
      }, standbyFailMs),
    };
    session.warnTimer.unref?.();
    session.failTimer.unref?.();
    standbySessions.set(key, session);
    if (progressEnabled) {
      session.postingMessage = publishStatusMessage(
        agentId,
        groupId,
        `⏳ *Standby while I get ${label} for you — this can take up to 90 seconds...*`,
        threadTags,
        () => standbySessions.get(key) !== session && !activeTurns.has(key),
      ).then((id) => {
        if (id && standbySessions.get(key) === session) session.messageId = id;
        return id;
      });
    }
    return session;
  }

  function heartbeatTurn(key: string): void {
    const turn = activeTurns.get(key);
    if (!turn || standbySessions.has(key)) return;
    const effectiveLeaseMs = turn.queuedWake ? Math.max(turnLeaseMs, 180_000) : turnLeaseMs;
    if (now() - turn.lastActivityAt > effectiveLeaseMs) {
      void finalizeTurn(key, true);
      return;
    }
    turn.lastTypingAt = now();
    publishTyping(turn.agentId, turn.groupId, turn.threadTags);
  }

  async function startActiveTurn(agentId: string, groupId: string, threadTags: string[][]): Promise<void> {
    const key = turnKey(agentId, groupId);
    const prior = activeTurns.get(key);
    if (prior && !prior.finalized) {
      await finalizeTurn(key, false);
    } else {
      clearActiveTurn(key);
    }
    const ts = now();
    const standby = standbySessions.get(key);
    const turn: ActiveTurnSession = {
      key,
      agentId,
      groupId,
      threadTags,
      statsByRunId: new Map(),
      stats: { startedAt: ts, ...emptyRunStats() },
      lastActivityAt: ts,
      lastTypingAt: ts,
      lastEditAt: 0,
      dirty: false,
    };
    if (!standby) publishTyping(agentId, groupId, threadTags);
    turn.typingInterval = setInterval(() => heartbeatTurn(key), typingIntervalMs);
    turn.typingInterval.unref?.();
    activeTurns.set(key, turn);

    if (standby) {
      turn.progressMessageId = standby.messageId;
      if (!turn.progressMessageId && standby.postingMessage) {
        turn.postingPromise = standby.postingMessage.then((id) => {
          if (id) turn.progressMessageId = id;
          return id;
        });
      }
    } else if (progressEnabled) {
      turn.postingPromise = publishStatusMessage(agentId, groupId, '⏳ Working…', threadTags, () => turn.finalized === true).then((id) => {
        if (id) turn.progressMessageId = id;
        return id;
      });
    }
  }

  function bindTurnRun(agentId: string, groupId: string, runId: string, woke?: boolean): void {
    const turn = activeTurns.get(turnKey(agentId, groupId));
    if (!turn || turn.finalized) return;
    if (woke) {
      turn.queuedWake = true;
    }
    if (turn.runId === runId) return;
    turn.runId = runId;
    if (turn.statsByRunId.size > 0) {
      const priorLines = turn.stats.recentLines.join('\n');
      const mine = turn.statsByRunId.get(runId) ?? emptyRunStats();
      turn.stats = {
        startedAt: turn.stats.startedAt,
        thoughtMs: mine.thoughtMs,
        toolCallsCount: mine.toolCallsCount,
        inputTokens: mine.inputTokens,
        outputTokens: mine.outputTokens,
        recentLines: [...mine.recentLines],
      };
      turn.statsByRunId.clear();
      if (turn.stats.recentLines.join('\n') !== priorLines) {
        scheduleEdit(turn);
      }
    }
  }

  async function onAgentReply(agentId: string, groupId: string): Promise<void> {
    const key = turnKey(agentId, groupId);
    replySeqByKey.delete(key);
    replySeqByKey.set(key, (replySeqByKey.get(key) ?? 0) + 1);
    if (replySeqByKey.size > MAX_OWN_INDICATORS) {
      replySeqByKey.delete(replySeqByKey.keys().next().value as string);
    }
    const hasStandby = standbySessions.has(key);
    if (hasStandby) {
      clearStandbySession(key);
      const a = agents.get(agentId);
      if (a && a.presence === 'starting') {
        a.presence = 'available';
        void syncPresence(agentId);
      }
    }
    if (activeTurns.has(key)) {
      await finalizeTurn(key, false);
    }
  }

  async function refuseBuzzTurn(
    agentId: string,
    groupId: string,
    threadTags: string[][],
    text: string,
  ): Promise<void> {
    const key = turnKey(agentId, groupId);
    const standby = standbySessions.get(key);
    const turn = activeTurns.get(key);
    let indicatorId = turn?.progressMessageId || standby?.messageId;
    const pendingPost = turn?.postingPromise ?? standby?.postingMessage;
    if (turn) {
      turn.finalized = true;
      turn.finalizeFailed = true;
      turn.finalText = text;
      clearInterval(turn.typingInterval);
      clearTimeout(turn.editTimer);
      turn.editTimer = undefined;
    }
    clearStandbySession(key);
    clearActiveTurn(key);
    if (!indicatorId && pendingPost) {
      indicatorId = await pendingPost.catch(() => undefined);
    }
    if (indicatorId) {
      await editStatusMessage(agentId, groupId, indicatorId, text);
    } else if (progressEnabled) {
      await publishStatusMessage(agentId, groupId, text, threadTags);
    }
  }

  async function refuseUnauthorizedBuzzCaller(
    agentId: string,
    groupId: string,
    senderPubkey: string,
    threadTags: string[][],
  ): Promise<void> {
    const rlKey = `${agentId}:${groupId}:${senderPubkey.toLowerCase()}`;
    const ts = now();
    const last = recentUnauthorized.get(rlKey);
    if (last !== undefined && ts - last < 15_000) return;
    recentUnauthorized.delete(rlKey);
    recentUnauthorized.set(rlKey, ts);
    if (recentUnauthorized.size > MAX_OWN_INDICATORS) {
      recentUnauthorized.delete(recentUnauthorized.keys().next().value as string);
    }
    if (progressEnabled) {
      await publishStatusMessage(agentId, groupId, unauthorizedCallerText(agentLabel(agentId)), threadTags);
    }
  }

  function httpOriginFromRelay(relayUrl: string): string | undefined {
    try {
      const u = new URL(relayUrl);
      if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return undefined;
      return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
    } catch {
      return undefined;
    }
  }

  async function claimInvite(agentId: string): Promise<boolean> {
    if (!opts.inviteCode) return true;
    if (!opts.relayUrl) return false;
    if (inviteClaimed.has(agentId)) return true;
    const inflight = inviteInflight.get(agentId);
    if (inflight) return inflight;
    const run = (async (): Promise<boolean> => {
      const origin = httpOriginFromRelay(opts.relayUrl!);
      if (!origin) return false;
      const claimUrl = `${origin}/api/invites/claim`;
      const body = JSON.stringify({ code: opts.inviteCode });
      const payloadSha = bytesToHex(sha256(new TextEncoder().encode(body)));
      try {
        const authEv = await opts.exchange.sign(agentId, {
          kind: 27235,
          created_at: Math.floor(now() / 1000),
          tags: [
            ['u', claimUrl],
            ['method', 'POST'],
            ['payload', payloadSha],
          ],
          content: '',
        });
        const authHeader = `Nostr ${Buffer.from(JSON.stringify(authEv), 'utf8').toString('base64')}`;
        const res = await doFetch(claimUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: authHeader },
          body,
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok || res.status < 500) {
          if (!res.ok) log(`invite claim for ${agentId} returned ${res.status}`);
          inviteClaimed.add(agentId);
          return true;
        }
        log(`invite claim for ${agentId} returned ${res.status}`);
        return false;
      } catch (err) {
        log(`invite claim for ${agentId} failed: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    })().finally(() => {
      inviteInflight.delete(agentId);
    });
    inviteInflight.set(agentId, run);
    return run;
  }

  async function joinGroups(agentId: string): Promise<void> {
    const conn = conns.get(agentId);
    if (!opts.inviteCode || !conn || conn.joinedGroups) return;
    const claimed = await claimInvite(agentId);
    if (!claimed) return;
    const sock = conn.ws;
    if (!sock || !conn.open || stopped || !conn.authOk || conn.joinedGroups) return;
    conn.joinedGroups = true;
    for (const g of groups) {
      try {
        const ev = await opts.exchange.sign(agentId, {
          kind: 9021,
          created_at: Math.floor(now() / 1000),
          tags: [['h', g]],
          content: '',
        });
        if (conn.ws !== sock || !conn.open || stopped) return;
        sock.send(JSON.stringify(['EVENT', ev]));
      } catch (err) {
        log(`group join for ${agentId} (${g}) failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (conn.subRejected && !subscriberAgentId) {
      conn.subRejected = false;
      ensureSubscriber();
    }
  }

  async function publishStopNotice(agentId: string, groupId: string, threadId: string): Promise<void> {
    const preferred = conns.get(agentId);
    const conn =
      preferred?.open && preferred.authOk
        ? preferred
        : [...conns.values()].find((c) => c.open && c.authOk);
    const sock = conn?.ws;
    if (!conn || !sock || !conn.open || stopped) return;
    try {
      const notice = await opts.exchange.sign(conn.agentId, {
        kind: BUZZ_GROUP_MESSAGE_KIND,
        created_at: Math.floor(now() / 1000),
        tags: [
          ['h', groupId],
          ['e', threadId, '', 'reply'],
          [A2A_TAG, A2A_VERSION, 'system-notice', 'cap'],
        ],
        content: `[Factory A2A loop cap (${maxHops} hops) reached. A human message in this thread resets the chain.]`,
      });
      if (conn.ws !== sock || !conn.open || stopped) return;
      sock.send(JSON.stringify(['EVENT', notice]));
    } catch (err) {
      log(`stop notice for ${conn.agentId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function answerChallenge(conn: AgentConn) {
    const sock = conn.ws;
    if (!sock || !conn.challenge || conn.authedInflight || conn.authOk) return;
    conn.authedInflight = true;
    try {
      const ev = await opts.exchange.sign(conn.agentId, {
        kind: AUTH_KIND,
        created_at: Math.floor(now() / 1000),
        tags: [['relay', opts.relayUrl as string], ['challenge', conn.challenge]],
        content: '',
      });
      if (conn.ws !== sock) return;
      conn.pendingAuthId = ev.id;
      sock.send(JSON.stringify(['AUTH', ev]));
    } catch (err) {
      conn.authedInflight = false;
      log(`auth signing for ${conn.agentId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function sendSub(conn: AgentConn) {
    if (!conn.ws || !conn.open || conn.subscribed) return;
    conn.subscribed = true;
    conn.ws.send(
      JSON.stringify([
        'REQ',
        GROUP_ROSTER_SUB_ID,
        { kinds: [BUZZ_GROUP_MEMBERS_KIND, BUZZ_GROUP_METADATA_KIND], '#d': [...groups] },
      ]),
    );
    conn.ws.send(
      JSON.stringify([
        'REQ',
        GROUP_NOTIF_SUB_ID,
        { kinds: [BUZZ_MEMBER_ADDED_KIND, BUZZ_MEMBER_REMOVED_KIND], '#h': [...groups], since: cursor },
      ]),
    );
    conn.ws.send(JSON.stringify(['REQ', SUB_ID, { kinds: [BUZZ_GROUP_MESSAGE_KIND], '#h': [...groups], since: cursor }]));
  }

  function ensureSubscriber() {
    if (stopped || !enabled) return;
    const eligible = (c: AgentConn) => c.open && (c.authOk || c.eose) && !c.subRejected;
    const current = subscriberAgentId ? conns.get(subscriberAgentId) : undefined;
    if (current && eligible(current)) {
      if (!current.subscribed) sendSub(current);
      return;
    }
    const candidate = [...conns.values()].find(eligible);
    if (!candidate) {
      subscriberAgentId = undefined;
      return;
    }
    subscriberAgentId = candidate.agentId;
    sendSub(candidate);
  }

  /** Publishes the agent's presence (kind 20001, content = status only) sequentially per agent when connected. */
  function syncPresence(agentId: string, force = false, status?: BuzzPresenceStatus): Promise<void> {
    const prev = presenceQueue.get(agentId) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        if (stopped && status !== 'offline') return;
        const conn = conns.get(agentId);
        const sock = conn?.ws;
        const a = agents.get(agentId);
        if (!conn || !sock || !conn.open || !a?.pubkey || !conn.authOk) return;
        const next = status ?? buzzPresenceOf(a.presence);
        if (!force && lastPresence.get(agentId) === next) return;
        try {
          const ev = await opts.exchange.sign(agentId, {
            kind: BUZZ_PRESENCE_KIND,
            created_at: Math.floor(now() / 1000),
            tags: [],
            content: next,
          });
          if (conn.ws !== sock || !conn.open || (stopped && status !== 'offline')) return;
          // Skip stale intermediate presence if state changed while signing (the queued update publishes the newer state).
          if (!status && buzzPresenceOf(a.presence) !== next) return;
          await new Promise<void>((resolve) => sock.send(JSON.stringify(['EVENT', ev]), () => resolve()));
          lastPresence.set(agentId, next);
        } catch (err) {
          lastPresence.delete(agentId);
          log(`presence for ${agentId} not published: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
    presenceQueue.set(agentId, run);
    return run;
  }

  /** Publishes NIP-01 kind 0 friendly profile metadata (name, display_name, optional about) when connected and changed. */
  function syncProfile(agentId: string): Promise<void> {
    const prev = profileQueue.get(agentId) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        if (stopped) return;
        const conn = conns.get(agentId);
        const sock = conn?.ws;
        const a = agents.get(agentId);
        if (!conn || !sock || !conn.open || !a?.pubkey || !conn.authOk) return;
        const displayName = (a.name?.trim() || agentId).slice(0, 128);
        const about = a.about?.trim().slice(0, 200);
        const content = JSON.stringify({
          name: agentId,
          display_name: displayName,
          ...(about ? { about } : {}),
        });
        if (lastProfile.get(agentId) === content) return;
        try {
          const ev = await opts.exchange.sign(agentId, {
            kind: BUZZ_PROFILE_KIND,
            created_at: Math.floor(now() / 1000),
            tags: [],
            content,
          });
          if (stopped || conn.ws !== sock || !conn.open) return;
          await new Promise<void>((resolve) => sock.send(JSON.stringify(['EVENT', ev]), () => resolve()));
          lastProfile.set(agentId, content);
        } catch (err) {
          log(`profile for ${agentId} not published: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
    profileQueue.set(agentId, run);
    return run;
  }

  function markSeen(ev: NostrEvent) {
    seen.add(ev.id);
    if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value as string);
    cursor = Math.max(cursor, Math.min(ev.created_at, Math.floor(now() / 1000)));
  }

  function markDmSeen(agentId: string, dedupKey: string, ev: NostrEvent) {
    dmSeen.add(dedupKey);
    if (dmSeen.size > MAX_SEEN) dmSeen.delete(dmSeen.values().next().value as string);
    dmCursors.set(agentId, Math.max(getDmCursor(agentId), Math.min(ev.created_at, Math.floor(now() / 1000))));
  }

  function syncDmSub(conn: AgentConn) {
    clearTimeout(conn.dmSubTimer);
    conn.dmSubTimer = undefined;
    if (stopped || !conn.ws || !conn.open || !conn.authOk) return;
    if (conn.dmChannels.size === 0) {
      if (conn.dmSubscribed) {
        conn.dmSubscribed = false;
        conn.ws.send(JSON.stringify(['CLOSE', DM_MSG_SUB_ID]));
      }
      conn.pendingDmReplaySince = undefined;
      return;
    }
    const cur = getDmCursor(conn.agentId);
    const since = conn.pendingDmReplaySince !== undefined ? Math.min(cur, conn.pendingDmReplaySince) : cur;
    conn.pendingDmReplaySince = undefined;
    conn.dmSubscribed = true;
    conn.ws.send(
      JSON.stringify(['REQ', DM_MSG_SUB_ID, { kinds: [BUZZ_GROUP_MESSAGE_KIND], '#h': [...conn.dmChannels.keys()], since }]),
    );
  }

  function scheduleDmSub(conn: AgentConn) {
    if (stopped || conn.dmSubTimer || !conn.open || !conn.authOk) return;
    conn.dmSubTimer = setTimeout(() => {
      conn.dmSubTimer = undefined;
      syncDmSub(conn);
    }, DM_SUB_DEBOUNCE_MS);
    conn.dmSubTimer.unref?.();
  }

  function isValidMetaIssuer(issuerPk: string): boolean {
    if (configuredRelayPubkey && issuerPk !== configuredRelayPubkey) return false;
    if (hosted().some((h) => h.pubkey.toLowerCase() === issuerPk)) return false;
    return true;
  }

  function onGroupRosterEvent(raw: unknown) {
    const ev = parseNostrEvent(raw);
    if (!ev || !verifyNostrEvent(ev)) return;
    const issuerPk = ev.pubkey.toLowerCase();
    if (!isValidMetaIssuer(issuerPk)) return;

    if (ev.kind === BUZZ_GROUP_MEMBERS_KIND) {
      const g = ev.tags.find((t) => t[0] === 'd' && typeof t[1] === 'string')?.[1];
      if (!g || !groups.has(g)) return;
      const pTags = ev.tags.filter((t) => t[0] === 'p');
      if (pTags.some((t) => typeof t[1] !== 'string' || !HEX64_ANY.test(t[1]))) return;
      const prev = roomRosters.get(g);
      if (prev) {
        if (prev.issuerPubkey && prev.issuerPubkey !== issuerPk) return;
        if (ev.created_at < prev.createdAt) return;
        if (ev.created_at === prev.createdAt && pTags.length <= prev.members.size && ev.id >= prev.eventId) return;
      }
      const members = new Set(pTags.map((t) => t[1]!.toLowerCase()));
      const publicOpen = prev?.publicOpen ?? false;
      roomRosters.set(g, {
        members,
        complete: !publicOpen,
        publicOpen,
        createdAt: ev.created_at,
        eventId: ev.id,
        issuerPubkey: issuerPk,
      });
      return;
    }

    if (ev.kind === BUZZ_GROUP_METADATA_KIND) {
      const g = ev.tags.find((t) => t[0] === 'd' && typeof t[1] === 'string')?.[1];
      if (!g || !groups.has(g)) return;
      const prev = roomRosters.get(g);
      if (prev) {
        if (prev.issuerPubkey && prev.issuerPubkey !== issuerPk) return;
        if (ev.created_at < prev.createdAt) return;
      }
      const publicOpen =
        ev.tags.some((t) => t[0] === 'public' || t[0] === 'open') && !ev.tags.some((t) => t[0] === 'private');
      if (prev) {
        prev.publicOpen = publicOpen;
        if (publicOpen) prev.complete = false;
        prev.createdAt = Math.max(prev.createdAt, ev.created_at);
      } else {
        roomRosters.set(g, {
          members: new Set(),
          complete: false,
          publicOpen,
          createdAt: ev.created_at,
          eventId: ev.id,
          issuerPubkey: issuerPk,
        });
      }
      return;
    }

    if (ev.kind === BUZZ_MEMBER_ADDED_KIND || ev.kind === BUZZ_MEMBER_REMOVED_KIND) {
      const g = groupOf(ev);
      if (!g || !groups.has(g)) return;
      const prev = roomRosters.get(g);
      if (!prev || ev.created_at < prev.createdAt) return;
      if (prev.issuerPubkey && prev.issuerPubkey !== issuerPk) return;
      const pks = ev.tags
        .filter((t) => t[0] === 'p' && typeof t[1] === 'string' && HEX64_ANY.test(t[1]))
        .map((t) => t[1]!.toLowerCase());
      if (pks.length === 0) return;
      for (const pk of pks) {
        if (ev.kind === BUZZ_MEMBER_ADDED_KIND) prev.members.add(pk);
        else prev.members.delete(pk);
      }
      prev.createdAt = ev.created_at;
    }
  }

  function startDmDiscovery(conn: AgentConn) {
    const pk = agents.get(conn.agentId)?.pubkey?.toLowerCase();
    if (!pk || !conn.ws || !conn.open || !conn.authOk) return;
    conn.dmDiscEose = false;
    conn.dmChannels.clear();
    conn.dmMetaRecords.clear();
    const notifSince = Math.max(0, getDmCursor(conn.agentId) - 5);
    conn.ws.send(JSON.stringify(['REQ', DM_DISC_SUB_ID, { kinds: [BUZZ_GROUP_METADATA_KIND], '#t': ['dm'], '#p': [pk] }]));
    conn.ws.send(
      JSON.stringify([
        'REQ',
        DM_NOTIF_SUB_ID,
        { kinds: [BUZZ_MEMBER_ADDED_KIND, BUZZ_MEMBER_REMOVED_KIND], '#p': [pk], since: notifSince },
      ]),
    );
  }

  function onDmMetadata(conn: AgentConn, raw: unknown) {
    const ev = parseNostrEvent(raw);
    if (!ev || !verifyNostrEvent(ev) || ev.kind !== BUZZ_GROUP_METADATA_KIND) return;
    const dmId = ev.tags.find((t) => t[0] === 'd' && typeof t[1] === 'string')?.[1];
    if (!dmId || !GROUP_ID.test(dmId) || groups.has(dmId)) return;
    const agentPk = agents.get(conn.agentId)?.pubkey?.toLowerCase();
    if (!agentPk) return;

    const issuerPk = ev.pubkey.toLowerCase();
    if (!isValidMetaIssuer(issuerPk)) return;

    const prev = conn.dmMetaRecords.get(dmId);
    if (prev && prev.issuerPubkey !== issuerPk) return;
    if (prev && ev.created_at < prev.createdAt) return;
    if (prev && ev.created_at === prev.createdAt && prev.eventId === ev.id) return;

    const pTags = ev.tags.filter((t) => t[0] === 'p');
    if (pTags.some((t) => typeof t[1] !== 'string' || !HEX64_ANY.test(t[1]))) return;
    const participants = new Set(pTags.map((t) => t[1]!.toLowerCase()));

    const firstT = ev.tags.find((t) => t[0] === 't' && typeof t[1] === 'string')?.[1];
    const hasConflictingType = ev.tags.some(
      (t) => t[0] === 't' && (t[1] === 'stream' || t[1] === 'forum' || t[1] === 'system'),
    );
    const isPrivate =
      ev.tags.some((t) => t[0] === 'private') && !ev.tags.some((t) => t[0] === 'public' || t[0] === 'open');
    const isArchived = ev.tags.some((t) => t[0] === 'archived' && t[1] === 'true');

    let nextInactive: boolean;
    if (firstT !== 'dm' || hasConflictingType) {
      if (!prev) return;
      nextInactive = true;
    } else {
      nextInactive = isArchived || !isPrivate || !participants.has(agentPk);
    }

    if (prev && ev.created_at === prev.createdAt) {
      if (prev.inactive && !nextInactive) return;
      if (
        !prev.inactive &&
        !nextInactive &&
        (participants.size < prev.participants.size ||
          (participants.size === prev.participants.size && ev.id >= prev.eventId))
      ) {
        return;
      }
    }

    const everGroup = (prev?.everGroup ?? false) || (!nextInactive && participants.size > 2);
    conn.dmMetaRecords.set(dmId, {
      createdAt: ev.created_at,
      eventId: ev.id,
      issuerPubkey: issuerPk,
      inactive: nextInactive,
      participants: nextInactive ? new Set() : participants,
      everGroup,
    });

    if (nextInactive) {
      if (conn.dmChannels.delete(dmId) && conn.dmDiscEose) scheduleDmSub(conn);
      return;
    }

    const isNew = !conn.dmChannels.has(dmId);
    conn.dmChannels.set(dmId, { participants, everGroup });
    if (conn.dmDiscEose && isNew) {
      conn.pendingDmReplaySince = Math.min(conn.pendingDmReplaySince ?? Infinity, Math.max(0, ev.created_at - 5));
      scheduleDmSub(conn);
    }
  }

  function onDmNotification(conn: AgentConn, raw: unknown) {
    const ev = parseNostrEvent(raw);
    if (!ev || !verifyNostrEvent(ev)) return;
    if (ev.kind !== BUZZ_MEMBER_ADDED_KIND && ev.kind !== BUZZ_MEMBER_REMOVED_KIND) return;
    const agentPk = agents.get(conn.agentId)?.pubkey?.toLowerCase();
    if (!agentPk) return;
    if (!ev.tags.some((t) => t[0] === 'p' && t[1]?.toLowerCase() === agentPk)) return;
    const chId = groupOf(ev);
    if (!chId || !GROUP_ID.test(chId) || groups.has(chId)) return;

    const issuerPk = ev.pubkey.toLowerCase();
    if (!isValidMetaIssuer(issuerPk)) return;
    const prev = conn.dmMetaRecords.get(chId);
    if (prev && prev.issuerPubkey !== issuerPk) return;

    dmCursors.set(conn.agentId, Math.max(getDmCursor(conn.agentId), Math.min(ev.created_at, Math.floor(now() / 1000))));
    if (ev.kind === BUZZ_MEMBER_REMOVED_KIND) {
      if (!prev || ev.created_at < prev.createdAt) return;
      conn.dmMetaRecords.set(chId, {
        createdAt: ev.created_at,
        eventId: ev.id,
        issuerPubkey: issuerPk,
        inactive: true,
        participants: new Set(),
        everGroup: prev.everGroup,
      });
      if (conn.dmChannels.delete(chId)) scheduleDmSub(conn);
      return;
    }
    if (conn.dmChannels.has(chId) || !conn.ws || !conn.open || !conn.authOk) return;
    conn.pendingDmReplaySince = Math.min(conn.pendingDmReplaySince ?? Infinity, Math.max(0, ev.created_at - 5));
    conn.ws.send(
      JSON.stringify([
        'REQ',
        `${DM_CHECK_PREFIX}${chId.slice(0, 48)}`,
        { kinds: [BUZZ_GROUP_METADATA_KIND], '#d': [chId], '#t': ['dm'], '#p': [agentPk], limit: 1 },
      ]),
    );
  }

  async function resolveSenderAndObserve(ev: NostrEvent, groupId: string, recordSeen: () => void) {
    const a2a = parseA2ATag(ev.tags);
    if (a2a?.senderKind === 'system-notice') {
      recordSeen();
      return undefined;
    }

    let senderActor: string | undefined;
    try {
      const link = await opts.exchange.link(ev.pubkey);
      recordSeen();
      if (!link.linked) {
        log(`dropped event ${short(ev.id)} from ${short(ev.pubkey)}: unlinked_sender`);
        return undefined;
      }
      senderActor = link.actor;
    } catch (err) {
      // Transient link lookup failure: do not mark seen or advance cursor so reconnect can retry.
      log(`dropped event ${short(ev.id)}: link lookup failed (${err instanceof Error ? err.message : String(err)})`);
      return undefined;
    }

    const isHumanActor =
      typeof senderActor === 'string' &&
      (senderActor.startsWith('user:') || senderActor.startsWith('oidc:') || senderActor.startsWith('cloudflare:'));
    const senderKind: 'human' | 'agent' = isHumanActor && a2a?.senderKind !== 'agent' ? 'human' : 'agent';
    const threadId = extractThreadRoot(ev);
    const observed = arbitrator.observe({
      groupId,
      threadId,
      event: ev,
      senderPubkey: ev.pubkey,
      senderActor,
      senderKind,
      declaredHop: a2a?.hop,
    });
    if (observed.stopped) {
      log(`human stop command in ${groupId} (thread ${short(threadId)}) by ${short(ev.pubkey)}`);
      return undefined;
    }
    return { senderActor, senderKind, threadId, observed };
  }

  async function dispatchTarget(
    target: { agentId: string; pubkey: string },
    groupId: string,
    ev: NostrEvent,
    resolved: {
      senderActor: string | undefined;
      senderKind: 'human' | 'agent';
      threadId: string;
      observed: { verifiedHop: number };
    },
    direct: boolean,
    oneToOne = false,
  ) {
    const selfPk = target.pubkey.toLowerCase();
    const senderPk = ev.pubkey.toLowerCase();
    let audienceParticipants: string[];
    let audienceComplete = false;
    if (direct) {
      const dmMeta = conns.get(target.agentId)?.dmChannels.get(groupId);
      if (dmMeta) {
        const s = new Set([...dmMeta.participants].map((pk) => pk.toLowerCase()));
        s.delete(selfPk);
        if (senderPk !== selfPk) s.add(senderPk);
        audienceParticipants = [...s].sort();
        audienceComplete = true;
      } else {
        audienceParticipants = senderPk !== selfPk ? [senderPk] : [];
      }
    } else {
      const roster = roomRosters.get(groupId);
      if (roster && roster.members.size > 0) {
        const s = new Set(roster.members);
        s.delete(selfPk);
        if (senderPk !== selfPk) s.add(senderPk);
        audienceParticipants = [...s].sort();
        audienceComplete = roster.complete;
      } else {
        audienceParticipants = senderPk !== selfPk ? [senderPk] : [];
      }
    }
    const ctx: BuzzAddressed = {
      agentId: target.agentId,
      agentPubkey: target.pubkey,
      senderPubkey: ev.pubkey,
      senderActor: resolved.senderActor,
      groupId,
      event: ev,
      threadId: resolved.threadId,
      senderKind: resolved.senderKind,
      verifiedHop: resolved.observed.verifiedHop,
      ...(direct ? { direct: true } : {}),
      ...(direct && oneToOne ? { oneToOne: true } : {}),
      audienceParticipants,
      audienceComplete,
    };
    let decision: BuzzArbitrationDecision;
    try {
      decision = await arbitrate(ctx);
    } catch (err) {
      decision = { allow: false, reason: `arbitration_error: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!decision.allow) {
      log(`ignored event ${short(ev.id)} for ${target.agentId}: ${decision.reason}`);
      if (decision.postStopNotice) {
        await publishStopNotice(target.agentId, groupId, resolved.threadId);
      }
      return;
    }
    await deliver(ctx);
  }

  async function onEvent(raw: unknown) {
    const ev = parseNostrEvent(raw);
    if (!ev || !verifyNostrEvent(ev)) return void log(`dropped event ${typeof (raw as { id?: unknown })?.id === 'string' ? short((raw as { id: string }).id) : '?'}: invalid_event_or_signature`);
    if (ev.kind !== BUZZ_GROUP_MESSAGE_KIND) return;
    const groupId = groupOf(ev);
    if (!groupId || !groups.has(groupId)) return void log(`dropped event ${short(ev.id)}: group_not_allowed`);
    if (seen.has(ev.id) || inflightEvents.has(ev.id)) return;
    inflightEvents.add(ev.id);
    try {
      const selfHosted = hosted().find((h) => h.pubkey.toLowerCase() === ev.pubkey.toLowerCase());
      if (selfHosted) {
        const a2a = parseA2ATag(ev.tags);
        if (!ownIndicatorIds.has(ev.id) && a2a?.senderKind !== 'system-notice') {
          void onAgentReply(selfHosted.agentId, groupId);
        }
      }
      const resolved = await resolveSenderAndObserve(ev, groupId, () => markSeen(ev));
      if (!resolved) return;

      const mentionedPubkeys = new Set(ev.tags.filter((t) => t[0] === 'p' && typeof t[1] === 'string').map((t) => t[1].toLowerCase()));
      const mentionedHandles = new Set(extractHandleMentions(ev.content));
      const targets = hosted().filter(
        (h) => mentionedPubkeys.has(h.pubkey.toLowerCase()) || mentionedHandles.has(h.agentId.toLowerCase()),
      );
      if (targets.length === 0) return;

      for (const t of targets) {
        await dispatchTarget(t, groupId, ev, resolved, false);
      }
    } finally {
      inflightEvents.delete(ev.id);
    }
  }

  async function onDmEvent(conn: AgentConn, raw: unknown) {
    const ev = parseNostrEvent(raw);
    if (!ev || !verifyNostrEvent(ev)) return void log(`dropped event ${typeof (raw as { id?: unknown })?.id === 'string' ? short((raw as { id: string }).id) : '?'}: invalid_event_or_signature`);
    if (ev.kind !== BUZZ_GROUP_MESSAGE_KIND) return;
    const dmId = groupOf(ev);
    const dmMeta = dmId ? conn.dmChannels.get(dmId) : undefined;
    if (!dmId || !dmMeta) return;
    const agentPk = agents.get(conn.agentId)?.pubkey;
    if (!agentPk) return;

    const dedupKey = `${conn.agentId}:${ev.id}`;
    if (dmSeen.has(dedupKey) || dmInflight.has(dedupKey)) return;
    dmInflight.add(dedupKey);
    try {
      if (ev.pubkey.toLowerCase() === agentPk.toLowerCase()) {
        markDmSeen(conn.agentId, dedupKey, ev);
        const a2a = parseA2ATag(ev.tags);
        if (!ownIndicatorIds.has(ev.id) && a2a?.senderKind !== 'system-notice') {
          await onAgentReply(conn.agentId, dmId);
        }
        return;
      }
      if (!dmMeta.participants.has(ev.pubkey.toLowerCase())) {
        markDmSeen(conn.agentId, dedupKey, ev);
        log(`dropped event ${short(ev.id)}: sender_not_dm_participant`);
        return;
      }
      const resolved = await resolveSenderAndObserve(ev, dmId, () => markDmSeen(conn.agentId, dedupKey, ev));
      if (!resolved) return;

      const mentionedPubkeys = new Set(ev.tags.filter((t) => t[0] === 'p' && typeof t[1] === 'string').map((t) => t[1].toLowerCase()));
      const mentionedHandles = new Set(extractHandleMentions(ev.content));
      const isMentioned = mentionedPubkeys.has(agentPk.toLowerCase()) || mentionedHandles.has(conn.agentId.toLowerCase());
      const isOneToOneHumanDm = resolved.senderKind === 'human' && dmMeta.participants.size <= 2;
      if (!isMentioned && !isOneToOneHumanDm) return;

      await dispatchTarget({ agentId: conn.agentId, pubkey: agentPk }, dmId, ev, resolved, true, dmMeta.participants.size === 2 && !dmMeta.everGroup);
    } finally {
      dmInflight.delete(dedupKey);
    }
  }

  async function deliver(ctx: BuzzAddressed) {
    const state = agents.get(ctx.agentId);
    const asleep = (state?.presence ?? 'offline') === 'offline';
    const wasNotAvailable = (state?.presence ?? 'offline') !== 'available';
    const senderKind = ctx.senderKind ?? 'human';
    const isDirect = Boolean(ctx.direct);
    const hasExplicitThread = ctx.event.tags.some((t) => t[0] === 'e' && typeof t[1] === 'string' && HEX64_ANY.test(t[1]));
    const threadTags = statusThreadTags(ctx.event, isDirect, hasExplicitThread);
    const msg = {
      provider: BUZZ_PROVIDER,
      agentId: ctx.agentId,
      channelId: ctx.groupId,
      messageId: isDirect && !hasExplicitThread ? `dm:${ctx.event.id}` : ctx.event.id,
      content: ctx.event.content,
      authorId: ctx.senderPubkey,
      direct: isDirect,
      // #769: only a DM of exactly two members is direct; the control plane fails closed to group on anything else.
      audienceKind: isDirect && ctx.oneToOne === true ? 'direct' : 'group',
      audienceParticipants: ctx.audienceParticipants ?? [ctx.senderPubkey.toLowerCase()],
      audienceComplete: ctx.audienceComplete === true,
      ...(isDirect && !hasExplicitThread ? {} : { threadId: ctx.threadId ?? extractThreadRoot(ctx.event) }),
      replyTo: ctx.event.id,
      hop: senderKind === 'human' ? 0 : (ctx.verifiedHop ?? 0),
      senderKind,
      ...(ctx.senderActor !== undefined ? { senderActor: ctx.senderActor } : {}),
    };
    const trackHumanStatus = senderKind === 'human';
    const key = turnKey(ctx.agentId, ctx.groupId);
    const seqBefore = replySeqByKey.get(key) ?? 0;
    if (asleep && state) {
      state.presence = 'starting';
      void syncPresence(ctx.agentId);
    }
    try {
      const wakeResult = await opts.wake.deliver(ctx.agentId, msg, wakeRequester(BUZZ_PROVIDER, ctx.senderPubkey), { asleep });
      if (trackHumanStatus && (replySeqByKey.get(key) ?? 0) === seqBefore) {
        if (wasNotAvailable) {
          startStandbySession(ctx.agentId, ctx.groupId, threadTags);
        }
        await startActiveTurn(ctx.agentId, ctx.groupId, threadTags);
        if (wakeResult && typeof wakeResult === 'object' && typeof wakeResult.runId === 'string' && wakeResult.runId) {
          bindTurnRun(ctx.agentId, ctx.groupId, wakeResult.runId, wakeResult.woke);
        }
      }
    } catch (err) {
      if (asleep && state && state.presence === 'starting') {
        state.presence = 'offline';
        void syncPresence(ctx.agentId);
      }
      if (trackHumanStatus) {
        if (err instanceof WakeRefusedError) {
          await refuseBuzzTurn(ctx.agentId, ctx.groupId, threadTags, wakeRefusedText(agentLabel(ctx.agentId), err.window, err.kind));
        } else if (err instanceof TeamRefusedError) {
          await refuseBuzzTurn(ctx.agentId, ctx.groupId, threadTags, teamRefusedText(agentLabel(ctx.agentId), err.code));
        } else if (err instanceof NotStartedError) {
          await refuseBuzzTurn(ctx.agentId, ctx.groupId, threadTags, notStartedText(agentLabel(ctx.agentId)));
        } else if (err instanceof UnauthorizedCallerError) {
          await refuseUnauthorizedBuzzCaller(ctx.agentId, ctx.groupId, ctx.senderPubkey, threadTags);
        }
      }
      const why = err instanceof WakeRefusedError ? `budget_exceeded (${err.window})` : err instanceof UnauthorizedCallerError ? 'unauthorized_caller' : err instanceof Error ? err.message : String(err);
      log(`wake ${ctx.agentId} for event ${short(ctx.event.id)} refused: ${why}`);
    }
  }

  async function onMessage(conn: AgentConn, data: string) {
    let frame: unknown;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (!Array.isArray(frame)) return;
    switch (frame[0]) {
      case 'AUTH':
        if (typeof frame[1] !== 'string') return;
        conn.challenge = frame[1];
        conn.authedInflight = false;
        conn.authOk = false;
        await answerChallenge(conn);
        return;
      case 'OK': {
        if (frame[1] !== conn.pendingAuthId) return;
        conn.pendingAuthId = undefined;
        conn.authedInflight = false;
        if (frame[2] === true) {
          conn.authOk = true;
          conn.subRejected = false;
          conn.attempts = 0;
          startDmDiscovery(conn);
          ensureSubscriber();
          log(`authenticated ${conn.agentId}`);
          await syncPresence(conn.agentId, true); // republish from the agent list on (re)connect
          void syncProfile(conn.agentId);
          if (opts.inviteCode) void joinGroups(conn.agentId);
        } else {
          conn.authOk = false;
          const reason = typeof frame[3] === 'string' && frame[3] ? `: ${frame[3].slice(0, 80)}` : '';
          log(`auth for ${conn.agentId} rejected by relay${reason}`);
        }
        return;
      }
      case 'EOSE':
        if (frame[1] === SUB_ID) {
          conn.eose = true;
          conn.attempts = 0;
        } else if (frame[1] === DM_DISC_SUB_ID) {
          conn.dmDiscEose = true;
          if (conn.dmChannels.size > 0) syncDmSub(conn);
        } else if (typeof frame[1] === 'string' && frame[1].startsWith(DM_CHECK_PREFIX)) {
          conn.ws?.send(JSON.stringify(['CLOSE', frame[1]]));
          if (conn.dmChannels.size > 0 && !conn.dmSubscribed) syncDmSub(conn);
        }
        return;
      case 'CLOSED':
        if (frame[1] === SUB_ID) {
          const closedAfterAuth = conn.authOk || conn.eose;
          conn.eose = false;
          conn.subscribed = false;
          if (closedAfterAuth) conn.subRejected = true;
          if (subscriberAgentId === conn.agentId) subscriberAgentId = undefined;
          log(`subscription closed by relay: ${String(frame[2] ?? '').slice(0, 80)}`);
          ensureSubscriber();
        } else if (frame[1] === DM_MSG_SUB_ID) {
          conn.dmSubscribed = false;
          log(`dm subscription closed by relay: ${String(frame[2] ?? '').slice(0, 80)}`);
        }
        return;
      case 'EVENT':
        if (frame[1] === GROUP_ROSTER_SUB_ID || frame[1] === GROUP_NOTIF_SUB_ID) {
          onGroupRosterEvent(frame[2]);
        } else if (frame[1] === SUB_ID && subscriberAgentId === conn.agentId) {
          const maybeKind = (frame[2] as { kind?: unknown } | undefined)?.kind;
          if (
            maybeKind === BUZZ_GROUP_MEMBERS_KIND ||
            maybeKind === BUZZ_GROUP_METADATA_KIND ||
            maybeKind === BUZZ_MEMBER_ADDED_KIND ||
            maybeKind === BUZZ_MEMBER_REMOVED_KIND
          ) {
            onGroupRosterEvent(frame[2]);
          } else {
            await onEvent(frame[2]);
          }
        } else if (
          frame[1] === DM_DISC_SUB_ID ||
          (typeof frame[1] === 'string' && frame[1].startsWith(DM_CHECK_PREFIX))
        ) {
          onDmMetadata(conn, frame[2]);
        } else if (frame[1] === DM_NOTIF_SUB_ID) {
          onDmNotification(conn, frame[2]);
        } else if (frame[1] === DM_MSG_SUB_ID) {
          await onDmEvent(conn, frame[2]);
        }
        return;
      default:
    }
  }

  function teardownConn(conn: AgentConn) {
    clearInterval(conn.pinger);
    clearInterval(conn.refresher);
    clearTimeout(conn.dmSubTimer);
    conn.pinger = undefined;
    conn.refresher = undefined;
    conn.dmSubTimer = undefined;
    conn.open =
      conn.authOk =
      conn.eose =
      conn.subscribed =
      conn.subRejected =
      conn.authedInflight =
      conn.joinedGroups =
      conn.dmDiscEose =
      conn.dmSubscribed =
        false;
    conn.challenge = undefined;
    conn.pendingAuthId = undefined;
    conn.pendingDmReplaySince = undefined;
    conn.dmChannels.clear();
    conn.dmMetaRecords.clear();
    lastPresence.delete(conn.agentId);
    lastProfile.delete(conn.agentId);
    conn.ws = undefined;
    if (subscriberAgentId === conn.agentId) subscriberAgentId = undefined;
  }

  function closeAgentConn(agentId: string) {
    clearAgentStatuses(agentId);
    const conn = conns.get(agentId);
    if (!conn) return;
    conns.delete(agentId);
    clearTimeout(conn.timer);
    conn.timer = undefined;
    const sock = conn.ws;
    const wasSub = subscriberAgentId === agentId;
    teardownConn(conn);
    try {
      sock?.terminate();
    } catch {
      // socket already torn down
    }
    if (wasSub) ensureSubscriber();
  }

  function scheduleReconnect(conn: AgentConn) {
    if (stopped || conn.timer || !enabled || !agents.get(conn.agentId)?.pubkey) return;
    const base = Math.min(maxMs, initialMs * 2 ** conn.attempts);
    conn.attempts += 1;
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    conn.timer = setTimeout(() => {
      conn.timer = undefined;
      connectAgent(conn.agentId);
    }, delay);
    conn.timer.unref?.();
  }

  function connectAgent(agentId: string) {
    const state = agents.get(agentId);
    if (stopped || !enabled || !state?.pubkey) return;
    let conn = conns.get(agentId);
    if (conn?.ws) return;
    if (!conn) {
      conn = {
        agentId,
        open: false,
        authOk: false,
        eose: false,
        subscribed: false,
        subRejected: false,
        authedInflight: false,
        joinedGroups: false,
        dmChannels: new Map(),
        dmMetaRecords: new Map(),
        dmDiscEose: false,
        dmSubscribed: false,
        attempts: 0,
      };
      conns.set(agentId, conn);
    }
    clearTimeout(conn.timer);
    conn.timer = undefined;
    const sock = new WebSocket(opts.relayUrl as string, { maxPayload: MAX_PAYLOAD_BYTES, handshakeTimeout: 10_000 });
    conn.ws = sock;
    let alive = true;
    sock.on('open', () => {
      if (conn!.ws !== sock) return;
      conn!.open = true;
      sock.on('pong', () => (alive = true));
      conn!.pinger = setInterval(() => {
        if (!alive) return void sock.terminate();
        alive = false;
        sock.ping();
      }, PING_MS);
      conn!.pinger.unref?.();
      conn!.refresher = setInterval(() => {
        const cur = agents.get(agentId);
        if (cur?.pubkey && cur.presence !== 'offline') void syncPresence(agentId, true);
      }, opts.presenceRefreshMs ?? PRESENCE_REFRESH_MS);
      conn!.refresher.unref?.();
      if (!subscriberAgentId) {
        subscriberAgentId = agentId;
        sendSub(conn!); // an open relay answers at once; an auth-required one closes it and we subscribe again after AUTH
      }
      log(`connected (${agentId})`);
    });
    sock.on('message', (d) => {
      void onMessage(conn!, d.toString()).catch((err) => log(`message handling failed: ${err instanceof Error ? err.message : String(err)}`));
    });
    sock.on('error', () => {}); // 'close' follows; nothing here is secret-bearing
    sock.on('close', () => {
      if (conn!.ws !== sock) return;
      const wasSub = subscriberAgentId === agentId;
      teardownConn(conn!);
      if (wasSub) ensureSubscriber();
      log(`disconnected (${agentId})`);
      scheduleReconnect(conn!);
    });
  }

  return {
    status: () => ({
      buzz: enabled && [...conns.values()].some((c) => c.open && (c.authOk || c.eose)) ? 'awake' : 'sleeping',
    }),
    async reconcile(list) {
      if (!enabled || stopped) return;
      const wanted = new Set(list.map((a) => a.agentId));
      for (const id of [...agents.keys()]) {
        if (!wanted.has(id)) {
          agents.delete(id);
          closeAgentConn(id);
        }
      }
      await Promise.all(
        list.map(async ({ agentId, presence, name, about }) => {
          const cur = agents.get(agentId) ?? { checkedAt: 0, presence: presence ?? 'offline' };
          cur.name = name;
          cur.about = about;
          if (!agents.has(agentId)) agents.set(agentId, cur);
          if (HOSTED_AGENT_ID.test(agentId) && !cur.pubkey && now() - cur.checkedAt >= PUBKEY_RECHECK_MS) {
            cur.checkedAt = now();
            try {
              cur.pubkey = await opts.exchange.pubkey(agentId);
            } catch (err) {
              cur.checkedAt = 0;
              log(`pubkey lookup for ${agentId} failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          if (!cur.pubkey) closeAgentConn(agentId);
        }),
      );
      if (opts.inviteCode) {
        await Promise.all(hosted().map((h) => claimInvite(h.agentId)));
      }
      for (const { agentId } of hosted()) {
        const conn = conns.get(agentId);
        if (!conn?.ws) {
          if (!conn?.timer) connectAgent(agentId);
        } else {
          if (conn.challenge && !conn.authOk) await answerChallenge(conn);
          if (conn.open && conn.authOk) {
            void syncProfile(agentId);
            if (opts.inviteCode && !conn.joinedGroups) void joinGroups(agentId);
          }
        }
      }
      if (!subscriberAgentId) {
        for (const conn of conns.values()) conn.subRejected = false;
        ensureSubscriber();
      }
    },
    async onAgentIdle(agentId) {
      const a = agents.get(agentId);
      if (!a) return;
      a.presence = 'offline';
      for (const [key, turn] of [...activeTurns.entries()]) {
        if (turn.agentId !== agentId || turn.queuedWake) continue;
        clearStandbySession(key);
        await finalizeTurn(key, false);
      }
      for (const [key, s] of [...standbySessions.entries()]) {
        if (s.agentId !== agentId) continue;
        if (activeTurns.get(key)?.queuedWake) continue;
        clearStandbySession(key);
      }
      await syncPresence(agentId);
    },
    async onAgentStarting(agentId) {
      const a = agents.get(agentId);
      if (!a || a.presence === 'available') return;
      a.presence = 'starting';
      await syncPresence(agentId);
    },
    async onAgentWorking(agentId) {
      const a = agents.get(agentId);
      if (!a) return;
      a.presence = 'available';
      for (const turn of activeTurns.values()) {
        if (turn.agentId === agentId) turn.queuedWake = false;
      }
      await syncPresence(agentId);
    },
    async onAgentActivity(agentId, activity) {
      if (stopped || isBackgroundTrigger(activity.trigger)) return;
      const isModel = isModelActivity(activity);
      const isMessaging = isMessagingActivity(activity);
      const isInternal = isInternalActivity(activity);
      const isTool = !isModel && !isMessaging && !isInternal && Boolean(activity.route);
      const ts = now();
      for (const turn of activeTurns.values()) {
        if (turn.agentId !== agentId || turn.finalized) continue;
        if (turn.runId !== undefined && activity.runId !== undefined && turn.runId !== activity.runId) {
          continue;
        }
        if (turn.runId !== undefined && activity.runId === turn.runId) {
          turn.queuedWake = false;
        }
        if (turn.runId === undefined && activity.runId !== undefined) {
          let perRun = turn.statsByRunId.get(activity.runId);
          if (!perRun) {
            perRun = emptyRunStats();
            turn.statsByRunId.set(activity.runId, perRun);
          }
          applyActivityToStats(perRun, activity, isModel, isMessaging, isInternal, isTool);
        }
        turn.lastActivityAt = ts;
        clearStandbySession(turn.key);
        if (ts - turn.lastTypingAt > TYPING_MIN_GAP_MS) {
          turn.lastTypingAt = ts;
          publishTyping(turn.agentId, turn.groupId, turn.threadTags);
        }
        applyActivityToStats(turn.stats, activity, isModel, isMessaging, isInternal, isTool);
        if (!isMessaging && !isInternal) {
          scheduleEdit(turn);
        }
      }
    },
    async stop() {
      stopped = true;
      for (const k of [...standbySessions.keys()]) clearStandbySession(k);
      for (const k of [...activeTurns.keys()]) clearActiveTurn(k);
      const active = [...conns.values()];
      for (const conn of active) {
        clearTimeout(conn.timer);
        conn.timer = undefined;
        clearTimeout(conn.dmSubTimer);
        conn.dmSubTimer = undefined;
        clearInterval(conn.pinger);
        clearInterval(conn.refresher);
      }
      // Leave no agent shown online after the head is gone: `offline`, best effort, before the socket closes.
      await Promise.allSettled(active.filter((c) => c.open && c.authOk).map((c) => syncPresence(c.agentId, true, 'offline')));
      for (const conn of active) {
        const sock = conn.ws;
        teardownConn(conn);
        conns.delete(conn.agentId);
        try {
          sock?.terminate();
        } catch {
          // ignore
        }
      }
    },
  };
}

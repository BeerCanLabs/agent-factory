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
import type { Presence } from './index.js';
import type { WakePath } from './wake.js';
import { UnauthorizedCallerError, WakeRefusedError, wakeRequester } from './wake.js';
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
export const BUZZ_GROUP_MESSAGE_KIND = 9;
const AUTH_KIND = 22242;
export const BUZZ_PRESENCE_KIND = 20001;
export type BuzzPresenceStatus = 'online' | 'away' | 'offline';
/** Discord's three states on Buzz. */
export const buzzPresenceOf = (p: Presence): BuzzPresenceStatus => (p === 'available' ? 'online' : p === 'starting' ? 'away' : 'offline');
const SUB_ID = 'buzz-head';
const GROUP_ID = /^[\w.'-]{1,128}$/;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const MAX_SEEN = 5000;
const PUBKEY_RECHECK_MS = 5 * 60 * 1000;
const PING_MS = 30_000;
const PRESENCE_REFRESH_MS = 60_000;

export type BuzzConfig = { relayUrl?: string; groups: string[]; inviteCode?: string; maxA2aHops?: number };

/** `BUZZ_RELAY_URL` (ws/wss), `BUZZ_GROUPS` (comma-separated NIP-29 group ids), optional `BUZZ_INVITE_CODE` and `MAX_A2A_HOPS`. Anything invalid leaves the head sleeping. */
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
  return {
    relayUrl,
    groups: groups.filter((g) => GROUP_ID.test(g)),
    ...(inviteCode ? { inviteCode } : {}),
    ...(maxA2aHops !== undefined ? { maxA2aHops } : {}),
  };
}

/** NIP-01: the event id is the sha256 of the canonical serialization. */
export function nostrEventId(e: Pick<NostrEvent, 'pubkey' | 'created_at' | 'kind' | 'tags' | 'content'>): string {
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]))));
}

const HEX64 = /^[0-9a-f]{64}$/;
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
/** What `http.ts` mounts: health and the control plane's presence notices (same shape as the Slack adapter's). */
export type BuzzHttpAdapter = {
  status(): BuzzStatus;
  onAgentIdle(agentId: string): Promise<void>;
  onAgentStarting(agentId: string): Promise<void>;
  onAgentWorking(agentId: string): Promise<void>;
};

export type BuzzHead = BuzzHttpAdapter & {
  /** The hosted agents the factory knows (call on every factory poll). Connects once at least one has a pubkey. */
  reconcile(agents: Array<{ agentId: string; presence?: Presence }>): Promise<void>;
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
  now?: () => number;
  log?: (line: string) => void;
  /** Tests: inject fetch for NIP-98 invite claiming (`POST /api/invites/claim`). */
  fetch?: typeof fetch;
};

type AgentState = { pubkey?: string; checkedAt: number; presence: Presence };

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
  const agents = new Map<string, AgentState>();
  const seen = new Set<string>();
  let cursor = Math.floor(now() / 1000);
  let ws: WebSocket | undefined;
  let open = false;
  let authed = false;
  let eose = false;
  let challenge: string | undefined;
  const authedAgents = new Set<string>();
  const authOk = new Set<string>(); // agents the relay accepted AUTH for on this connection
  const lastPresence = new Map<string, BuzzPresenceStatus>();
  const presenceQueue = new Map<string, Promise<void>>();
  const pendingAuth = new Map<string, string>(); // event id -> agentId
  const inviteClaimed = new Set<string>();
  const inviteInflight = new Map<string, Promise<boolean>>();
  const joinedGroups = new Set<string>();
  let attempts = 0;
  let timer: NodeJS.Timeout | undefined;
  let pinger: NodeJS.Timeout | undefined;
  let refresher: NodeJS.Timeout | undefined;
  let stopped = false;

  const hosted = () => [...agents].filter(([, a]) => a.pubkey).map(([agentId, a]) => ({ agentId, pubkey: a.pubkey as string }));
  const short = (s: string) => s.slice(0, 8);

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
    if (!opts.inviteCode || joinedGroups.has(agentId)) return;
    const claimed = await claimInvite(agentId);
    if (!claimed) return;
    const sock = ws;
    if (!sock || !open || stopped || !authOk.has(agentId) || joinedGroups.has(agentId)) return;
    joinedGroups.add(agentId);
    for (const g of groups) {
      try {
        const ev = await opts.exchange.sign(agentId, {
          kind: 9021,
          created_at: Math.floor(now() / 1000),
          tags: [['h', g]],
          content: '',
        });
        if (ws !== sock || !open || stopped) return;
        sock.send(JSON.stringify(['EVENT', ev]));
      } catch (err) {
        log(`group join for ${agentId} (${g}) failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  async function publishStopNotice(agentId: string, groupId: string, threadId: string): Promise<void> {
    const sock = ws;
    if (!sock || !open || stopped) return;
    try {
      const notice = await opts.exchange.sign(agentId, {
        kind: BUZZ_GROUP_MESSAGE_KIND,
        created_at: Math.floor(now() / 1000),
        tags: [
          ['h', groupId],
          ['e', threadId, '', 'reply'],
          [A2A_TAG, A2A_VERSION, 'system-notice', 'cap'],
        ],
        content: `[Factory A2A loop cap (${maxHops} hops) reached. A human message in this thread resets the chain.]`,
      });
      if (ws !== sock || !open || stopped) return;
      sock.send(JSON.stringify(['EVENT', notice]));
    } catch (err) {
      log(`stop notice for ${agentId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function answerChallenge(agentId: string) {
    const sock = ws;
    if (!sock || !challenge || authedAgents.has(agentId)) return;
    authedAgents.add(agentId);
    try {
      const ev = await opts.exchange.sign(agentId, {
        kind: AUTH_KIND,
        created_at: Math.floor(now() / 1000),
        tags: [['relay', opts.relayUrl as string], ['challenge', challenge]],
        content: '',
      });
      if (ws !== sock) return;
      pendingAuth.set(ev.id, agentId);
      sock.send(JSON.stringify(['AUTH', ev]));
    } catch (err) {
      authedAgents.delete(agentId);
      log(`auth signing for ${agentId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function subscribe() {
    ws?.send(JSON.stringify(['REQ', SUB_ID, { kinds: [BUZZ_GROUP_MESSAGE_KIND], '#h': [...groups], since: cursor }]));
  }

  /** Publishes the agent's presence (kind 20001, content = status only) sequentially per agent when connected. */
  function syncPresence(agentId: string, force = false, status?: BuzzPresenceStatus): Promise<void> {
    const prev = presenceQueue.get(agentId) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        if (stopped && status !== 'offline') return;
        const sock = ws;
        const a = agents.get(agentId);
        if (!sock || !open || !a?.pubkey || !authOk.has(agentId)) return;
        const next = status ?? buzzPresenceOf(a.presence);
        if (!force && lastPresence.get(agentId) === next) return;
        try {
          const ev = await opts.exchange.sign(agentId, {
            kind: BUZZ_PRESENCE_KIND,
            created_at: Math.floor(now() / 1000),
            tags: [],
            content: next,
          });
          if (ws !== sock || !open || (stopped && status !== 'offline')) return;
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

  function markSeen(ev: NostrEvent) {
    seen.add(ev.id);
    if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value as string);
    cursor = Math.max(cursor, Math.min(ev.created_at, Math.floor(now() / 1000)));
  }

  async function onEvent(raw: unknown) {
    const ev = parseNostrEvent(raw);
    if (!ev || !verifyNostrEvent(ev)) return void log(`dropped event ${typeof (raw as { id?: unknown })?.id === 'string' ? short((raw as { id: string }).id) : '?'}: invalid_event_or_signature`);
    if (ev.kind !== BUZZ_GROUP_MESSAGE_KIND) return;
    const groupId = groupOf(ev);
    if (!groupId || !groups.has(groupId)) return void log(`dropped event ${short(ev.id)}: group_not_allowed`);
    if (seen.has(ev.id)) return;

    const a2a = parseA2ATag(ev.tags);
    if (a2a?.senderKind === 'system-notice') {
      markSeen(ev);
      return;
    }

    let senderActor: string | undefined;
    try {
      const link = await opts.exchange.link(ev.pubkey);
      markSeen(ev);
      if (!link.linked) return void log(`dropped event ${short(ev.id)} from ${short(ev.pubkey)}: unlinked_sender`);
      senderActor = link.actor;
    } catch (err) {
      // Transient link lookup failure: do not record in `seen` or advance `cursor` so reconnect can retry.
      return void log(`dropped event ${short(ev.id)}: link lookup failed (${err instanceof Error ? err.message : String(err)})`);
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
      return;
    }

    const mentionedPubkeys = new Set(ev.tags.filter((t) => t[0] === 'p' && typeof t[1] === 'string').map((t) => t[1].toLowerCase()));
    const mentionedHandles = new Set(extractHandleMentions(ev.content));
    const targets = hosted().filter(
      (h) => mentionedPubkeys.has(h.pubkey.toLowerCase()) || mentionedHandles.has(h.agentId.toLowerCase()),
    );
    if (targets.length === 0) return;

    for (const t of targets) {
      const ctx: BuzzAddressed = {
        agentId: t.agentId,
        agentPubkey: t.pubkey,
        senderPubkey: ev.pubkey,
        senderActor,
        groupId,
        event: ev,
        threadId,
        senderKind,
        verifiedHop: observed.verifiedHop,
      };
      let decision: BuzzArbitrationDecision;
      try {
        decision = await arbitrate(ctx);
      } catch (err) {
        decision = { allow: false, reason: `arbitration_error: ${err instanceof Error ? err.message : String(err)}` };
      }
      if (!decision.allow) {
        log(`ignored event ${short(ev.id)} for ${t.agentId}: ${decision.reason}`);
        if (decision.postStopNotice) {
          await publishStopNotice(t.agentId, groupId, threadId);
        }
        continue;
      }
      await deliver(ctx);
    }
  }

  async function deliver(ctx: BuzzAddressed) {
    const state = agents.get(ctx.agentId);
    const asleep = (state?.presence ?? 'offline') === 'offline';
    const senderKind = ctx.senderKind ?? 'human';
    const msg = {
      provider: BUZZ_PROVIDER,
      agentId: ctx.agentId,
      channelId: ctx.groupId,
      messageId: ctx.event.id,
      content: ctx.event.content,
      authorId: ctx.senderPubkey,
      direct: false,
      threadId: ctx.threadId ?? extractThreadRoot(ctx.event),
      replyTo: ctx.event.id,
      hop: senderKind === 'human' ? 0 : (ctx.verifiedHop ?? 0),
      senderKind,
      ...(ctx.senderActor !== undefined ? { senderActor: ctx.senderActor } : {}),
    };
    if (asleep && state) {
      state.presence = 'starting';
      void syncPresence(ctx.agentId);
    }
    try {
      await opts.wake.deliver(ctx.agentId, msg, wakeRequester(BUZZ_PROVIDER, ctx.senderPubkey), { asleep });
    } catch (err) {
      if (asleep && state && state.presence === 'starting') {
        state.presence = 'offline';
        void syncPresence(ctx.agentId);
      }
      const why = err instanceof WakeRefusedError ? `budget_exceeded (${err.window})` : err instanceof UnauthorizedCallerError ? 'unauthorized_caller' : err instanceof Error ? err.message : String(err);
      log(`wake ${ctx.agentId} for event ${short(ctx.event.id)} refused: ${why}`);
    }
  }

  async function onMessage(data: string) {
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
        challenge = frame[1];
        authedAgents.clear();
        await Promise.all(hosted().map((h) => answerChallenge(h.agentId)));
        return;
      case 'OK': {
        const agentId = pendingAuth.get(frame[1]);
        if (!agentId) return;
        pendingAuth.delete(frame[1]);
        if (frame[2] === true) {
          const first = !authed;
          authed = true;
          attempts = 0;
          authOk.add(agentId);
          if (first) subscribe();
          log(`authenticated ${agentId}`);
          await syncPresence(agentId, true); // republish from the agent list on (re)connect
          if (opts.inviteCode) void joinGroups(agentId);
        } else {
          authedAgents.delete(agentId);
          authOk.delete(agentId);
          log(`auth for ${agentId} rejected by relay`);
        }
        return;
      }
      case 'EOSE':
        if (frame[1] === SUB_ID) {
          eose = true;
          attempts = 0;
        }
        return;
      case 'CLOSED':
        if (frame[1] === SUB_ID) {
          eose = false;
          authed = false;
          log(`subscription closed by relay: ${String(frame[2] ?? '').slice(0, 80)}`);
        }
        return;
      case 'EVENT':
        if (frame[1] === SUB_ID) await onEvent(frame[2]);
        return;
      default:
    }
  }

  function teardown() {
    clearInterval(pinger);
    open = authed = eose = false;
    challenge = undefined;
    authedAgents.clear();
    authOk.clear();
    lastPresence.clear();
    joinedGroups.clear();
    clearInterval(refresher);
    pendingAuth.clear();
    ws = undefined;
  }

  function scheduleReconnect() {
    if (stopped || timer || !enabled) return;
    const base = Math.min(maxMs, initialMs * 2 ** attempts);
    attempts += 1;
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    timer = setTimeout(() => {
      timer = undefined;
      connect();
    }, delay);
    timer.unref?.();
  }

  function connect() {
    if (stopped || !enabled || ws || hosted().length === 0) return;
    const sock = new WebSocket(opts.relayUrl as string, { maxPayload: MAX_PAYLOAD_BYTES, handshakeTimeout: 10_000 });
    ws = sock;
    let alive = true;
    sock.on('open', () => {
      if (ws !== sock) return;
      open = true;
      sock.on('pong', () => (alive = true));
      pinger = setInterval(() => {
        if (!alive) return void sock.terminate();
        alive = false;
        sock.ping();
      }, PING_MS);
      pinger.unref?.();
      refresher = setInterval(() => {
        for (const [id, a] of agents) if (a.pubkey && a.presence !== 'offline') void syncPresence(id, true);
      }, opts.presenceRefreshMs ?? PRESENCE_REFRESH_MS);
      refresher.unref?.();
      subscribe(); // an open relay answers at once; an auth-required one closes it and we subscribe again after AUTH
      log('connected');
    });
    sock.on('message', (d) => {
      void onMessage(d.toString()).catch((err) => log(`message handling failed: ${err instanceof Error ? err.message : String(err)}`));
    });
    sock.on('error', () => {}); // 'close' follows; nothing here is secret-bearing
    sock.on('close', () => {
      if (ws !== sock) return;
      teardown();
      log('disconnected');
      scheduleReconnect();
    });
  }

  return {
    status: () => ({ buzz: enabled && open && (authed || eose) ? 'awake' : 'sleeping' }),
    async reconcile(list) {
      if (!enabled || stopped) return;
      const wanted = new Set(list.map((a) => a.agentId));
      for (const id of [...agents.keys()]) if (!wanted.has(id)) agents.delete(id);
      await Promise.all(
        list.map(async ({ agentId, presence }) => {
          const cur = agents.get(agentId) ?? { checkedAt: 0, presence: presence ?? 'offline' };
          if (!agents.has(agentId)) agents.set(agentId, cur);
          if (!cur.pubkey && now() - cur.checkedAt >= PUBKEY_RECHECK_MS) {
            cur.checkedAt = now();
            try {
              cur.pubkey = await opts.exchange.pubkey(agentId);
            } catch (err) {
              cur.checkedAt = 0;
              log(`pubkey lookup for ${agentId} failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }),
      );
      if (opts.inviteCode) {
        await Promise.all(hosted().map((h) => claimInvite(h.agentId)));
      }
      if (!ws) {
        if (!timer) connect();
      } else {
        if (challenge) await Promise.all(hosted().map((h) => answerChallenge(h.agentId)));
        if (opts.inviteCode && open) {
          await Promise.all(
            hosted()
              .filter((h) => authOk.has(h.agentId) && !joinedGroups.has(h.agentId))
              .map((h) => joinGroups(h.agentId)),
          );
        }
      }
    },
    async onAgentIdle(agentId) {
      const a = agents.get(agentId);
      if (!a) return;
      a.presence = 'offline';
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
      await syncPresence(agentId);
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
      clearInterval(refresher);
      clearInterval(pinger);
      const sock = ws;
      // Leave no agent shown online after the head is gone: `offline`, best effort, before the socket closes.
      await Promise.allSettled([...authOk].map((id) => syncPresence(id, true, 'offline')));
      teardown();
      sock?.terminate();
    },
  };
}

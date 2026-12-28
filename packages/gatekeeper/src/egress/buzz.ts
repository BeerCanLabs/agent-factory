/**
 * Gatekeeper-egress `kind: 'buzz'` route handler (GAP-304 / TSK-388, GAP-373 / TSK-463, E1/E3/E7/E10/S1).
 *
 * Agents never hold a Buzz `nsec` (S1) and never open raw WebSocket tunnels to the relay host (E1).
 * - `POST /buzz/publish` publishes to a group (`groupId`), enforcing pubkey binding and A2A hop limits.
 * - `POST /buzz/dm` resolves the verified caller or owner via control plane (never by pubkey), resolves
 *   or creates the 1:1 NIP-29 DM channel via `kind: 41010`, and publishes a `kind: 9` message signed
 *   by the agent's hosted Keymaster key, recording `EGRESS_BUZZ_PUBLISH` with zero message content.
 */
import { randomUUID } from 'node:crypto';
import type http from 'node:http';
import { WebSocket } from 'ws';
import { normalizeBuzzPubkey } from '@beercanlabs/factory-bouncer';
import { DEFAULT_MAX_A2A_HOPS, buildA2ATag } from '@beercanlabs/factory-contract';
import { payloadHash, redactSecrets } from '@beercanlabs/factory-ledger';
import type { BuzzExchange, NostrEvent } from '../buzz-exchange.js';
import { AddressRefusedError, pinned, type Address } from './dial.js';
import type { ControlClient, Route, RunContext } from './gatekeeper-egress.js';

const GROUP_ID = /^[\w.'-]{1,128}$/;
const MAX_CONTENT_BYTES = 64 * 1024;
const RELAY_TIMEOUT_MS = 10_000;
const AUTH_GRACE_MS = 150;
/** RT3: how far from now the time a sender gives its post may be. A repeat keeps the first one's time for about 5 minutes. */
const CREATED_AT_WINDOW_S = 600;

export type BuzzRouteDeps = {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  ctx: RunContext;
  route: Route;
  rest: string;
  raw: Buffer;
  buzzExchange?: BuzzExchange;
  maxA2aHops?: number;
  allowHttpSystems: boolean;
  /** E1: the checked addresses of the relay's host. Throws AddressRefusedError when one may not be reached. */
  addressesOf: (dest: URL) => Promise<Address[]>;
  runToken?: string;
  control?: ControlClient;
  dmChannels?: Map<string, string>;
  secretValues?: Set<string>;
  deny: (res: http.ServerResponse, ctx: RunContext, route: Route, status: number, reason: string, extra?: Record<string, unknown>) => void;
  ledger: (ctx: RunContext, route: Route, event: Record<string, unknown>) => Promise<boolean>;
  send: (res: http.ServerResponse, status: number, body: unknown) => void;
};

type RelayFailureError = 'relay_rejected' | 'relay_unreachable' | 'relay_timeout';
type RelaySendResult = { ok: true; message: string } | { ok: false; error: RelayFailureError; message: string };
type RelaySession = { sendEvent: (signed: NostrEvent) => Promise<RelaySendResult> };

function deriveRelayWsUrl(upstream: string | undefined, allowHttp: boolean): string | undefined {
  if (!upstream) return undefined;
  try {
    const u = new URL(upstream);
    if (u.protocol === 'https:') {
      u.protocol = 'wss:';
      return u.toString();
    }
    if (u.protocol === 'http:' && allowHttp) {
      u.protocol = 'ws:';
      return u.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function parseDmChannelResponse(msg: string): { channelId: string; created: boolean } | undefined {
  const trimmed = msg.trim();
  const jsonPart = trimmed.startsWith('response:')
    ? trimmed.slice('response:'.length).trim()
    : trimmed.startsWith('{')
      ? trimmed
      : '';
  if (!jsonPart) return undefined;
  try {
    const parsed = JSON.parse(jsonPart) as { channel_id?: unknown; channelId?: unknown; created?: unknown };
    const rawId = typeof parsed.channel_id === 'string' ? parsed.channel_id : typeof parsed.channelId === 'string' ? parsed.channelId : '';
    if (!GROUP_ID.test(rawId)) return undefined;
    return { channelId: rawId, created: parsed.created === true };
  } catch {
    return undefined;
  }
}

async function runBuzzRelaySession<T>(
  wsUrl: string,
  addresses: Address[],
  agentId: string,
  exchange: BuzzExchange,
  fn: (session: RelaySession) => Promise<T>,
): Promise<T> {
  const sock = new WebSocket(wsUrl, { handshakeTimeout: RELAY_TIMEOUT_MS, lookup: pinned(addresses) });
  let closed = false;
  let ready = false;
  let authSeen = false;
  let authInFlight = false;
  let pendingAuthId: string | undefined;
  let authGrace: NodeJS.Timeout | undefined;
  let terminalErr: { error: RelayFailureError; message: string } | undefined;
  const readyWaiters: Array<(err?: { error: RelayFailureError; message: string }) => void> = [];
  let pendingEvent:
    | { id: string; signed: NostrEvent; sent: boolean; resolve: (result: RelaySendResult) => void }
    | undefined;

  const drainReady = (err?: { error: RelayFailureError; message: string }) => {
    while (readyWaiters.length) {
      readyWaiters.shift()!(err);
    }
  };

  const failSession = (error: RelayFailureError, message: string) => {
    if (!terminalErr) terminalErr = { error, message };
    closed = true;
    ready = false;
    drainReady(terminalErr);
    if (pendingEvent) {
      const ev = pendingEvent;
      pendingEvent = undefined;
      ev.resolve({ ok: false, error: terminalErr.error, message: terminalErr.message });
    }
  };

  const timeout = setTimeout(() => {
    sock.terminate();
    failSession('relay_timeout', 'relay did not acknowledge event within 10s');
  }, RELAY_TIMEOUT_MS);
  timeout.unref?.();

  sock.on('open', () => {
    // NIP-42 relays normally send ['AUTH', challenge] right on connect.
    // If none arrives within AUTH_GRACE_MS, treat as an open relay and proceed.
    authGrace = setTimeout(() => {
      if (!authSeen && !closed) {
        ready = true;
        drainReady();
      }
    }, AUTH_GRACE_MS);
    authGrace.unref?.();
  });

  sock.on('message', (data) => {
    if (closed) return;
    let frame: unknown;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!Array.isArray(frame)) return;

    if (frame[0] === 'AUTH' && typeof frame[1] === 'string') {
      authSeen = true;
      ready = false;
      if (authGrace) {
        clearTimeout(authGrace);
        authGrace = undefined;
      }
      const challenge = frame[1];
      authInFlight = true;
      void exchange
        .sign(agentId, {
          kind: 22242,
          created_at: Math.floor(Date.now() / 1000),
          tags: [
            ['relay', wsUrl],
            ['challenge', challenge],
          ],
          content: '',
        })
        .then((authEv) => {
          authInFlight = false;
          if (closed || sock.readyState !== WebSocket.OPEN) return;
          pendingAuthId = authEv.id;
          sock.send(JSON.stringify(['AUTH', authEv]));
        })
        .catch((err) => {
          authInFlight = false;
          failSession('relay_rejected', err instanceof Error ? err.message : 'auth signing failed');
        });
      return;
    }

    if (frame[0] === 'OK' && typeof frame[1] === 'string') {
      const id = frame[1];
      const accepted = frame[2] === true;
      const msg = typeof frame[3] === 'string' ? frame[3] : '';
      if (id === pendingAuthId) {
        pendingAuthId = undefined;
        if (!accepted) {
          failSession('relay_rejected', msg || 'auth rejected by relay');
          return;
        }
        ready = true;
        drainReady();
        if (pendingEvent && !pendingEvent.sent && sock.readyState === WebSocket.OPEN) {
          pendingEvent.sent = true;
          sock.send(JSON.stringify(['EVENT', pendingEvent.signed]));
        }
        return;
      }
      if (pendingEvent && id === pendingEvent.id) {
        // NIP-01: `duplicate` means the relay already has this event, so the first try arrived.
        if (accepted || msg.startsWith('duplicate')) {
          const ev = pendingEvent;
          pendingEvent = undefined;
          ev.resolve({ ok: true, message: msg });
        } else if (msg.startsWith('auth-required') && (!ready || pendingAuthId || authInFlight)) {
          // AUTH is still in flight; allow AUTH OK handler to re-send.
          pendingEvent.sent = false;
        } else {
          const ev = pendingEvent;
          pendingEvent = undefined;
          ev.resolve({ ok: false, error: 'relay_rejected', message: msg || 'event rejected by relay' });
        }
      }
    }
  });

  sock.on('error', (err) => {
    failSession('relay_unreachable', err.message);
  });

  sock.on('close', () => {
    failSession('relay_unreachable', 'relay closed connection before acknowledgement');
  });

  const waitUntilReady = (): Promise<{ error: RelayFailureError; message: string } | undefined> => {
    if (terminalErr) return Promise.resolve(terminalErr);
    if (ready && sock.readyState === WebSocket.OPEN) return Promise.resolve(undefined);
    return new Promise((resolve) => readyWaiters.push(resolve));
  };

  const session: RelaySession = {
    async sendEvent(signed) {
      const readyErr = await waitUntilReady();
      if (readyErr) return { ok: false, ...readyErr };
      if (terminalErr) return { ok: false, ...terminalErr };
      if (closed || sock.readyState !== WebSocket.OPEN) {
        return { ok: false, error: 'relay_unreachable', message: 'relay connection is not open' };
      }
      return await new Promise<RelaySendResult>((resolve) => {
        pendingEvent = { id: signed.id, signed, sent: true, resolve };
        sock.send(JSON.stringify(['EVENT', signed]));
      });
    },
  };

  try {
    return await fn(session);
  } finally {
    clearTimeout(timeout);
    if (authGrace) clearTimeout(authGrace);
    closed = true;
    drainReady(terminalErr ?? { error: 'relay_unreachable', message: 'relay session closed' });
    try {
      if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
        sock.close();
      }
    } catch {
      sock.terminate();
    }
  }
}

function parseBodyObject(deps: BuzzRouteDeps): Record<string, unknown> | undefined {
  const { res, ctx, route, raw, deny } = deps;
  try {
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : undefined;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      deny(res, ctx, route, 400, 'invalid_json');
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch {
    deny(res, ctx, route, 400, 'invalid_json');
    return undefined;
  }
}

function validateContent(deps: BuzzRouteDeps, body: Record<string, unknown>): string | undefined {
  const { res, ctx, route, deny } = deps;
  if (typeof body.content !== 'string' || body.content.trim().length === 0) {
    deny(res, ctx, route, 400, 'invalid_content');
    return undefined;
  }
  if (Buffer.byteLength(body.content, 'utf8') > MAX_CONTENT_BYTES) {
    deny(res, ctx, route, 400, 'content_too_large', { maxBytes: MAX_CONTENT_BYTES });
    return undefined;
  }
  return body.content;
}

function validateHop(deps: BuzzRouteDeps, body: Record<string, unknown>): number | undefined {
  const { res, ctx, route, maxA2aHops, deny } = deps;
  const hopLimit = maxA2aHops ?? DEFAULT_MAX_A2A_HOPS;
  let hop = 1;
  if (body.hop !== undefined) {
    if (!Number.isInteger(body.hop) || (body.hop as number) < 0) {
      deny(res, ctx, route, 400, 'invalid_hop');
      return undefined;
    }
    hop = body.hop as number;
  }
  if (hop > hopLimit) {
    deny(res, ctx, route, 429, 'a2a_hop_cap_exceeded', { maxHops: hopLimit });
    return undefined;
  }
  return hop;
}

async function resolveEgressIdentity(
  deps: BuzzRouteDeps,
): Promise<{ wsUrl: string; addresses: Address[]; buzzExchange: BuzzExchange; agentPubkey: string } | undefined> {
  const { res, ctx, route, buzzExchange, allowHttpSystems, deny } = deps;
  const wsUrl = deriveRelayWsUrl(route.upstream, allowHttpSystems);
  if (!wsUrl) {
    deny(res, ctx, route, 400, 'invalid_upstream');
    return undefined;
  }
  if (!buzzExchange) {
    deny(res, ctx, route, 503, 'buzz_exchange_unavailable');
    return undefined;
  }
  let agentPubkey: string | undefined;
  try {
    agentPubkey = await buzzExchange.pubkey(ctx.run.agentId);
  } catch (err) {
    console.error(`[gatekeeper-egress:buzz] pubkey lookup failed for ${ctx.run.agentId}: ${err instanceof Error ? err.message : String(err)}`);
    deny(res, ctx, route, 503, 'buzz_exchange_error');
    return undefined;
  }
  if (!agentPubkey) {
    deny(res, ctx, route, 412, 'buzz_identity_unbound');
    return undefined;
  }
  let addresses: Address[];
  try {
    addresses = await deps.addressesOf(new URL(route.upstream!));
  } catch (err) {
    if (err instanceof AddressRefusedError) throw err;
    deny(res, ctx, route, 502, 'relay_unreachable');
    return undefined;
  }
  return { wsUrl, addresses, buzzExchange, agentPubkey };
}

async function handleBuzzPublish(deps: BuzzRouteDeps, body: Record<string, unknown>): Promise<void> {
  const { res, ctx, route, deny, ledger, send } = deps;

  const groupId = typeof body.groupId === 'string' ? body.groupId : '';
  if (!GROUP_ID.test(groupId)) {
    return deny(res, ctx, route, 400, 'invalid_group_id');
  }

  const content = validateContent(deps, body);
  if (content === undefined) return;

  const identity = await resolveEgressIdentity(deps);
  if (!identity) return;
  const { wsUrl, addresses, buzzExchange, agentPubkey } = identity;

  if (body.pubkey !== undefined) {
    const requested = normalizeBuzzPubkey(body.pubkey);
    if (!requested) {
      return deny(res, ctx, route, 400, 'invalid_pubkey');
    }
    if (requested !== agentPubkey) {
      return deny(res, ctx, route, 403, 'pubkey_spoof_denied');
    }
  }

  const hop = validateHop(deps, body);
  if (hop === undefined) return;

  let threadId: string | undefined;
  if (body.threadId !== undefined) {
    if (typeof body.threadId !== 'string' || body.threadId.trim().length === 0 || body.threadId.length > 256) {
      return deny(res, ctx, route, 400, 'invalid_thread_id');
    }
    threadId = body.threadId.trim();
  }

  let replyTo: string | undefined;
  if (body.replyTo !== undefined) {
    if (typeof body.replyTo !== 'string' || body.replyTo.trim().length === 0 || body.replyTo.length > 256) {
      return deny(res, ctx, route, 400, 'invalid_reply_to');
    }
    replyTo = body.replyTo.trim();
  }

  let taskRef: string | undefined;
  if (body.taskRef !== undefined) {
    if (typeof body.taskRef !== 'string' || body.taskRef.trim().length === 0 || body.taskRef.length > 256) {
      return deny(res, ctx, route, 400, 'invalid_task_ref');
    }
    taskRef = body.taskRef.trim();
  }

  // RT3: the same post sent again with the same time is the same event, with the same id, which a relay keeps once.
  const now = Math.floor(Date.now() / 1000);
  let createdAt = now;
  if (body.createdAt !== undefined) {
    if (!Number.isInteger(body.createdAt) || Math.abs((body.createdAt as number) - now) > CREATED_AT_WINDOW_S) {
      return deny(res, ctx, route, 400, 'invalid_created_at');
    }
    createdAt = body.createdAt as number;
  }

  const mentionHexes: string[] = [];
  if (body.mentions !== undefined) {
    if (!Array.isArray(body.mentions) || body.mentions.length > 32) {
      return deny(res, ctx, route, 400, 'invalid_mentions');
    }
    const seenMentions = new Set<string>();
    for (const m of body.mentions) {
      const hex = normalizeBuzzPubkey(m);
      if (!hex) {
        return deny(res, ctx, route, 400, 'invalid_mention_pubkey');
      }
      if (!seenMentions.has(hex)) {
        seenMentions.add(hex);
        mentionHexes.push(hex);
      }
    }
  }

  const replyTags: string[][] = [];
  if (threadId) replyTags.push(['e', threadId, '', 'root']);
  if (replyTo && replyTo !== threadId) replyTags.push(['e', replyTo, '', 'reply']);

  const tags: string[][] = [
    ['h', groupId],
    ...replyTags,
    ...mentionHexes.map((p) => ['p', p]),
    buildA2ATag({ version: 'v1', senderKind: 'agent', hop, ...(taskRef ? { taskRef } : {}) }),
  ];

  let signed: NostrEvent;
  try {
    signed = await buzzExchange.sign(ctx.run.agentId, {
      kind: 9,
      created_at: createdAt,
      tags,
      content,
    });
  } catch (err) {
    console.error(`[gatekeeper-egress:buzz] sign failed for ${ctx.run.agentId}: ${err instanceof Error ? err.message : String(err)}`);
    return deny(res, ctx, route, 502, 'buzz_sign_failed');
  }

  const result = await runBuzzRelaySession(wsUrl, addresses, ctx.run.agentId, buzzExchange, (s) => s.sendEvent(signed));
  if (!result.ok) {
    void ledger(ctx, route, {
      type: 'action',
      action: result.error === 'relay_rejected' ? 'EGRESS_BUZZ_REJECTED' : 'EGRESS_BUZZ_FAILED',
      payloadSha256: payloadHash({ groupId, id: signed.id, hop }),
    });
    return send(res, 502, { error: result.error, message: result.message });
  }

  void ledger(ctx, route, {
    type: 'action',
    action: 'EGRESS_BUZZ_PUBLISH',
    payloadSha256: payloadHash({ groupId, id: signed.id, hop }),
  });
  return send(res, 200, { ok: true, id: signed.id, pubkey: signed.pubkey, groupId, hop });
}

type DmDeliveryOutcome =
  | { ok: true; channelId: string; created: boolean; signed: NostrEvent }
  | { ok: false; stage: 'sign'; message: string }
  | {
      ok: false;
      stage: 'relay';
      ledgerAction: 'EGRESS_BUZZ_REJECTED' | 'EGRESS_BUZZ_FAILED';
      reason: RelayFailureError | 'invalid_dm_response';
      message: string;
      channelId?: string;
      evId: string;
    };

async function handleBuzzDm(deps: BuzzRouteDeps, body: Record<string, unknown>): Promise<void> {
  const { res, ctx, route, control, runToken, dmChannels, secretValues, deny, ledger, send } = deps;

  // AC 5: runs never target DMs by pubkey/npub or raw channel/group id.
  if (body.pubkey !== undefined || body.npub !== undefined || body.channelId !== undefined || body.groupId !== undefined) {
    return deny(res, ctx, route, 403, 'recipient_not_allowed');
  }
  let to: string | undefined;
  if (body.to !== undefined && body.to !== null) {
    if (typeof body.to !== 'string') {
      return deny(res, ctx, route, 403, 'recipient_not_allowed');
    }
    const trimmed = body.to.trim();
    if (trimmed) {
      if (normalizeBuzzPubkey(trimmed)) {
        return deny(res, ctx, route, 403, 'recipient_not_allowed');
      }
      to = trimmed;
    }
  }

  const rawContent = validateContent(deps, body);
  if (rawContent === undefined) return;
  const content = secretValues ? redactSecrets(rawContent, secretValues) : rawContent;

  const hop = validateHop(deps, body);
  if (hop === undefined) return;

  const identity = await resolveEgressIdentity(deps);
  if (!identity) return;
  const { wsUrl, addresses, buzzExchange } = identity;

  if (!control?.buzzDmTarget || !runToken) {
    return deny(res, ctx, route, 502, 'buzz_dm_failed');
  }
  const target = await control.buzzDmTarget({
    runId: ctx.run.runId,
    runToken,
    ...(to ? { to } : {}),
  });
  if (!target.ok) {
    if (target.status === 403) return deny(res, ctx, route, 403, 'recipient_not_allowed');
    if (target.status === 400 && target.error === 'buzz_not_linked') return deny(res, ctx, route, 400, 'buzz_not_linked');
    const status = target.status >= 400 && target.status < 500 ? target.status : 502;
    return deny(res, ctx, route, status, target.error || 'buzz_dm_failed');
  }

  const recipientPubkey = normalizeBuzzPubkey(target.pubkey);
  if (!recipientPubkey) {
    return deny(res, ctx, route, 502, 'buzz_dm_failed');
  }

  const cacheKey = `${wsUrl}::${ctx.run.agentId}::${recipientPubkey}`;
  const outcome = await runBuzzRelaySession<DmDeliveryOutcome>(wsUrl, addresses, ctx.run.agentId, buzzExchange, async (session) => {
    let channelId = dmChannels?.get(cacheKey);
    let created = false;
    if (!channelId) {
      let openEv: NostrEvent;
      try {
        openEv = await buzzExchange.sign(ctx.run.agentId, {
          kind: 41010,
          created_at: Math.floor(Date.now() / 1000),
          tags: [
            ['p', recipientPubkey],
            ['client', randomUUID()],
          ],
          content: '',
        });
      } catch (err) {
        return { ok: false, stage: 'sign', message: err instanceof Error ? err.message : String(err) };
      }
      const openRes = await session.sendEvent(openEv);
      if (!openRes.ok) {
        return {
          ok: false,
          stage: 'relay',
          ledgerAction: openRes.error === 'relay_rejected' ? 'EGRESS_BUZZ_REJECTED' : 'EGRESS_BUZZ_FAILED',
          reason: openRes.error,
          message: openRes.message,
          evId: openEv.id,
        };
      }
      const parsed = parseDmChannelResponse(openRes.message);
      if (!parsed) {
        return {
          ok: false,
          stage: 'relay',
          ledgerAction: 'EGRESS_BUZZ_FAILED',
          reason: 'invalid_dm_response',
          message: 'relay did not return a valid channel_id for kind:41010',
          evId: openEv.id,
        };
      }
      channelId = parsed.channelId;
      created = parsed.created;
      dmChannels?.set(cacheKey, channelId);
    }

    let msgEv: NostrEvent;
    try {
      msgEv = await buzzExchange.sign(ctx.run.agentId, {
        kind: 9,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['h', channelId],
          ['p', recipientPubkey],
          buildA2ATag({ version: 'v1', senderKind: 'agent', hop }),
        ],
        content,
      });
    } catch (err) {
      return { ok: false, stage: 'sign', message: err instanceof Error ? err.message : String(err) };
    }

    const msgRes = await session.sendEvent(msgEv);
    if (!msgRes.ok) {
      dmChannels?.delete(cacheKey);
      return {
        ok: false,
        stage: 'relay',
        ledgerAction: msgRes.error === 'relay_rejected' ? 'EGRESS_BUZZ_REJECTED' : 'EGRESS_BUZZ_FAILED',
        reason: msgRes.error,
        message: msgRes.message,
        channelId,
        evId: msgEv.id,
      };
    }
    return { ok: true, channelId, created, signed: msgEv };
  });

  if (!outcome.ok) {
    if (outcome.stage === 'sign') {
      console.error(`[gatekeeper-egress:buzz] DM sign failed for ${ctx.run.agentId}: ${outcome.message}`);
      return deny(res, ctx, route, 502, 'buzz_sign_failed');
    }
    void ledger(ctx, route, {
      type: 'action',
      action: outcome.ledgerAction,
      surface: 'buzz',
      payloadSha256: payloadHash({ ...(outcome.channelId ? { groupId: outcome.channelId } : {}), recipientPubkey, id: outcome.evId, hop }),
    });
    return send(res, 502, { error: 'buzz_dm_failed', reason: outcome.reason, message: outcome.message });
  }

  void ledger(ctx, route, {
    type: 'action',
    action: 'EGRESS_BUZZ_PUBLISH',
    surface: 'buzz',
    payloadSha256: payloadHash({ groupId: outcome.channelId, recipientPubkey, id: outcome.signed.id, hop }),
  });
  return send(res, 200, {
    ok: true,
    delivered: 'buzz',
    channelId: outcome.channelId,
    eventId: outcome.signed.id,
    pubkey: outcome.signed.pubkey,
    recipientPubkey,
    created: outcome.created,
    hop,
  });
}

/** Handles `POST /<buzz-route>/publish` and `POST /<buzz-route>/dm` for hosted agents. */
export async function handleBuzzRoute(deps: BuzzRouteDeps): Promise<void> {
  const { req, res, rest, send } = deps;
  const path = rest.split('?')[0];
  if (path !== '/publish' && path !== '/dm') {
    return send(res, 404, { error: 'unknown_endpoint' });
  }
  if (req.method !== 'POST') {
    return send(res, 405, { error: 'method_not_allowed' });
  }
  const body = parseBodyObject(deps);
  if (!body) return;
  if (path === '/dm') return await handleBuzzDm(deps, body);
  return await handleBuzzPublish(deps, body);
}

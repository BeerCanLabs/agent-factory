/**
 * Gatekeeper-egress `kind: 'buzz'` route handler (GAP-304 / TSK-388, E1/E3/E7/E10/S1).
 *
 * Agents never hold a Buzz `nsec` (S1) and never open raw WebSocket tunnels to the relay host (E1).
 * Instead, a run granted the `buzz` route sends `POST /buzz/publish` with `{ groupId, content, ... }`;
 * the egress binds the pubkey to the caller's hosted agent identity (refusing spoofs with 403),
 * enforces the A2A hop ceiling, signs the NIP-29 `kind: 9` event and NIP-42 `AUTH` via the
 * control-plane Buzz exchange, publishes to the relay over WebSocket, and records a metadata-only
 * E3 ledger row (zero message content, zero secrets).
 */
import type http from 'node:http';
import { WebSocket } from 'ws';
import { normalizeBuzzPubkey } from '@beercanlabs/factory-bouncer';
import { DEFAULT_MAX_A2A_HOPS, buildA2ATag } from '@beercanlabs/factory-contract';
import { payloadHash } from '@beercanlabs/factory-ledger';
import type { BuzzExchange, NostrEvent } from '../buzz-exchange.js';
import type { Route, RunContext } from './gatekeeper-egress.js';

const GROUP_ID = /^[\w.'-]{1,128}$/;
const MAX_CONTENT_BYTES = 64 * 1024;
const RELAY_TIMEOUT_MS = 10_000;
const AUTH_GRACE_MS = 150;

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
  deny: (res: http.ServerResponse, ctx: RunContext, route: Route, status: number, reason: string, extra?: Record<string, unknown>) => void;
  ledger: (ctx: RunContext, route: Route, event: Record<string, unknown>) => Promise<boolean>;
  send: (res: http.ServerResponse, status: number, body: unknown) => void;
};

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

type RelayPublishResult =
  | { ok: true }
  | { ok: false; error: 'relay_rejected' | 'relay_unreachable' | 'relay_timeout'; message: string };

async function publishToRelay(
  wsUrl: string,
  agentId: string,
  signed: NostrEvent,
  exchange: BuzzExchange,
): Promise<RelayPublishResult> {
  return new Promise<RelayPublishResult>((resolve) => {
    const sock = new WebSocket(wsUrl, { handshakeTimeout: RELAY_TIMEOUT_MS });
    let settled = false;
    let authSeen = false;
    let authInFlight = false;
    let pendingAuthId: string | undefined;
    let eventSent = false;
    let authGrace: NodeJS.Timeout | undefined;

    const finish = (result: RelayPublishResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (authGrace) clearTimeout(authGrace);
      try {
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
          sock.close();
        }
      } catch {
        sock.terminate();
      }
      resolve(result);
    };

    const timeout = setTimeout(() => {
      sock.terminate();
      finish({ ok: false, error: 'relay_timeout', message: 'relay did not acknowledge event within 10s' });
    }, RELAY_TIMEOUT_MS);
    timeout.unref?.();

    const sendEvent = () => {
      if (settled || eventSent || sock.readyState !== WebSocket.OPEN) return;
      eventSent = true;
      sock.send(JSON.stringify(['EVENT', signed]));
    };

    sock.on('open', () => {
      // NIP-42 relays normally send ['AUTH', challenge] right on connect.
      // If none arrives within AUTH_GRACE_MS, treat as an open relay and send EVENT directly.
      authGrace = setTimeout(() => {
        if (!authSeen) sendEvent();
      }, AUTH_GRACE_MS);
      authGrace.unref?.();
    });

    sock.on('message', (data) => {
      if (settled) return;
      let frame: unknown;
      try {
        frame = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!Array.isArray(frame)) return;

      if (frame[0] === 'AUTH' && typeof frame[1] === 'string') {
        authSeen = true;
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
            if (settled || sock.readyState !== WebSocket.OPEN) return;
            pendingAuthId = authEv.id;
            sock.send(JSON.stringify(['AUTH', authEv]));
          })
          .catch((err) => {
            authInFlight = false;
            finish({
              ok: false,
              error: 'relay_rejected',
              message: err instanceof Error ? err.message : 'auth signing failed',
            });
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
            finish({ ok: false, error: 'relay_rejected', message: msg || 'auth rejected by relay' });
            return;
          }
          sendEvent();
          return;
        }
        if (id === signed.id) {
          if (accepted) {
            finish({ ok: true });
          } else if (msg.startsWith('auth-required') && (pendingAuthId || authInFlight)) {
            // AUTH is still in flight; allow sendEvent() on AUTH OK to re-send.
            eventSent = false;
          } else {
            finish({ ok: false, error: 'relay_rejected', message: msg || 'event rejected by relay' });
          }
        }
      }
    });

    sock.on('error', (err) => {
      finish({ ok: false, error: 'relay_unreachable', message: err.message });
    });

    sock.on('close', () => {
      finish({ ok: false, error: 'relay_unreachable', message: 'relay closed connection before acknowledgement' });
    });
  });
}

/** Handles `POST /<buzz-route>/publish` for hosted agents. */
export async function handleBuzzRoute(deps: BuzzRouteDeps): Promise<void> {
  const { req, res, ctx, route, rest, raw, buzzExchange, maxA2aHops, allowHttpSystems, deny, ledger, send } = deps;

  const path = rest.split('?')[0];
  if (path !== '/publish') {
    return send(res, 404, { error: 'unknown_endpoint' });
  }
  if (req.method !== 'POST') {
    return send(res, 405, { error: 'method_not_allowed' });
  }

  let body: Record<string, unknown>;
  try {
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : undefined;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return deny(res, ctx, route, 400, 'invalid_json');
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return deny(res, ctx, route, 400, 'invalid_json');
  }

  const groupId = typeof body.groupId === 'string' ? body.groupId : '';
  if (!GROUP_ID.test(groupId)) {
    return deny(res, ctx, route, 400, 'invalid_group_id');
  }

  if (typeof body.content !== 'string' || body.content.trim().length === 0) {
    return deny(res, ctx, route, 400, 'invalid_content');
  }
  if (Buffer.byteLength(body.content, 'utf8') > MAX_CONTENT_BYTES) {
    return deny(res, ctx, route, 400, 'content_too_large', { maxBytes: MAX_CONTENT_BYTES });
  }

  const wsUrl = deriveRelayWsUrl(route.upstream, allowHttpSystems);
  if (!wsUrl) {
    return deny(res, ctx, route, 400, 'invalid_upstream');
  }

  if (!buzzExchange) {
    return deny(res, ctx, route, 503, 'buzz_exchange_unavailable');
  }

  let agentPubkey: string | undefined;
  try {
    agentPubkey = await buzzExchange.pubkey(ctx.run.agentId);
  } catch (err) {
    console.error(`[gatekeeper-egress:buzz] pubkey lookup failed for ${ctx.run.agentId}: ${err instanceof Error ? err.message : String(err)}`);
    return deny(res, ctx, route, 503, 'buzz_exchange_error');
  }
  if (!agentPubkey) {
    return deny(res, ctx, route, 412, 'buzz_identity_unbound');
  }

  if (body.pubkey !== undefined) {
    const requested = normalizeBuzzPubkey(body.pubkey);
    if (!requested) {
      return deny(res, ctx, route, 400, 'invalid_pubkey');
    }
    if (requested !== agentPubkey) {
      return deny(res, ctx, route, 403, 'pubkey_spoof_denied');
    }
  }

  const hopLimit = maxA2aHops ?? DEFAULT_MAX_A2A_HOPS;
  let hop = 1;
  if (body.hop !== undefined) {
    if (!Number.isInteger(body.hop) || (body.hop as number) < 0) {
      return deny(res, ctx, route, 400, 'invalid_hop');
    }
    hop = body.hop as number;
  }
  if (hop > hopLimit) {
    return deny(res, ctx, route, 429, 'a2a_hop_cap_exceeded', { maxHops: hopLimit });
  }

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
      created_at: Math.floor(Date.now() / 1000),
      tags,
      content: body.content,
    });
  } catch (err) {
    console.error(`[gatekeeper-egress:buzz] sign failed for ${ctx.run.agentId}: ${err instanceof Error ? err.message : String(err)}`);
    return deny(res, ctx, route, 502, 'buzz_sign_failed');
  }

  const result = await publishToRelay(wsUrl, ctx.run.agentId, signed, buzzExchange);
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

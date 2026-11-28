import crypto from 'node:crypto';
import { bindSecrets, type SecretProvider } from '@beercanlabs/factory-secrets-bind';
import type { Presence, WakeOrHandoffResult } from './index.js';
import {
  UnauthorizedCallerError,
  WakeRefusedError,
  unauthorizedCallerText,
  wakeFailure,
  wakeRefusedText,
} from './wake.js';

export const SLACK_PROVIDER = 'slack';
const MAX_REQUESTER_FIELD = 128;
const DEFAULT_MAX_SKEW_SECONDS = 300;
const MAX_DEDUPE_ENTRIES = 2000;
const SLACK_POST_MESSAGE_TIMEOUT_MS = 5_000;
const SLACK_POST_MESSAGE_URL = 'https://slack.com/api/chat.postMessage';

/**
 * Shared wake-path contract stub matching #619 (PR #650).
 * When #619 lands on main, replace these types and `createSlackWakePathStub`
 * with imports from `./wake.js` (`WakeRequester`, `WakePath`, `createWakePath`).
 */
export type WakeRequester = { provider: string; id: string };

export type WakePath = {
  wake(agentId: string, msg: unknown, requester?: WakeRequester): Promise<WakeOrHandoffResult>;
  handoff(agentId: string, msg: unknown, requester?: WakeRequester): Promise<WakeOrHandoffResult>;
  deliver(
    agentId: string,
    msg: unknown,
    requester: WakeRequester | undefined,
    state: { asleep: boolean },
  ): Promise<WakeOrHandoffResult>;
};

/** Build the verified Slack requester attested by the head. Never read from message text. */
export function slackRequester(userId: unknown): WakeRequester | undefined {
  if (typeof userId !== 'string' || !userId) return undefined;
  if (userId.length > MAX_REQUESTER_FIELD) {
    throw new TypeError(`wake requester id must be at most ${MAX_REQUESTER_FIELD} characters`);
  }
  return { provider: SLACK_PROVIDER, id: userId };
}

/** Stub of #619's `createWakePath` targeting the existing control-plane `/wake` and `/conversation` routes. */
export function createSlackWakePathStub(opts: {
  factoryUrl: string;
  token?: string;
  fetch?: typeof fetch;
}): WakePath {
  const base = opts.factoryUrl.replace(/\/$/, '');
  const doFetch = opts.fetch ?? fetch;
  const encodeBody = (msg: unknown, requester?: WakeRequester) =>
    JSON.stringify({
      input: msg,
      ...(requester ? { requestedBy: { provider: requester.provider, id: requester.id } } : {}),
    });
  const post = (agentId: string, route: 'wake' | 'conversation', body: string) =>
    doFetch(`${base}/api/v1/agents/${encodeURIComponent(agentId)}/${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      body,
    });
  const path: WakePath = {
    async wake(agentId, msg, requester) {
      const res = await post(agentId, 'wake', encodeBody(msg, requester));
      if (!res.ok) throw wakeFailure(res.status, await res.text().catch(() => ''));
      const body = (await res.json().catch(() => ({}))) as { runId?: unknown };
      return typeof body.runId === 'string' && body.runId ? { runId: body.runId, woke: true } : undefined;
    },
    async handoff(agentId, msg, requester) {
      const res = await post(agentId, 'conversation', encodeBody(msg ?? {}, requester));
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as { runId?: unknown; woke?: unknown };
        return typeof body.runId === 'string' && body.runId ? { runId: body.runId, woke: body.woke === true } : undefined;
      }
      const failure = wakeFailure(res.status, await res.text().catch(() => ''), 'handoff');
      if (failure instanceof WakeRefusedError || failure instanceof UnauthorizedCallerError) throw failure;
      console.error(`[gatekeeper-ingress:slack] handoff ${agentId} ${res.status}`);
    },
    deliver: (agentId, msg, requester, state) =>
      state.asleep ? path.wake(agentId, msg, requester) : path.handoff(agentId, msg, requester),
  };
  return path;
}

export type SlackSignatureCheck = { ok: true } | { ok: false; reason: string };

/**
 * Verify Slack Events API v0 HMAC-SHA256 signature and timestamp replay window.
 * Fails closed on empty secret, missing/malformed headers, or stale timestamps (>5 min default).
 */
export function verifySlackSignature(opts: {
  signingSecret: string;
  rawBody: string;
  timestampHeader?: string;
  signatureHeader?: string;
  nowSeconds?: number;
  maxSkewSeconds?: number;
}): SlackSignatureCheck {
  if (!opts.signingSecret) return { ok: false, reason: 'missing_signing_secret' };
  const tsRaw = opts.timestampHeader?.trim();
  const sigRaw = opts.signatureHeader?.trim();
  if (!tsRaw || !sigRaw) return { ok: false, reason: 'missing_headers' };
  if (!/^\d+$/.test(tsRaw)) return { ok: false, reason: 'invalid_timestamp' };

  const ts = Number.parseInt(tsRaw, 10);
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxSkew = opts.maxSkewSeconds ?? DEFAULT_MAX_SKEW_SECONDS;
  if (!Number.isSafeInteger(ts) || Math.abs(now - ts) > maxSkew) {
    return { ok: false, reason: 'timestamp_out_of_window' };
  }
  if (!sigRaw.startsWith('v0=')) return { ok: false, reason: 'invalid_signature_format' };

  const expected = `v0=${crypto.createHmac('sha256', opts.signingSecret).update(`v0:${tsRaw}:${opts.rawBody}`).digest('hex')}`;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(sigRaw, 'utf8');
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true };
}

export type SlackSurface = {
  agentId: string;
  name?: string;
  /** Secret name in Keymaster / secrets-bind holding the Slack App Signing Secret (S1). */
  signingSecretRef: string;
  /** Optional secret name holding the Slack Bot OAuth Token (`xoxb-...`) for refusal notices (S1). */
  botTokenRef?: string;
  initialPresence?: Presence;
};

export type SlackConversation = {
  agentId: string;
  provider: typeof SLACK_PROVIDER;
  channelId: string;
  messageId: string;
  threadTs?: string;
  content: string;
  authorId: string;
  direct: boolean;
};

export type SlackReplySender = (opts: {
  botToken: string;
  channelId: string;
  text: string;
  threadTs?: string;
}) => Promise<void>;

export type SlackHttpResponse = {
  status: number;
  body: Record<string, unknown>;
};

export type SlackHttpAdapter = {
  handleSignedRequest(opts: {
    agentId: string;
    rawBody: string;
    headers: Record<string, string | string[] | undefined>;
  }): Promise<SlackHttpResponse>;
  onAgentIdle(agentId: string): Promise<void>;
  onAgentStarting(agentId: string): Promise<void>;
  onAgentWorking(agentId: string): Promise<void>;
};

export type SlackAdapter = SlackHttpAdapter & {
  reconcile(surfaces: SlackSurface[]): Promise<void>;
  presence(agentId: string): Presence;
  configuredAgents(): string[];
};

type SlackAgentState = {
  name: string;
  signingSecret: string;
  botToken?: string;
  presence: Presence;
};

type SlackEventPayload = {
  type?: unknown;
  challenge?: unknown;
  event_id?: unknown;
  event?: {
    type?: unknown;
    subtype?: unknown;
    bot_id?: unknown;
    user?: unknown;
    channel?: unknown;
    channel_type?: unknown;
    ts?: unknown;
    thread_ts?: unknown;
    text?: unknown;
  };
};

function firstHeader(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

async function defaultPostReply(opts: {
  botToken: string;
  channelId: string;
  text: string;
  threadTs?: string;
}): Promise<void> {
  const res = await fetch(SLACK_POST_MESSAGE_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Authorization: `Bearer ${opts.botToken}`,
    },
    body: JSON.stringify({
      channel: opts.channelId,
      text: opts.text,
      ...(opts.threadTs ? { thread_ts: opts.threadTs } : {}),
    }),
    signal: AbortSignal.timeout(SLACK_POST_MESSAGE_TIMEOUT_MS),
  });
  if (!res.ok) {
    console.error(`[gatekeeper-ingress:slack] chat.postMessage HTTP ${res.status}`);
  }
}

/**
 * Thin Slack engagement head on the shared factory wake path.
 * Verifies Slack Events API signatures, maps verified Slack user ids to
 * `requestedBy: { provider: 'slack', id }`, and delegates wake/handoff to `WakePath`.
 */
export function createSlackAdapter(opts: {
  wakePath: WakePath;
  providers: SecretProvider[];
  postReply?: SlackReplySender;
  nowSeconds?: () => number;
  maxSkewSeconds?: number;
}): SlackAdapter {
  const agents = new Map<string, SlackAgentState>();
  const postReply = opts.postReply ?? defaultPostReply;
  const dedupeTtlSeconds = Math.max(opts.maxSkewSeconds ?? DEFAULT_MAX_SKEW_SECONDS, DEFAULT_MAX_SKEW_SECONDS);
  // Maps dedupe key (`ev:<agentId>:<event_id>` or `msg:<agentId>:<channel>:<ts>`) -> expiry epoch seconds.
  const seenEvents = new Map<string, number>();

  const pruneSeen = (nowSec: number) => {
    for (const [key, expiresAt] of seenEvents) {
      if (expiresAt <= nowSec) seenEvents.delete(key);
      else break;
    }
    while (seenEvents.size > MAX_DEDUPE_ENTRIES) {
      const oldest = seenEvents.keys().next().value;
      if (oldest === undefined) break;
      seenEvents.delete(oldest);
    }
  };

  return {
    async reconcile(surfaces) {
      const desired = new Set(surfaces.map((s) => s.agentId));
      for (const agentId of [...agents.keys()]) {
        if (!desired.has(agentId)) agents.delete(agentId);
      }
      for (const surface of surfaces) {
        const boundSigning = await bindSecrets([surface.signingSecretRef], opts.providers);
        if (!boundSigning.ok || !boundSigning.env[surface.signingSecretRef]) {
          console.warn(`[gatekeeper-ingress:slack] signing secret ${surface.signingSecretRef} unbound for ${surface.agentId}`);
          agents.delete(surface.agentId);
          continue;
        }
        let botToken: string | undefined;
        if (surface.botTokenRef) {
          const boundBot = await bindSecrets([surface.botTokenRef], opts.providers);
          if (boundBot.ok && boundBot.env[surface.botTokenRef]) {
            botToken = boundBot.env[surface.botTokenRef];
          }
        }
        const existing = agents.get(surface.agentId);
        agents.set(surface.agentId, {
          name: surface.name || surface.agentId,
          signingSecret: boundSigning.env[surface.signingSecretRef],
          botToken,
          presence: existing?.presence ?? surface.initialPresence ?? 'offline',
        });
      }
    },

    presence(agentId) {
      return agents.get(agentId)?.presence ?? 'offline';
    },

    configuredAgents() {
      return [...agents.keys()];
    },

    async onAgentIdle(agentId) {
      const state = agents.get(agentId);
      if (state) state.presence = 'offline';
    },

    async onAgentStarting(agentId) {
      const state = agents.get(agentId);
      if (!state || state.presence === 'available') return;
      state.presence = 'starting';
    },

    async onAgentWorking(agentId) {
      const state = agents.get(agentId);
      if (state) state.presence = 'available';
    },

    async handleSignedRequest({ agentId, rawBody, headers }) {
      const state = agents.get(agentId);
      if (!state) {
        return { status: 503, body: { error: 'slack_not_configured' } };
      }

      const check = verifySlackSignature({
        signingSecret: state.signingSecret,
        rawBody,
        timestampHeader: firstHeader(headers, 'x-slack-request-timestamp'),
        signatureHeader: firstHeader(headers, 'x-slack-signature'),
        nowSeconds: opts.nowSeconds?.(),
        maxSkewSeconds: opts.maxSkewSeconds,
      });
      if (!check.ok) {
        return { status: 401, body: { error: 'invalid_signature', reason: check.reason } };
      }

      let payload: SlackEventPayload;
      try {
        payload = JSON.parse(rawBody || '{}') as SlackEventPayload;
      } catch {
        return { status: 400, body: { error: 'invalid_json' } };
      }

      if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
        return { status: 200, body: { challenge: payload.challenge } };
      }

      if (payload.type !== 'event_callback' || !payload.event || typeof payload.event !== 'object') {
        return { status: 200, body: { ok: true, ignored: true } };
      }

      const ev = payload.event;
      const isMention = ev.type === 'app_mention';
      const isDirectMessage = ev.type === 'message' && ev.channel_type === 'im';
      if ((!isMention && !isDirectMessage) || ev.bot_id || ev.subtype) {
        return { status: 200, body: { ok: true, ignored: true } };
      }
      if (
        typeof ev.user !== 'string' ||
        !ev.user ||
        typeof ev.channel !== 'string' ||
        !ev.channel ||
        typeof ev.ts !== 'string' ||
        !ev.ts ||
        typeof ev.text !== 'string'
      ) {
        return { status: 200, body: { ok: true, ignored: true } };
      }

      let requester: WakeRequester | undefined;
      try {
        requester = slackRequester(ev.user);
      } catch {
        return { status: 400, body: { error: 'invalid_requester' } };
      }
      const threadTs = typeof ev.thread_ts === 'string' && ev.thread_ts ? ev.thread_ts : ev.ts;
      const msg: SlackConversation = {
        agentId,
        provider: SLACK_PROVIDER,
        channelId: ev.channel,
        messageId: ev.ts,
        threadTs,
        content: ev.text,
        authorId: ev.user,
        direct: isDirectMessage,
      };

      const nowSec = opts.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
      pruneSeen(nowSec);
      const dedupeKeys: string[] = [`msg:${agentId}:${ev.channel}:${ev.ts}`];
      if (typeof payload.event_id === 'string' && payload.event_id) {
        dedupeKeys.push(`ev:${agentId}:${payload.event_id}`);
      }
      if (dedupeKeys.some((k) => (seenEvents.get(k) ?? 0) > nowSec)) {
        return { status: 200, body: { ok: true, duplicate: true } };
      }
      const expiresAt = nowSec + dedupeTtlSeconds;
      for (const k of dedupeKeys) seenEvents.set(k, expiresAt);
      pruneSeen(nowSec);

      const asleep = state.presence === 'offline';
      if (asleep) state.presence = 'starting';

      try {
        const out = await opts.wakePath.deliver(agentId, msg, requester, { asleep });
        return {
          status: 200,
          body: {
            ok: true,
            action: asleep ? 'woke' : 'handoff',
            ...(out && typeof out.runId === 'string' && out.runId ? { runId: out.runId } : {}),
          },
        };
      } catch (err) {
        if (asleep && state.presence === 'starting') state.presence = 'offline';
        if (err instanceof UnauthorizedCallerError) {
          if (state.botToken) {
            await postReply({
              botToken: state.botToken,
              channelId: ev.channel,
              text: unauthorizedCallerText(state.name),
              threadTs,
            }).catch(() => {});
          }
          return { status: 200, body: { ok: false, refused: 'unauthorized_caller' } };
        }
        if (err instanceof WakeRefusedError) {
          if (state.botToken) {
            await postReply({
              botToken: state.botToken,
              channelId: ev.channel,
              text: wakeRefusedText(state.name, err.window, err.kind),
              threadTs,
            }).catch(() => {});
          }
          return { status: 200, body: { ok: false, refused: 'budget_exceeded', window: err.window } };
        }
        // Retryable delivery failure: evict dedupe keys so Slack's retry can succeed.
        for (const k of dedupeKeys) seenEvents.delete(k);
        console.error(`[gatekeeper-ingress:slack] deliver ${agentId} failed: ${err instanceof Error ? err.message : String(err)}`);
        return { status: 502, body: { error: 'wake_failed' } };
      }
    },
  };
}

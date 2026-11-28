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

export const GITHUB_PROVIDER = 'github';
const MAX_REQUESTER_FIELD = 128;
const DEFAULT_DEDUPE_TTL_SECONDS = 3600;
const DEFAULT_MAX_DEDUPE_ENTRIES = 2000;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DELIVERY_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const GITHUB_EVENT_PATTERN = /^[a-z_]{1,64}$/;
const SHA256_SIG_PATTERN = /^sha256=[0-9a-f]{64}$/i;
const REQUESTER_DISALLOWED_CHARS = /[\s\u0000-\u001F\u007F]/;
const SDLC_PLAN_LABEL = 'sdlc:plan';
const SDLC_APPROVAL_CMD = /^\s*\/(approve|reject)\b/i;

/**
 * Shared wake-path contract stub matching #619 (PR #650).
 * When #619 lands on main, replace these types and `createGithubIssuesWakePathStub`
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

/**
 * Build the verified GitHub requester attested by the webhook signature (`payload.sender.login`).
 * Never read from issue titles or comment bodies. Normalized to lowercase to match GitHub's
 * case-insensitive usernames and Bouncer identity-link lookups.
 */
export function githubRequester(login: unknown): WakeRequester | undefined {
  if (typeof login !== 'string') return undefined;
  const trimmed = login.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_REQUESTER_FIELD || REQUESTER_DISALLOWED_CHARS.test(trimmed)) {
    throw new TypeError(`wake requester id must be at most ${MAX_REQUESTER_FIELD} non-whitespace characters`);
  }
  return { provider: GITHUB_PROVIDER, id: trimmed.toLowerCase() };
}

/** Stub of #619's `createWakePath` targeting the existing control-plane `/wake` and `/conversation` routes. */
export function createGithubIssuesWakePathStub(opts: {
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
      console.error(`[gatekeeper-ingress:github-issues] handoff ${agentId} ${res.status}`);
    },
    deliver: (agentId, msg, requester, state) =>
      state.asleep ? path.wake(agentId, msg, requester) : path.handoff(agentId, msg, requester),
  };
  return path;
}

export type GithubSignatureCheck = { ok: true } | { ok: false; reason: string };

/**
 * Constant-time verification of GitHub's `X-Hub-Signature-256` (`sha256=<hex>`) header.
 * Fails closed on empty secret, missing/malformed signature, or digest mismatch.
 */
export function verifyGithubWebhookSignature(opts: {
  webhookSecret: string;
  rawBody: string;
  signatureHeader?: string;
}): GithubSignatureCheck {
  if (!opts.webhookSecret) return { ok: false, reason: 'missing_signing_secret' };
  const sigRaw = opts.signatureHeader?.trim();
  if (!sigRaw) return { ok: false, reason: 'missing_signature' };
  if (!SHA256_SIG_PATTERN.test(sigRaw)) return { ok: false, reason: 'invalid_signature_format' };

  const expected = `sha256=${crypto.createHmac('sha256', opts.webhookSecret).update(opts.rawBody, 'utf8').digest('hex')}`;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(sigRaw.toLowerCase(), 'utf8');
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true };
}

export type GithubIssuesSurface = {
  agentId: string;
  name?: string;
  /** Secret name in Keymaster / secrets-bind holding the GitHub Webhook Secret (S1). */
  webhookSecretRef: string;
  /** Opt-in list of `owner/repo` repositories bound to this agent for issue conversations. */
  allowedRepos: string[];
  /** Optional self actor logins (e.g. `my-agent[bot]`) to suppress bot loops even if sender.type is absent. */
  selfLogins?: string[];
  initialPresence?: Presence;
};

export type GithubIssuesConversation = {
  agentId: string;
  provider: typeof GITHUB_PROVIDER;
  repo: string;
  issueNumber: number;
  event: 'issues' | 'issue_comment';
  commentId?: number;
  title?: string;
  content: string;
  authorId: string;
  deliveryId: string;
};

export type GithubIssuesHttpResponse = {
  status: number;
  body: Record<string, unknown>;
};

export type GithubIssuesHttpAdapter = {
  handleSignedRequest(opts: {
    agentId: string;
    rawBody: string;
    headers: Record<string, string | string[] | undefined>;
  }): Promise<GithubIssuesHttpResponse>;
  onAgentIdle(agentId: string): Promise<void>;
  onAgentStarting(agentId: string): Promise<void>;
  onAgentWorking(agentId: string): Promise<void>;
};

export type GithubIssuesAdapter = GithubIssuesHttpAdapter & {
  reconcile(surfaces: GithubIssuesSurface[]): Promise<void>;
  presence(agentId: string): Presence;
  configuredAgents(): string[];
};

type GithubIssuesAgentState = {
  name: string;
  webhookSecret: string;
  allowedRepos: Set<string>;
  selfLogins: Set<string>;
  presence: Presence;
};

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const asStr = (v: unknown): string => (typeof v === 'string' ? v : '');
const asPosInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;

function firstHeader(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

function normalizeAllowedRepos(repos: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const r of repos) {
    const trimmed = r.trim();
    if (REPO_PATTERN.test(trimmed)) out.add(trimmed.toLowerCase());
  }
  return out;
}

function hasSdlcPlanLabel(labels: unknown): boolean {
  if (!Array.isArray(labels)) return false;
  return labels.some((l) => asStr(asObj(l).name).toLowerCase() === SDLC_PLAN_LABEL);
}

function isSdlcCommentBody(body: string): boolean {
  return SDLC_APPROVAL_CMD.test(body) || body.includes('<!-- sdlc-triage:') || body.includes('<!-- sdlc-review:');
}

/**
 * Thin GitHub Issues engagement head on the shared factory wake path.
 * Verifies `X-Hub-Signature-256`, deduplicates `X-GitHub-Delivery`, enforces opt-in repo scope,
 * ignores bot loops and SDLC workflow events (which remain on `packages/control-plane/src/github-webhooks.ts`),
 * maps verified GitHub logins to `requestedBy: { provider: 'github', id }`, and delegates wake/handoff to `WakePath`.
 */
export function createGithubIssuesAdapter(opts: {
  wakePath: WakePath;
  providers: SecretProvider[];
  nowSeconds?: () => number;
  dedupeTtlSeconds?: number;
  maxDedupeEntries?: number;
}): GithubIssuesAdapter {
  const agents = new Map<string, GithubIssuesAgentState>();
  const dedupeTtlSeconds = opts.dedupeTtlSeconds ?? DEFAULT_DEDUPE_TTL_SECONDS;
  const maxDedupeEntries = opts.maxDedupeEntries ?? DEFAULT_MAX_DEDUPE_ENTRIES;
  const seenDeliveries = new Map<string, number>();

  const pruneSeen = (nowSec: number) => {
    for (const [key, expiresAt] of seenDeliveries) {
      if (expiresAt <= nowSec) seenDeliveries.delete(key);
      else break;
    }
    while (seenDeliveries.size > maxDedupeEntries) {
      const oldest = seenDeliveries.keys().next().value;
      if (oldest === undefined) break;
      seenDeliveries.delete(oldest);
    }
  };

  return {
    async reconcile(surfaces) {
      const desired = new Set(surfaces.map((s) => s.agentId));
      for (const agentId of [...agents.keys()]) {
        if (!desired.has(agentId)) agents.delete(agentId);
      }
      for (const surface of surfaces) {
        const boundSecret = await bindSecrets([surface.webhookSecretRef], opts.providers);
        if (!boundSecret.ok || !boundSecret.env[surface.webhookSecretRef]) {
          console.warn(
            `[gatekeeper-ingress:github-issues] webhook secret ${surface.webhookSecretRef} unbound for ${surface.agentId}`,
          );
          agents.delete(surface.agentId);
          continue;
        }
        const existing = agents.get(surface.agentId);
        agents.set(surface.agentId, {
          name: surface.name || surface.agentId,
          webhookSecret: boundSecret.env[surface.webhookSecretRef],
          allowedRepos: normalizeAllowedRepos(surface.allowedRepos),
          selfLogins: new Set((surface.selfLogins ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean)),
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
        return { status: 503, body: { error: 'github_issues_not_configured' } };
      }

      const check = verifyGithubWebhookSignature({
        webhookSecret: state.webhookSecret,
        rawBody,
        signatureHeader: firstHeader(headers, 'x-hub-signature-256'),
      });
      if (!check.ok) {
        return { status: 401, body: { error: 'invalid_signature', reason: check.reason } };
      }

      const deliveryId = firstHeader(headers, 'x-github-delivery')?.trim() ?? '';
      if (!DELIVERY_ID_PATTERN.test(deliveryId)) {
        return { status: 400, body: { error: 'invalid_delivery_id' } };
      }

      const eventName = firstHeader(headers, 'x-github-event')?.trim().toLowerCase() ?? '';
      if (!GITHUB_EVENT_PATTERN.test(eventName)) {
        return { status: 400, body: { error: 'invalid_event' } };
      }

      let payload: Obj;
      try {
        const parsed = JSON.parse(rawBody || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { status: 400, body: { error: 'invalid_json' } };
        }
        payload = parsed as Obj;
      } catch {
        return { status: 400, body: { error: 'invalid_json' } };
      }

      if (eventName === 'ping') {
        return { status: 200, body: { ok: true, ignored: true, reason: 'ping' } };
      }

      if (eventName !== 'issues' && eventName !== 'issue_comment') {
        return { status: 200, body: { ok: true, ignored: true, reason: 'unsupported_event' } };
      }

      const repo = asStr(asObj(payload.repository).full_name).trim();
      const repoLower = repo.toLowerCase();
      if (!REPO_PATTERN.test(repo) || !state.allowedRepos.has(repoLower)) {
        return { status: 200, body: { ok: true, ignored: true, reason: 'repo_not_allowed' } };
      }

      const sender = asObj(payload.sender);
      const senderLogin = asStr(sender.login).trim();
      const senderType = asStr(sender.type).trim().toLowerCase();
      if (!senderLogin) {
        return { status: 200, body: { ok: true, ignored: true, reason: 'missing_sender' } };
      }
      const senderLower = senderLogin.toLowerCase();
      if (senderType === 'bot' || senderLower.endsWith('[bot]') || state.selfLogins.has(senderLower)) {
        return { status: 200, body: { ok: true, ignored: true, reason: 'bot_or_self_sender' } };
      }

      const action = asStr(payload.action).trim().toLowerCase();
      const issue = asObj(payload.issue);
      const issueNumber = asPosInt(issue.number);
      if (!issueNumber || issue.pull_request) {
        return { status: 200, body: { ok: true, ignored: true, reason: 'pull_request_ignored' } };
      }

      let msg: GithubIssuesConversation;
      const dedupeKeys: string[] = [`del:${agentId}:${deliveryId}`];

      if (eventName === 'issues') {
        if (action !== 'opened') {
          return { status: 200, body: { ok: true, ignored: true, reason: 'unsupported_action' } };
        }
        if (hasSdlcPlanLabel(issue.labels)) {
          return { status: 200, body: { ok: true, ignored: true, reason: 'sdlc_event' } };
        }
        const title = asStr(issue.title).trim();
        const body = asStr(issue.body).trim();
        const content = title && body ? `${title}\n\n${body}` : title || body;
        if (!content) {
          return { status: 200, body: { ok: true, ignored: true, reason: 'empty_content' } };
        }
        dedupeKeys.push(`issue:${agentId}:${repoLower}:${issueNumber}`);
        msg = {
          agentId,
          provider: GITHUB_PROVIDER,
          repo,
          issueNumber,
          event: 'issues',
          ...(title ? { title } : {}),
          content,
          authorId: senderLower,
          deliveryId,
        };
      } else {
        if (action !== 'created') {
          return { status: 200, body: { ok: true, ignored: true, reason: 'unsupported_action' } };
        }
        const comment = asObj(payload.comment);
        const commentId = asPosInt(comment.id);
        const body = asStr(comment.body);
        if (!commentId || !body.trim()) {
          return { status: 200, body: { ok: true, ignored: true, reason: 'empty_content' } };
        }
        if (isSdlcCommentBody(body)) {
          return { status: 200, body: { ok: true, ignored: true, reason: 'sdlc_event' } };
        }
        dedupeKeys.push(`comment:${agentId}:${repoLower}:${commentId}`);
        msg = {
          agentId,
          provider: GITHUB_PROVIDER,
          repo,
          issueNumber,
          event: 'issue_comment',
          commentId,
          content: body,
          authorId: senderLower,
          deliveryId,
        };
      }

      let requester: WakeRequester | undefined;
      try {
        requester = githubRequester(senderLogin);
      } catch {
        return { status: 400, body: { error: 'invalid_requester' } };
      }

      const nowSec = opts.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
      pruneSeen(nowSec);
      if (dedupeKeys.some((k) => (seenDeliveries.get(k) ?? 0) > nowSec)) {
        return { status: 200, body: { ok: true, duplicate: true } };
      }
      const expiresAt = nowSec + dedupeTtlSeconds;
      for (const k of dedupeKeys) seenDeliveries.set(k, expiresAt);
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
          return {
            status: 403,
            body: {
              ok: false,
              refused: 'unauthorized_caller',
              message: unauthorizedCallerText(state.name),
            },
          };
        }
        if (err instanceof WakeRefusedError) {
          return {
            status: 402,
            body: {
              ok: false,
              refused: 'budget_exceeded',
              window: err.window,
              message: wakeRefusedText(state.name, err.window, err.kind),
            },
          };
        }
        // Retryable delivery failure: evict dedupe keys so redelivery can succeed.
        for (const k of dedupeKeys) seenDeliveries.delete(k);
        console.error(
          `[gatekeeper-ingress:github-issues] deliver ${agentId} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { status: 502, body: { error: 'wake_failed' } };
      }
    },
  };
}

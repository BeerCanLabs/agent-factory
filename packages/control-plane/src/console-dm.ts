/**
 * #781 (AM2, AM5, §6.3.2 S1, §6.10 E3, GAP-345): durable unprompted DMs from an agent run to a user's console conversation.
 *
 *   POST /api/v1/runs/:id/console-dm   { content, to? }  (that run's token) store unread DM, ledger CONSOLE_DM_SENT (no content)
 *   GET  /api/v1/me/unread                                (caller's token)   { total, byAgent } for the reader only
 *
 * DMs survive control-plane restarts on disk (`console-dms.json`), stay unread until the reader opens that agent's
 * conversation (`GET /api/v1/agents/:id/replies`), and are retained for at least 30 days after being read.
 */
import { createHash } from 'node:crypto';
import type http from 'node:http';
import { StateFile, redactSecrets } from '@beercanlabs/factory-ledger';
import { SYSTEM, activeRun } from '@beercanlabs/factory-property-manager';
import { effectiveAgentModels, type AgentPolicy } from '@beercanlabs/factory-gatekeeper/policy';
import { authenticateRun, catalogEntryOf, defaultModelOf, json, readJson, requirePrivilege, resultFootnote, type FactoryState } from './app.js';
import { DmError, resolveDmRecipient } from './dm-surfaces.js';
import { aliasesFor } from './owner-contacts.js';
import { sanitizeOutputWithProvenance } from './provenance.js';

export const CONSOLE_DM_MAX = 32_000;
export const CONSOLE_DM_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type ConsoleDmRecord = {
  agentId: string;
  actor: string;
  runId: string;
  content: string;
  footnote?: string;
  at: string;
  seq: number;
  kind: 'dm';
  unread: boolean;
  readAt?: string;
};

let consoleSeq = 0;

/** Monotonic sequence shared across console replies and console DMs, surviving restarts via loaded floor + wall clock. */
export function nextConsoleSeq(min = 0): number {
  consoleSeq = Math.max(Date.now() * 1000, consoleSeq + 1, min);
  return consoleSeq;
}

export function bumpConsoleSeq(seq: number): void {
  if (Number.isFinite(seq) && seq > consoleSeq) consoleSeq = seq;
}

export class ConsoleDmStore {
  private readonly file?: StateFile<{ version: 1; dms: unknown[] }>;
  private readonly now: () => number;
  private readonly retentionMs: number;
  private items: ConsoleDmRecord[] = [];

  constructor(filePath?: string, opts?: { now?: () => number; retentionMs?: number }) {
    this.now = opts?.now ?? (() => Date.now());
    this.retentionMs = opts?.retentionMs ?? CONSOLE_DM_RETENTION_MS;
    if (!filePath) return;
    this.file = new StateFile(filePath, {
      parse: (raw) => {
        if (!Array.isArray((raw as { dms?: unknown } | null)?.dms)) throw new Error('not a message list');
        return raw as { version: 1; dms: unknown[] };
      },
    });
    this.load(this.file.read()?.dms ?? []);
  }

  private load(list: unknown[]): void {
    const loaded: ConsoleDmRecord[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      if (
        typeof r.agentId === 'string' &&
        typeof r.actor === 'string' &&
        typeof r.runId === 'string' &&
        typeof r.content === 'string' &&
        typeof r.at === 'string' &&
        typeof r.seq === 'number' &&
        Number.isFinite(r.seq)
      ) {
        bumpConsoleSeq(r.seq);
        loaded.push({
          agentId: r.agentId,
          actor: r.actor,
          runId: r.runId,
          content: r.content,
          ...(typeof r.footnote === 'string' ? { footnote: r.footnote } : {}),
          at: r.at,
          seq: r.seq,
          kind: 'dm',
          unread: Boolean(r.unread),
          ...(typeof r.readAt === 'string' ? { readAt: r.readAt } : {}),
        });
      }
    }
    this.items = loaded;
    if (this.pruneExpired() && !this.damaged) this.persist();
  }

  /** R2: reading goes on from the previous copy, but nothing is marked read or added. */
  private get damaged(): boolean {
    return this.file?.damaged !== undefined;
  }

  private pruneExpired(): boolean {
    const cutoff = this.now() - this.retentionMs;
    const before = this.items.length;
    this.items = this.items.filter((r) => {
      if (r.unread) return true;
      const stamp = Date.parse(r.readAt ?? r.at);
      return Number.isNaN(stamp) || stamp >= cutoff;
    });
    return this.items.length !== before;
  }

  private persist(): void {
    this.file?.write({ version: 1, dms: this.items });
  }

  append(entry: { agentId: string; actor: string; runId: string; content: string; footnote?: string; at?: string }): ConsoleDmRecord {
    this.file?.assertWritable();
    this.pruneExpired();
    const record: ConsoleDmRecord = {
      agentId: entry.agentId,
      actor: entry.actor,
      runId: entry.runId,
      content: entry.content,
      ...(entry.footnote ? { footnote: entry.footnote } : {}),
      at: entry.at ?? new Date(this.now()).toISOString(),
      seq: nextConsoleSeq(),
      kind: 'dm',
      unread: true,
    };
    this.items.push(record);
    this.persist();
    return { ...record };
  }

  unreadFor(aliases: ReadonlySet<string>): { total: number; byAgent: Record<string, number> } {
    const byAgent: Record<string, number> = {};
    let total = 0;
    for (const r of this.items) {
      if (!r.unread || !aliases.has(r.actor)) continue;
      byAgent[r.agentId] = (byAgent[r.agentId] ?? 0) + 1;
      total += 1;
    }
    return { total, byAgent };
  }

  readForAgent(agentId: string, aliases: ReadonlySet<string>, after = 0): ConsoleDmRecord[] {
    const matched = this.items
      .filter((r) => r.agentId === agentId && aliases.has(r.actor) && r.seq > after)
      .sort((a, b) => a.seq - b.seq);
    if (this.damaged) return matched.map((r) => ({ ...r }));
    let dirty = this.pruneExpired();
    const readAt = new Date(this.now()).toISOString();
    for (const r of matched) {
      if (r.unread) {
        r.unread = false;
        r.readAt = readAt;
        dirty = true;
      }
    }
    if (dirty) this.persist();
    return matched.map((r) => ({ ...r }));
  }

  purgeAgent(agentId: string): void {
    if (!this.items.some((r) => r.agentId === agentId)) return;
    this.file?.assertWritable();
    this.items = this.items.filter((r) => r.agentId !== agentId);
    this.persist();
  }

  snapshot(): ConsoleDmRecord[] {
    return this.items.map((r) => ({ ...r }));
  }
}

export function consoleDmStoreOf(state: FactoryState): ConsoleDmStore {
  return (state.consoleDms ??= new ConsoleDmStore());
}

/** Expand a principal/email actor across canonical principal aliases, Cloudflare email aliases, and OIDC email aliases. */
export function consoleAliasesFor(actor: string, principals?: FactoryState['principals']): Set<string> {
  const out = new Set(aliasesFor(actor, principals));
  if (principals && (actor.startsWith('oidc:') || (actor.startsWith('user:') && actor.includes('@') && !principals.get(actor)))) {
    const email = actor.startsWith('oidc:') ? actor.slice('oidc:'.length) : actor.slice('user:'.length);
    const rec = principals.findByEmail(email);
    if (rec) {
      for (const a of aliasesFor(rec.id, principals)) out.add(a);
    }
  }
  for (const a of [...out]) {
    if (a.startsWith('cloudflare:')) out.add(`oidc:${a.slice('cloudflare:'.length)}`);
  }
  return out;
}

/**
 * The actors a signed-in person's console replies and DMs are filed under. A verified sign-in reads under every alias of
 * the person. A bearer `oidc:<email>` whose provider did not attest `email_verified` is recorded on a turn as
 * `oidc-unverified:<email>` (directCaller), so it reads ONLY that form: never the raw `oidc:<email>` (a verified
 * person's) and never a principal-store user's replies (E5-S1, #527). Every writer of a console turn files it under
 * the caller's actor, so no other stored form is kept.
 */
export function consoleReaderAliases(
  state: FactoryState,
  principal: { actor: string; onBehalfOf?: string; emailVerified?: boolean },
): Set<string> {
  const actor = principal.onBehalfOf ?? principal.actor;
  const lower = actor.trim().toLowerCase();
  if (!principal.onBehalfOf && lower.startsWith('oidc:') && lower.includes('@') && principal.emailVerified !== true) {
    return new Set([`oidc-unverified:${lower.slice('oidc:'.length)}`]);
  }
  return consoleAliasesFor(actor, state.principals);
}

/** E5-S2 (#1161): why no reply can arrive for a console turn. The console shows a sentence and next action per code. */
export type ConsoleReplyCause = 'no_agent_running' | 'no_model_route' | 'agent_unreachable';

/** A console turn unanswered this long is reported as `agent_unreachable`. */
export const CONSOLE_UNREACHABLE_MS = 60_000;

/** Agent states that cannot take a turn: nothing is deployed, or it has been stopped or retired. A SLEEPING agent wakes on a turn. */
const NOT_RUNNABLE_STATES = new Set(['DRAFT', 'PENDING_BUDGET', 'PENDING_DEPLOY', 'DEPLOYING', 'PAUSED', 'ISOLATED', 'ERROR', 'RETIRED_PENDING_PURGE', 'PURGED']);

/**
 * The catalog name the factory will serve for this agent (M2). A policy that lists models serves
 * `currentModel`, else `primaryModel`, else `models[0]`. The agent record's `model` may be the
 * provider id (for example a Bedrock inference profile), which is not a catalog name.
 */
function consoleServedModel(state: FactoryState, agent: { model?: string }, policy: AgentPolicy | undefined): string | undefined {
  if (policy && Array.isArray(policy.models)) {
    const current = effectiveAgentModels(policy, defaultModelOf(state)).currentModel;
    return typeof current === 'string' && current ? current : undefined;
  }
  const model = policy?.currentModel ?? agent.model ?? defaultModelOf(state);
  return typeof model === 'string' && model ? model : undefined;
}

/** The causes known before any wait: no agent to take the turn, or no model route for it. Undefined when both are fine. */
export function consoleSendCause(state: FactoryState, agentId: string): 'no_agent_running' | 'no_model_route' | undefined {
  const agent = state.agents.get(agentId);
  if (!agent) return undefined;
  if (NOT_RUNNABLE_STATES.has(String(agent.state)) && !activeRun(state, agentId)) return 'no_agent_running';
  const policy = state.policies?.has(agentId) ? state.policies.get(agentId) : undefined;
  const model = consoleServedModel(state, agent as { model?: string }, policy);
  if (!model || !catalogEntryOf(state, model)) return 'no_model_route';
  return undefined;
}

/**
 * The cause for the replies feed of one reader: set only while this reader has a turn with the agent that has gone
 * unanswered past the timeout. A known send cause wins over `agent_unreachable`.
 */
export function consoleFeedCause(
  state: FactoryState,
  agentId: string,
  reader: { actor: string; aliases: ReadonlySet<string> },
  now = Date.now(),
): ConsoleReplyCause | undefined {
  // Only the reader's latest turn with this agent counts: a later turn, answered or not, supersedes an older one.
  let latest: { id: string; at: number } | undefined;
  for (const [turnId, t] of state.consoleTurns ?? []) {
    if (t.agentId !== agentId) continue;
    if (!(reader.aliases.has(t.actor) || t.via === reader.actor)) continue;
    if (!latest || t.at >= latest.at) latest = { id: turnId, at: t.at };
  }
  if (!latest) return undefined;
  const answered = state.consoleTurns?.get(latest.id)?.answeredAt !== undefined;
  const overdue = !answered && now - latest.at >= CONSOLE_UNREACHABLE_MS;
  return overdue ? (consoleSendCause(state, agentId) ?? 'agent_unreachable') : undefined;
}

/** Shared AP1/AP3 outgoing safety check: secret redaction, provenance sanitization, UNVERIFIED_ACTION_CLAIM ledgering, and AP3 footnote. */
export function prepareOutgoingAgentText(
  state: FactoryState,
  run: { agentId: string; runId: string },
  rawContent: string,
): { content: string; footnote?: '[no tools called]' | '[no model or tools used]' } {
  const runRows = state.ledger.query({ agent: run.agentId }).filter((r) => r.runId === run.runId);
  const { sanitized, unverifiedClaims } = sanitizeOutputWithProvenance(redactSecrets(rawContent, state.secretValues), runRows);
  if (unverifiedClaims.length > 0) {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: run.agentId,
      runId: run.runId,
      type: 'action',
      action: 'UNVERIFIED_ACTION_CLAIM',
      actor: SYSTEM.policy,
      claims: unverifiedClaims,
    });
  }
  const content = typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized);
  const footnote = resultFootnote(content, runRows);
  return { content, ...(footnote ? { footnote } : {}) };
}

export async function handleConsoleDm(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path === '/api/v1/me/unread' && req.method === 'GET') {
    const principal = await requirePrivilege(req, res, state, 'agents.read');
    if (!principal) return true;
    const aliases = consoleReaderAliases(state, principal);
    json(res, 200, consoleDmStoreOf(state).unreadFor(aliases));
    return true;
  }

  const send = path.match(/^\/api\/v1\/runs\/([^/]+)\/console-dm$/);
  if (!send || req.method !== 'POST') return false;

  const run = await authenticateRun(req, res, state, send[1]);
  if (!run) return true;
  if (run.trigger === 'smoke' || run.parentRunId) {
    json(res, 403, { error: 'recipient_not_allowed' });
    return true;
  }

  const body = (await readJson(req)) as { content?: unknown; to?: unknown };
  if (typeof body.content !== 'string' || !body.content.trim() || body.content.length > CONSOLE_DM_MAX) {
    json(res, 400, { error: `content must be a non-empty string of at most ${CONSOLE_DM_MAX} characters` });
    return true;
  }

  let actor: string;
  try {
    actor = resolveDmRecipient(state, run, body.to);
  } catch (err) {
    if (err instanceof DmError) {
      json(res, err.status, { error: err.code });
      return true;
    }
    throw err;
  }

  const { content, footnote } = prepareOutgoingAgentText(state, run, body.content);
  const stored = consoleDmStoreOf(state).append({
    agentId: run.agentId,
    actor,
    runId: run.runId,
    content,
    ...(footnote ? { footnote } : {}),
  });

  state.ledger.append({
    timestamp: stored.at,
    agentId: run.agentId,
    runId: run.runId,
    ...(run.trigger ? { trigger: run.trigger } : {}),
    type: 'action',
    action: 'CONSOLE_DM_SENT',
    actor: `run:${run.agentId}:${run.runId}`,
    surface: 'console',
    replySha256: createHash('sha256').update(content.trim()).digest('hex'),
    ...(footnote ? { footnote } : {}),
  });

  json(res, 200, { ok: true, delivered: 'console', seq: stored.seq });
  return true;
}

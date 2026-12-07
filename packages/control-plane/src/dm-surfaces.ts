/**
 * #783 (AM2, S1, E7, §6.15): surfaces declare `private_dm`; the factory delivers a DM through any surface that has it.
 *
 *   POST /api/v1/runs/:id/dm           { surface?, content, to? }  (that run's token) deliver one DM, ledger DM_SENT (no content)
 *   GET  /api/v1/runs/:id/dm-surfaces  [?to=]                       (that run's token) the surfaces that person can be DMed on
 *
 * A DM goes only to the run's verified caller or the agent's owner. A surface that does not declare `private_dm: true`
 * is never listed and a DM through it is refused. No surface named means the person's preferred DM (#778), else the
 * first reachable surface in registry order.
 */
import type http from 'node:http';
import { isStrictlyPrivate, type DmConversationParticipants, type DmErrorCode, type SurfaceCapabilities } from '@beercanlabs/factory-contract';
import { authenticateRun, json, readJson, type FactoryState } from './app.js';
import { discordSecretNames } from './discord-app-setup.js';
import { readSecret } from './app-setup-providers.js';
import { consoleDmStoreOf, prepareOutgoingAgentText } from './console-dm.js';
import { aliasesFor, ownerContactsFor } from './owner-contacts.js';

export const DM_CONTENT_MAX = 32_000;

export class DmError extends Error {
  constructor(readonly code: DmErrorCode, readonly status = 400) {
    super(code);
  }
}

export type DmSurfaceAdapter = {
  id: string;
  capabilities: SurfaceCapabilities;
  /** Is this person reachable here (a linked identity, or always for the console)? */
  reachable(state: FactoryState, actor: string): boolean;
  /** Required when `private_dm` is true. Throws DmError on a refusal. */
  deliverDm?(
    actor: string,
    agentId: string,
    content: string,
    ctx: { state: FactoryState; runId: string; footnote?: '[no tools called]' | '[no model or tools used]' },
  ): Promise<Record<string, unknown> | void>;
  /** Optional: who is, and ever was, in the one-to-one conversation. Anyone else refuses the DM (`conversation_not_private`). */
  conversationOf?(actor: string, agentId: string, ctx: { state: FactoryState }): DmConversationParticipants | undefined;
};

/** The registry the control plane reads. Insertion order is the fixed factory order for the default DM surface. */
export class DmSurfaceRegistry {
  private readonly adapters = new Map<string, DmSurfaceAdapter>();
  register(adapter: DmSurfaceAdapter): this {
    this.adapters.set(adapter.id, adapter);
    return this;
  }
  get(id: string): DmSurfaceAdapter | undefined {
    return this.adapters.get(id);
  }
  /** Only surfaces that declare `private_dm: true` and can deliver. */
  dmCapable(): DmSurfaceAdapter[] {
    return [...this.adapters.values()].filter((a) => a.capabilities?.private_dm === true && typeof a.deliverDm === 'function');
  }
  /** The DM-capable surfaces this person can be reached on. */
  reachableFor(state: FactoryState, actor: string): DmSurfaceAdapter[] {
    return this.dmCapable().filter((a) => a.reachable(state, actor));
  }
}

const DISCORD_ID = /^\d{15,32}$/;

function discordUserIdsOf(state: FactoryState, actor: string): string[] {
  const aliases = new Set(aliasesFor(actor, state.principals));
  return (state.identityLinks?.list() ?? []).filter((l) => l.provider === 'discord' && aliases.has(l.actor) && DISCORD_ID.test(l.id)).map((l) => l.id);
}

/** Discord: a DM channel is always the person and the bot. Declared in #783. */
export const discordDmAdapter: DmSurfaceAdapter = {
  id: 'discord',
  capabilities: { private_dm: true },
  reachable: (state, actor) => discordUserIdsOf(state, actor).length > 0,
  async deliverDm(actor, agentId, content, { state }) {
    const userId = discordUserIdsOf(state, actor)[0];
    if (!userId) throw new DmError('surface_not_linked');
    const token = await readSecret(state, discordSecretNames(state, agentId).token);
    if (!token) throw new DmError('dm_failed', 502);
    const base = (state.discordApiBase ?? 'https://discord.com/api/v10').replace(/\/$/, '');
    const headers = { authorization: `Bot ${token}`, 'content-type': 'application/json', 'user-agent': 'DiscordBot (https://github.com/BeerCanLabs/agent-factory, 1.0)' };
    try {
      const opened = await fetch(`${base}/users/@me/channels`, { method: 'POST', headers, body: JSON.stringify({ recipient_id: userId }) });
      if (!opened.ok) throw new DmError('dm_failed', 502);
      const channel = (await opened.json()) as { id?: string; type?: number };
      // type 1 is a one-to-one DM; anything else (including missing type or a group DM) is refused.
      if (channel.type !== 1) throw new DmError('conversation_not_private', 409);
      if (!channel.id || !/^\d+$/.test(channel.id)) throw new DmError('dm_failed', 502);
      const sent = await fetch(`${base}/channels/${channel.id}/messages`, { method: 'POST', headers, body: JSON.stringify({ content: content.slice(0, 1900) }) });
      if (!sent.ok) throw new DmError('dm_failed', 502);
      return {};
    } catch (err) {
      if (err instanceof DmError) throw err;
      throw new DmError('dm_failed', 502);
    }
  },
};

/** Console: always strictly 1:1 with the signed-in reader. Declared in #781. */
export const consoleDmAdapter: DmSurfaceAdapter = {
  id: 'console',
  capabilities: { private_dm: true },
  reachable: (_state, actor) =>
    typeof actor === 'string' && actor.trim().length > 0 && actor !== 'system' && !actor.startsWith('oidc-unverified:') && !actor.startsWith('service:'),
  conversationOf: (actor, agentId) => ({ current: [actor, agentId], everJoined: [actor, agentId] }),
  async deliverDm(actor, agentId, content, { state, runId, footnote }) {
    consoleDmStoreOf(state).append({ agentId, actor, runId, content, ...(footnote ? { footnote } : {}) });
    return {};
  },
};

export function dmRegistry(state: FactoryState): DmSurfaceRegistry {
  return (state.dmSurfaces ??= new DmSurfaceRegistry().register(discordDmAdapter).register(consoleDmAdapter));
}

/** The run's verified caller, else the agent's owner: the only people a run may DM. */
function allowedRecipients(state: FactoryState, run: { agentId: string; caller?: { actor?: string } }): { actor: string; aliases: Set<string> }[] {
  const out: { actor: string; aliases: Set<string> }[] = [];
  const caller = run.caller?.actor;
  if (caller && caller !== 'system') out.push({ actor: caller, aliases: new Set(aliasesFor(caller, state.principals)) });
  for (const c of ownerContactsFor(state, run.agentId)) out.push({ actor: c.actor, aliases: new Set(c.aliases) });
  return out;
}

export function resolveDmRecipient(state: FactoryState, run: { agentId: string; caller?: { actor?: string } }, to: unknown): string {
  const allowed = allowedRecipients(state, run);
  if (to === undefined || to === null || to === '') {
    const first = allowed[0];
    if (!first) throw new DmError('recipient_not_allowed', 403);
    return first.actor;
  }
  if (typeof to !== 'string') throw new DmError('recipient_not_allowed', 403);
  const wanted = new Set(aliasesFor(to, state.principals));
  const hit = allowed.find((a) => a.actor === to || [...a.aliases].some((x) => wanted.has(x)));
  if (!hit) throw new DmError('recipient_not_allowed', 403);
  return hit.actor;
}

const refused = (res: http.ServerResponse, status: number, error: string): true => (json(res, status, { error }), true);

export async function handleRunDm(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const send = path.match(/^\/api\/v1\/runs\/([^/]+)\/dm$/);
  if (send && req.method === 'POST') {
    await runDm(state, req, res, send[1], true);
    return true;
  }
  const list = path.match(/^\/api\/v1\/runs\/([^/]+)\/dm-surfaces$/);
  if (list && req.method === 'GET') {
    await runDm(state, req, res, list[1], false);
    return true;
  }
  return false;
}

async function runDm(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, runIdOf: string, isSend: boolean): Promise<boolean> {
  const run = await authenticateRun(req, res, state, runIdOf);
  if (!run) return true;
  // A helper or smoke run never speaks to a person.
  if (run.trigger === 'smoke' || run.parentRunId) return refused(res, 403, 'recipient_not_allowed');
  const registry = dmRegistry(state);
  try {
    if (!isSend) {
      const to = new URL(req.url ?? '', 'http://x').searchParams.get('to') ?? undefined;
      const actor = resolveDmRecipient(state, run, to);
      return json(res, 200, { actor, surfaces: registry.reachableFor(state, actor).map((a) => ({ surface: a.id, private_dm: true })) }), true;
    }
    const body = (await readJson(req)) as { surface?: unknown; content?: unknown; to?: unknown; handoffRetry?: unknown };
    if (typeof body.content !== 'string' || !body.content.trim() || body.content.length > DM_CONTENT_MAX) {
      return refused(res, 400, `content must be a non-empty string of at most ${DM_CONTENT_MAX} characters`);
    }
    const isHandoffRetry = body.handoffRetry === true;
    let attemptedSurface = typeof body.surface === 'string' && body.surface.trim() ? body.surface.trim() : undefined;
    try {
      const actor = resolveDmRecipient(state, run, body.to);
      let adapter: DmSurfaceAdapter | undefined;
      if (body.surface !== undefined && body.surface !== null && body.surface !== '') {
        if (typeof body.surface !== 'string') throw new DmError('surface_not_private');
        adapter = registry.get(body.surface);
        // Not declared, or declared false: refused, whatever the surface is.
        if (!adapter || adapter.capabilities?.private_dm !== true || typeof adapter.deliverDm !== 'function') throw new DmError('surface_not_private');
        if (!adapter.reachable(state, actor)) throw new DmError('surface_not_linked');
      } else {
        const preferred = state.preferredDmOf?.(actor);
        if (typeof preferred === 'string' && preferred.trim()) {
          const prefId = preferred.trim();
          attemptedSurface ??= prefId;
          const pref = registry.get(prefId);
          // #772 AC4: when a preferred surface is set, do not silently fall back to another channel if unreachable/unprivate.
          if (!pref || pref.capabilities?.private_dm !== true || typeof pref.deliverDm !== 'function') throw new DmError('surface_not_private');
          if (!pref.reachable(state, actor)) throw new DmError('surface_not_linked');
          adapter = pref;
        } else {
          adapter = registry.reachableFor(state, actor)[0];
          if (!adapter) throw new DmError('no_dm_surface');
        }
      }
      attemptedSurface = adapter.id;
      const participants = adapter.conversationOf?.(actor, run.agentId, { state });
      if (participants && !isStrictlyPrivate(participants, actor, run.agentId)) throw new DmError('conversation_not_private', 409);
      const { content, footnote } = prepareOutgoingAgentText(state, run, body.content);
      try {
        await adapter.deliverDm!(actor, run.agentId, content, { state, runId: run.runId, ...(footnote ? { footnote } : {}) });
      } catch (deliverErr) {
        if (deliverErr instanceof DmError) throw deliverErr;
        throw new DmError('dm_failed', 502);
      }
      state.ledger.append({ timestamp: new Date().toISOString(), agentId: run.agentId, runId: run.runId, ...(run.trigger ? { trigger: run.trigger } : {}), type: 'action', action: 'DM_SENT', actor: `run:${run.agentId}:${run.runId}`, surface: adapter.id });
      return json(res, 200, { ok: true, delivered: adapter.id }), true;
    } catch (innerErr) {
      if (innerErr instanceof DmError && isHandoffRetry) {
        state.ledger.append({
          timestamp: new Date().toISOString(),
          agentId: run.agentId,
          runId: run.runId,
          ...(run.trigger ? { trigger: run.trigger } : {}),
          type: 'action',
          action: 'PA_DM_HANDOFF_FAILED',
          actor: `run:${run.agentId}:${run.runId}`,
          surface: attemptedSurface ?? 'none',
          reason: innerErr.code,
        });
      }
      throw innerErr;
    }
  } catch (err) {
    if (err instanceof DmError) return refused(res, err.status, err.code);
    throw err;
  }
}

/**
 * Who asked, as a head (Discord, Slack, GitHub issues, web chat, iMessage) proved it: the provider names the head and
 * the id is what that head verified (a Discord author id, a Slack user id, a GitHub login). The control plane records
 * it as `requestedBy` only for a caller allowed to say so, and resolves it through the identity links; it never reads
 * the message itself as an identity.
 */
export type WakeRequester = { provider: string; id: string };

/** The control plane rejects a longer `provider` or `id` with a 400, so a longer one is an adapter bug, not a wake. */
const MAX_REQUESTER_FIELD = 128;

/**
 * The requester an adapter proved. No verified id (a message with no author) is no requester, as before. A provider
 * that is empty or a field over the limit is a mistake in the adapter and throws instead of waking as someone else.
 */
export function wakeRequester(provider: string, id: unknown): WakeRequester | undefined {
  if (typeof provider !== 'string' || !provider || provider.length > MAX_REQUESTER_FIELD) {
    throw new TypeError(`wake requester provider must be a non-empty string of at most ${MAX_REQUESTER_FIELD} characters`);
  }
  if (typeof id !== 'string' || !id) return undefined;
  if (id.length > MAX_REQUESTER_FIELD) throw new TypeError(`wake requester id must be at most ${MAX_REQUESTER_FIELD} characters`);
  return { provider, id };
}

/**
 * The body of a wake or hand-off call to the control plane: the message as the agent's input, and who asked. It is
 * the same for every head; only the requester differs.
 */
export function wakeBody(msg?: unknown, requester?: WakeRequester): string | undefined {
  if (!msg) return undefined;
  return JSON.stringify({ input: msg, ...(requester ? { requestedBy: { provider: requester.provider, id: requester.id } } : {}) });
}

/**
 * The control plane refused because the agent is over its budget (HTTP 402 `budget_exceeded`): a wake that would have
 * started it, or a message that would have gone into its live run (`handoff`).
 */
export type RefusedKind = 'wake' | 'handoff';

export class WakeRefusedError extends Error {
  constructor(readonly window: string, readonly kind: RefusedKind = 'wake') {
    super(`budget_exceeded: ${window}`);
    this.name = 'WakeRefusedError';
  }
}

export class UnauthorizedCallerError extends Error {
  constructor(readonly reason?: string) {
    super(`unauthorized_caller: ${reason ?? 'caller not authorized'}`);
    this.name = 'UnauthorizedCallerError';
  }
}

/** RT6: the agent could not be started for this message, after the factory tried for as long as it does. */
export class NotStartedError extends Error {
  constructor() {
    super('the agent could not be started');
    this.name = 'NotStartedError';
  }
}

/** RT9: the factory could not tell which team the message is for, or the person may not write for this channel's team. */
export class TeamRefusedError extends Error {
  constructor(readonly code: 'team_required' | 'team_not_allowed' | 'agent_does_not_serve_team') {
    super(code);
    this.name = 'TeamRefusedError';
  }
}

/** One sentence for the channel. It names no team: the channel may be open to others. */
export function teamRefusedText(agentName: string, code: TeamRefusedError['code']): string {
  if (code === 'team_required') return `*${agentName} works for more than one of your teams and cannot tell which one this is for. Write in your team's own channel, or ask the factory administrator to link this channel to a team.*`;
  if (code === 'team_not_allowed') return `⛔ *This channel belongs to a team you are not in, so ${agentName} was not given your message. Please contact the factory administrator.*`;
  return `*${agentName} does not work for this channel's team. Please contact the factory administrator.*`;
}

type StartAnswer = { runId?: unknown; state?: unknown; error?: unknown };
/** The factory's answer when the run a message started never got going. */
const notStarted = (body: StartAnswer): boolean => body.state === 'FAILED' && typeof body.error === 'string' && body.error.startsWith('start failed');

/** One sentence for the channel when the agent could not be started. */
export function notStartedText(agentName: string): string {
  return `⚠️ *${agentName} could not be started just now, so your message was not handled. Please send it again in a few minutes.*`;
}

/** The error for a wake the control plane did not accept; budget and authorization refusals are typed. */
export function wakeFailure(status: number, body: string, kind: RefusedKind = 'wake'): Error {
  if (status === 402) {
    try {
      const parsed = JSON.parse(body) as { error?: unknown; window?: unknown };
      if (parsed.error === 'budget_exceeded' && typeof parsed.window === 'string') return new WakeRefusedError(parsed.window, kind);
    } catch {
      /* not a budget refusal body */
    }
  }
  if (status === 403) {
    try {
      const parsed = JSON.parse(body) as { error?: unknown; reason?: unknown };
      if (parsed.error === 'unauthorized_caller') {
        return new UnauthorizedCallerError(typeof parsed.reason === 'string' ? parsed.reason : undefined);
      }
    } catch {
      /* not a json refusal body */
    }
  }
  if (status === 409 || status === 403) {
    try {
      const code = (JSON.parse(body) as { error?: unknown }).error;
      if (code === 'team_required' || code === 'team_not_allowed' || code === 'agent_does_not_serve_team') return new TeamRefusedError(code);
    } catch {
      /* not a json refusal body */
    }
  }
  return new Error(`factory answered ${status}`);
}

/** One sentence for the channel: which window, no spend figures. */
export function wakeRefusedText(agentName: string, window: string, kind: RefusedKind = 'wake'): string {
  const label = window === 'perDay' ? 'daily budget (perDay)' : window === 'perMonth' ? 'monthly budget (perMonth)' : 'budget';
  return `🚫 *${agentName} is over its ${label}, so ${kind === 'wake' ? 'it was not started' : 'your message was not delivered'}.*`;
}

/** One sentence for the channel when the caller is unmapped or unauthorized. */
export function unauthorizedCallerText(agentName: string): string {
  return `⛔ *You are not authorized to interact with ${agentName}. Please contact the factory administrator.*`;
}

/** What the control plane answered to a wake or a hand-off: the run the message went to, and whether it started one. */
export type WakeOrHandoffResult = { runId?: string; woke?: boolean } | void;

/**
 * The one wake path to the factory, shared by every head. A head is a thin adapter: it proves who wrote, passes that as
 * the requester, and turns a typed refusal ({@link WakeRefusedError}, {@link UnauthorizedCallerError}) into its own
 * channel's words. Authorization and budget are decided by the control plane, so no head can weaken them.
 */
export type WakePath = {
  /** Start a sleeping agent with the message. Rejects (typed on a budget or authorization refusal) if the factory did not accept it. */
  wake(agentId: string, msg: unknown, requester?: WakeRequester): Promise<WakeOrHandoffResult>;
  /** Give the message to the agent's live run. Typed refusals reject; any other failure is logged and answers nothing. */
  handoff(agentId: string, msg: unknown, requester?: WakeRequester): Promise<WakeOrHandoffResult>;
  /** Wake when the agent is asleep, hand off when it has a run: the whole contract for a head that tracks no presence. */
  deliver(agentId: string, msg: unknown, requester: WakeRequester | undefined, state: { asleep: boolean }): Promise<WakeOrHandoffResult>;
};

/** RT3: how long a message is tried again while the control plane restarts, and the waits between tries. */
export const WAKE_RETRY = { forMs: 5 * 60_000, firstWaitMs: 500, maxWaitMs: 15_000 } as const;
const RESTARTING = new Set([502, 503, 504]);

const hasMessageId = (msg: unknown): boolean =>
  Boolean(msg) && typeof msg === 'object' && typeof (msg as { messageId?: unknown }).messageId === 'string' && (msg as { messageId: string }).messageId !== '';

export function createWakePath(opts: { factoryUrl: string; token?: string; fetch?: typeof fetch; retry?: { forMs: number; firstWaitMs: number; maxWaitMs: number } }): WakePath {
  const base = opts.factoryUrl.replace(/\/$/, '');
  const doFetch = opts.fetch ?? fetch;
  const retry = opts.retry ?? WAKE_RETRY;
  /** Per agent, the message being tried again: a later one waits behind it, so a person's messages arrive in order. */
  const waiting = new Map<string, Promise<unknown>>();

  /**
   * RT3: a message is sent again under its own id while the control plane does not answer, and the factory takes each id
   * once. A message without an id could be taken twice, so it is sent once.
   */
  const post = async (agentId: string, route: 'wake' | 'conversation', body: string | undefined, msg: unknown): Promise<Response> => {
    await waiting.get(agentId);
    const again = async (): Promise<Response> => {
      const until = Date.now() + retry.forMs;
      let wait = retry.firstWaitMs;
      for (;;) {
        const pause = wait * (0.5 + Math.random() / 2);
        await new Promise((r) => setTimeout(r, pause));
        wait = Math.min(wait * 2, retry.maxWaitMs);
        const last = Date.now() + wait > until;
        try {
          const res = await send(agentId, route, body);
          if (!RESTARTING.has(res.status) || last) return res;
        } catch (err) {
          if (last) throw err;
        }
      }
    };
    let res: Response | undefined;
    try {
      res = await send(agentId, route, body);
      if (!RESTARTING.has(res.status) || !hasMessageId(msg)) return res;
    } catch (err) {
      if (!hasMessageId(msg)) throw err;
    }
    console.error(`[gatekeeper-ingress] ${route} ${agentId}: the factory is not answering${res ? ` (${res.status})` : ''}; trying again`);
    const before = waiting.get(agentId);
    const mine = (before ?? Promise.resolve()).then(again);
    const settled = mine.then(
      () => undefined,
      () => undefined,
    );
    waiting.set(agentId, settled);
    void settled.then(() => {
      if (waiting.get(agentId) === settled) waiting.delete(agentId);
    });
    return mine;
  };
  const send = (agentId: string, route: 'wake' | 'conversation', body: string | undefined) =>
    doFetch(`${base}/api/v1/agents/${encodeURIComponent(agentId)}/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) },
      body,
    });
  const path: WakePath = {
    async wake(agentId, msg, requester) {
      const res = await post(agentId, 'wake', wakeBody(msg, requester), msg);
      if (!res.ok) throw wakeFailure(res.status, await res.text().catch(() => ''));
      const body = (await res.json().catch(() => ({}))) as StartAnswer;
      if (notStarted(body)) throw new NotStartedError();
      return typeof body.runId === 'string' && body.runId ? { runId: body.runId, woke: true } : undefined;
    },
    async handoff(agentId, msg, requester) {
      const res = await post(agentId, 'conversation', wakeBody(msg ?? {}, requester), msg);
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as StartAnswer & { woke?: unknown };
        if (notStarted(body)) throw new NotStartedError();
        return typeof body.runId === 'string' && body.runId ? { runId: body.runId, woke: body.woke === true } : undefined;
      }
      const failure = wakeFailure(res.status, await res.text().catch(() => ''), 'handoff');
      if (failure instanceof WakeRefusedError || failure instanceof UnauthorizedCallerError || failure instanceof TeamRefusedError) throw failure;
      console.error(`[gatekeeper-ingress] handoff ${agentId} ${res.status}`);
    },
    deliver: (agentId, msg, requester, state) => (state.asleep ? path.wake(agentId, msg, requester) : path.handoff(agentId, msg, requester)),
  };
  return path;
}

import { randomInt, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { StateDir } from '@beercanlabs/factory-ledger';

export type ApprovalState = 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired';

/**
 * E9: the reviewable copy of a held request: exactly what the gatekeeper-egress will send on release, minus the
 * credential it injects then. `body` is UTF-8 text, or base64 when `bodyEncoding` says so.
 */
export type HeldRequest = {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  bodyEncoding: 'utf8' | 'base64';
  /** How the console renders it (e.g. `linkedin-post`); absent: the raw request. */
  preview?: string;
};

export const PRIVACY_DATA_CATEGORIES = ['mail', 'calendar', 'files', 'health', 'finance', 'contacts', 'conversations'] as const;
export type PrivacyDataCategory = (typeof PRIVACY_DATA_CATEGORIES)[number];

/**
 * CF4 / #784: an elevated configuration or privacy change the factory asks a person to approve. The factory holds
 * this copy, renders the preview from it, and applies the change itself when approved; the agent never carries or sees the decision.
 */
export type ChangeRequest =
  | {
      type: 'role-assignment';
      provider: string;
      identity: string;
      /** The roles this person will hold on the agent after the change (the empty list removes them). */
      roles: string[];
    }
  | {
      type: 'privacy-unprotect';
      /** Structured skill/account source declared public for this agent (#784/#785). */
      source: string;
    }
  | {
      type: 'privacy-share';
      /** Verified agent role permitted to view `categories` in complete rooms (#784/#787). */
      role: string;
      categories: PrivacyDataCategory[];
    }
  | {
      /** M6 (GAP-460): an agent's owner asks a Factory Admin to let the agent use a restricted catalog model. */
      type: 'model-access';
      model: string;
      /** What the owner said the agent will use the model for, shown to the admin and kept with the approval. */
      useCase: string;
      /** Who asked (the owner, or an admin acting for them). */
      requestedBy: string;
    };

/**
 * GAP-259: a decision an agent asks a person for, published through the factory's API and MCP like any other approval.
 * It holds no request and no run: the agent goes on, and the decision is delivered to it when a person makes it.
 * `requestKey` is the agent's own idempotency key; the rest is what the person reads before deciding.
 */
export type DecisionHold = {
  requestKey: string;
  /** The agent's own name for what is asked (e.g. `plan-budget`). */
  kind: string;
  title: string;
  summary: string;
  link?: string;
  /** Anything else the agent attached (a budget estimate, a target), shown as data and never interpreted. */
  payload?: Record<string, unknown>;
  /** The GitHub logins that may decide it (the fleet's approvers), set when it is asked and never changed. */
  approvers?: string[];
  /** Approving it needs a cap in USD (e.g. a plan's budget), set when it is asked and never changed. */
  requiresCap?: boolean;
};

/** CF4: asking in a channel. The code ties a reply to this approval; the ingress, not the agent, reads the reply. */
export type ChannelAsk = {
  code: string;
  /** Set once the ingress has posted the factory's preview, with where (the only place a reply decides it). */
  provider?: string;
  channelId?: string;
  askedAt?: string;
};

/** How long a question asked in a channel stays decidable (CF4: pending approvals expire). */
export const CHANNEL_ASK_TTL_MS = 24 * 60 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export type Approval = {
  approvalId: string;
  runId: string;
  agentId: string;
  route: string;
  tool: string;
  argsSha256: string;
  state: ApprovalState;
  requestedAt: string;
  /**
   * `held`: a request in a person's name (E9), bound to the agent rather than the run. `decision`: a decision the agent
   * asked for (GAP-259), non-blocking, delivered when made. Absent: an MCP tool call.
   */
  kind?: 'held' | 'change' | 'decision';
  /** `decision`: what is asked, as the agent published it. */
  hold?: DecisionHold;
  /** `decision`: an approval may set a spending cap in USD (e.g. a plan's budget). */
  capUsd?: number;
  request?: HeldRequest;
  /** `change`: what is being asked, as the factory stores it. */
  change?: ChangeRequest;
  /** A pending change is not decidable after this time (CF4). */
  expiresAt?: string;
  /** CF4: the in-channel question for this approval, once the factory has issued its code. */
  ask?: ChannelAsk;
  decidedBy?: string;
  /** `decision`: the decider's linked GitHub login when the decision was made (never recomputed from later links). */
  decidedGithubLogin?: string;
  decidedAt?: string;
  /** The approver's notes, delivered to the agent with the decision (e.g. what to change). */
  notes?: string;
};

/** Human-in-the-loop holds for tool calls marked requireApproval and held requests (E9). One approval releases one call. */
export class ApprovalStore {
  private items = new Map<string, Approval>();

  private readonly dir?: StateDir<Approval>;

  constructor(dir?: string) {
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    this.dir = new StateDir<Approval>(dir, {
      parse: (raw, name) => {
        const a = raw as Approval | null;
        if (a?.approvalId !== name || typeof a.state !== 'string') throw new Error('not the approval its file name says');
        return a;
      },
    });
    // R2: a damaged approval reads as its previous copy, and can be neither decided nor used (`save` refuses it).
    this.items = this.dir.load();
  }

  /** Idempotent: the same run/route/tool/args returns the open (pending or approved) request. */
  request(k: Pick<Approval, 'runId' | 'agentId' | 'route' | 'tool' | 'argsSha256'>): { approval: Approval; created: boolean } {
    for (const a of this.items.values()) {
      if (a.kind !== 'held' && a.runId === k.runId && a.route === k.route && a.tool === k.tool && a.argsSha256 === k.argsSha256) {
        if (a.state === 'pending' || a.state === 'approved') return { approval: { ...a }, created: false };
      }
    }
    const a: Approval = { ...k, approvalId: randomUUID(), state: 'pending', requestedAt: new Date().toISOString() };
    this.save(a);
    return { approval: { ...a }, created: true };
  }

  /**
   * E9: the hold for this agent's identical request (same route and hash). An open one (pending or approved) is
   * returned as is; a rejected one is returned so the identical request is refused, not asked again; otherwise (none,
   * or the last one was used) a new pending hold is created.
   */
  hold(k: Pick<Approval, 'runId' | 'agentId' | 'route' | 'tool' | 'argsSha256'> & { request: HeldRequest }): { approval: Approval; created: boolean } {
    let rejected: Approval | undefined;
    for (const a of this.items.values()) {
      if (a.kind !== 'held' || a.agentId !== k.agentId || a.route !== k.route || a.argsSha256 !== k.argsSha256) continue;
      if (a.state === 'pending' || a.state === 'approved') return { approval: { ...a }, created: false };
      if (a.state === 'rejected' && (!rejected || a.requestedAt > rejected.requestedAt)) rejected = a;
    }
    if (rejected) return { approval: { ...rejected }, created: false };
    const a: Approval = { ...k, kind: 'held', approvalId: randomUUID(), state: 'pending', requestedAt: new Date().toISOString() };
    this.save(a);
    return { approval: { ...a }, created: true };
  }

  /**
   * CF4: a change request for this agent. An identical open request (pending, not expired) is returned as is.
   * It is bound to the run that asked, because that run's verified requester is who may decide it.
   */
  requestChange(k: { runId: string; agentId: string; change: ChangeRequest; ttlMs: number; maxPending?: number }): { approval: Approval; created: boolean } | { limited: true } {
    const now = Date.now();
    const same = JSON.stringify(k.change);
    for (const a of this.items.values()) {
      if (a.kind !== 'change' || a.agentId !== k.agentId || a.state !== 'pending' || JSON.stringify(a.change) !== same) continue;
      if (a.expiresAt && Date.parse(a.expiresAt) > now) return { approval: { ...a }, created: false };
    }
    // An identical open request is answered above, so the cap never turns a repeat into a refusal.
    if (k.maxPending !== undefined && this.pendingChanges(k.agentId).length >= k.maxPending) return { limited: true };
    const a: Approval = {
      runId: k.runId,
      agentId: k.agentId,
      route: 'config',
      tool: `change:${k.change.type}`,
      argsSha256: '',
      kind: 'change',
      change: structuredClone(k.change),
      approvalId: randomUUID(),
      state: 'pending',
      requestedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + k.ttlMs).toISOString(),
    };
    this.save(a);
    return { approval: { ...a }, created: true };
  }

  /**
   * GAP-259: the decision this agent asked for under `requestKey`, or a new pending one. Idempotent by agent and key,
   * whatever its state: asking again never reopens a decision or changes what was asked.
   */
  holdDecision(k: { runId: string; agentId: string; argsSha256: string; hold: DecisionHold }): { approval: Approval; created: boolean } {
    for (const a of this.items.values()) {
      if (a.kind === 'decision' && a.agentId === k.agentId && a.hold?.requestKey === k.hold.requestKey) return { approval: structuredClone(a), created: false };
    }
    const a: Approval = {
      runId: k.runId,
      agentId: k.agentId,
      route: 'decision',
      // What a list shows as the approval's name: the agent's kind and title.
      tool: `${k.hold.kind}: ${k.hold.title}`.slice(0, 160),
      argsSha256: k.argsSha256,
      kind: 'decision',
      hold: structuredClone(k.hold),
      approvalId: randomUUID(),
      state: 'pending',
      requestedAt: new Date().toISOString(),
    };
    this.save(a);
    return { approval: structuredClone(a), created: true };
  }

  /** GAP-259: the decision an agent asked for under its own key. */
  decisionByKey(agentId: string, requestKey: string): Approval | undefined {
    for (const a of this.items.values()) if (a.kind === 'decision' && a.agentId === agentId && a.hold?.requestKey === requestKey) return structuredClone(a);
    return undefined;
  }

  /** Pending change requests for an agent that have not expired. */
  pendingChanges(agentId: string, nowMs = Date.now()): Approval[] {
    return [...this.items.values()].filter((a) => a.kind === 'change' && a.agentId === agentId && a.state === 'pending' && a.expiresAt && Date.parse(a.expiresAt) > nowMs);
  }

  /** #784: transition all pending `change` approvals past `expiresAt` to `'expired'` and return them once. */
  expirePendingChanges(nowMs = Date.now()): Approval[] {
    const expired: Approval[] = [];
    for (const a of this.items.values()) {
      if (a.kind !== 'change' || a.state !== 'pending' || this.dir?.isDamaged(a.approvalId)) continue;
      if (!a.expiresAt || Date.parse(a.expiresAt) <= nowMs) {
        const next: Approval = { ...a, state: 'expired' };
        this.save(next);
        expired.push({ ...next });
      }
    }
    return expired;
  }

  /** CF4: the code that ties a channel reply to this pending approval; the same code on every call. */
  issueChannelCode(id: string): Approval | undefined {
    const a = this.items.get(id);
    if (!a || a.state !== 'pending') return undefined;
    if (a.ask) return { ...a };
    const taken = new Set([...this.items.values()].filter((x) => x.state === 'pending' && x.ask).map((x) => x.ask!.code));
    let code = '';
    do {
      code = Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
    } while (taken.has(code));
    const next = { ...a, ask: { code } };
    this.save(next);
    return { ...next };
  }

  /** CF4: the ingress posted the question in this channel. Recorded once; a reply decides only where it was asked. */
  markAsked(id: string, provider: string, channelId: string, at: Date = new Date()): Approval | undefined {
    const a = this.items.get(id);
    if (!a || a.state !== 'pending' || !a.ask) return undefined;
    if (a.ask.channelId) return { ...a };
    const next = { ...a, ask: { ...a.ask, provider, channelId, askedAt: at.toISOString() } };
    this.save(next);
    return { ...next };
  }

  /** The pending approval a code belongs to, whatever the case the person typed. */
  byCode(code: string): Approval | undefined {
    const want = code.toUpperCase();
    for (const a of this.items.values()) if (a.state === 'pending' && a.ask?.code === want) return { ...a };
    return undefined;
  }

  get(id: string): Approval | undefined {
    const a = this.items.get(id);
    return a ? { ...a } : undefined;
  }

  /** `kind`: `tool` for MCP tool calls (no kind), else `held`, `change` or `decision`. */
  list(filter: { state?: ApprovalState; runId?: string; kind?: 'tool' | 'held' | 'change' | 'decision' } = {}): Approval[] {
    return [...this.items.values()].filter(
      (a) =>
        (!filter.state || a.state === filter.state) &&
        (!filter.runId || a.runId === filter.runId) &&
        (!filter.kind || (filter.kind === 'tool' ? a.kind === undefined : a.kind === filter.kind)),
    );
  }

  /**
   * Decided once: anything but a pending approval is left as it is. `capUsd` (a finite, non-negative amount) is kept only
   * on an approved decision; `githubLogin`, the decider's linked GitHub login at this moment, only on a decision.
   */
  decide(id: string, decision: 'approved' | 'rejected', actor: string, notes?: string, capUsd?: number, githubLogin?: string): Approval | undefined {
    const a = this.items.get(id);
    if (!a || a.state !== 'pending') return undefined;
    // CF4: a pending change that has run out of time can no longer be decided; it is recorded as expired.
    if (a.kind === 'change' && (!a.expiresAt || Date.parse(a.expiresAt) <= Date.now())) {
      this.save({ ...a, state: 'expired' });
      return undefined;
    }
    const cap = a.kind === 'decision' && decision === 'approved' && typeof capUsd === 'number' && Number.isFinite(capUsd) && capUsd >= 0 ? { capUsd } : {};
    const login = a.kind === 'decision' && githubLogin ? { decidedGithubLogin: githubLogin } : {};
    const next = { ...a, state: decision, decidedBy: actor, decidedAt: new Date().toISOString(), ...(notes ? { notes } : {}), ...cap, ...login };
    this.save(next);
    return { ...next };
  }

  /**
   * Burns an approved approval for a tool or a secret (the Keymaster, the gatekeeper-egress). A configuration change is never
   * something an agent can spend: it is applied by the factory and used up with `consumeChange`.
   */
  consume(id: string): Approval | undefined {
    const a = this.items.get(id);
    // A decision is the agent's to read, never to spend: it stays approved (GAP-259).
    if (!a || a.state !== 'approved' || a.kind === 'change' || a.kind === 'decision') return undefined;
    const next = { ...a, state: 'consumed' as const };
    this.save(next);
    return { ...next };
  }

  /** The factory's own use of an approved configuration change. */
  consumeChange(id: string): Approval | undefined {
    const a = this.items.get(id);
    if (!a || a.state !== 'approved' || a.kind !== 'change') return undefined;
    const next = { ...a, state: 'consumed' as const };
    this.save(next);
    return { ...next };
  }

  private save(a: Approval) {
    // Written first: an approval that was not stored as used must not look used, nor a refused change made.
    this.dir?.write(a.approvalId, a);
    this.items.set(a.approvalId, a);
  }
}

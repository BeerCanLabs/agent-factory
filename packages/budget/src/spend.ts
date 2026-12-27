import type { LedgerEvent } from '@beercanlabs/factory-ledger';
import type { Spend } from './index.js';

export type SpendDetail = {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  credentialMode?: 'api-key' | 'subscription';
  scope?: 'factory' | 'personal';
  connection?: string;
};
type SpendCounts = { usd: number; calls: number; inputTokens: number; outputTokens: number };
export type SpendWindow = SpendCounts & { byModel: Record<string, SpendCounts> };

export type SubscriptionTokenTotals = {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

export type SubscriptionConnectionWindow = SubscriptionTokenTotals & {
  byModel: Record<string, SubscriptionTokenTotals>;
  byAgent: Record<string, SubscriptionTokenTotals>;
};

export type SubscriptionAgentWindow = SubscriptionTokenTotals & {
  byModel: Record<string, SubscriptionTokenTotals>;
  byConnection: Record<string, SubscriptionTokenTotals>;
};

export type SubscriptionSpendFilter = {
  connections?: ReadonlySet<string>;
  agents?: ReadonlySet<string>;
};

export type SubscriptionSpendReport = {
  day: string;
  month: string;
  connections: Record<string, { scope?: 'factory' | 'personal'; day: SubscriptionConnectionWindow; month: SubscriptionConnectionWindow }>;
  agents: Record<string, { day: SubscriptionAgentWindow; month: SubscriptionAgentWindow }>;
};

function emptyWindow(): SpendWindow {
  return { usd: 0, calls: 0, inputTokens: 0, outputTokens: 0, byModel: {} };
}

function emptySubTotals(): SubscriptionTokenTotals {
  return { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function emptySubConnectionWindow(): SubscriptionConnectionWindow {
  return { ...emptySubTotals(), byModel: {}, byAgent: {} };
}

function emptySubAgentWindow(): SubscriptionAgentWindow {
  return { ...emptySubTotals(), byModel: {}, byConnection: {} };
}

function addUse(dst: SubscriptionTokenTotals, u: Omit<SubscriptionTokenTotals, 'totalTokens'>): void {
  dst.calls += u.calls;
  dst.inputTokens += u.inputTokens;
  dst.outputTokens += u.outputTokens;
  dst.totalTokens += u.inputTokens + u.outputTokens;
}

function isSubscriptionRow(r: SpendDetail): boolean {
  return r.credentialMode === 'subscription' || Boolean(r.connection);
}

/** The metered fields of a gatekeeper-egress `llm` ledger row. */
export function spendDetail(e: {
  model?: unknown;
  inputTokens?: unknown;
  outputTokens?: unknown;
  credentialMode?: unknown;
  scope?: unknown;
  connection?: unknown;
}): SpendDetail {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  return {
    ...(typeof e.model === 'string' && e.model ? { model: e.model } : {}),
    ...(num(e.inputTokens) !== undefined ? { inputTokens: num(e.inputTokens) } : {}),
    ...(num(e.outputTokens) !== undefined ? { outputTokens: num(e.outputTokens) } : {}),
    ...(e.credentialMode === 'api-key' || e.credentialMode === 'subscription' ? { credentialMode: e.credentialMode } : {}),
    ...(e.scope === 'factory' || e.scope === 'personal' ? { scope: e.scope } : {}),
    ...(typeof e.connection === 'string' && e.connection ? { connection: e.connection } : {}),
  };
}

/** One agent's subscription use in one period, for one connection, scope and model. */
type SubscriptionUse = { connection: string; scope?: 'factory' | 'personal'; model: string } & Omit<SubscriptionTokenTotals, 'totalTokens'>;

/** One agent's totals in one UTC day or month, kept as rows arrive so that no read scans history. */
type Totals = {
  /** Every row's spend, `$0` subscription rows included. */
  usd: number;
  /** Priced spend (M5(8)): everything but `$0` subscription rows. */
  priced?: SpendWindow;
  subscriptions: Map<string, SubscriptionUse>;
};

class Period {
  readonly agents = new Map<string, Totals>();
  /** The scope first seen on each connection. */
  readonly scopes = new Map<string, 'factory' | 'personal'>();

  add(agentId: string, usd: number, d: SpendDetail): void {
    let t = this.agents.get(agentId);
    if (!t) this.agents.set(agentId, (t = { usd: 0, subscriptions: new Map() }));
    const [inT, outT, model] = [d.inputTokens ?? 0, d.outputTokens ?? 0, d.model ?? 'unknown'];
    t.usd += usd;
    if (isSubscriptionRow(d)) {
      const connection = d.connection ?? 'unknown';
      if (d.scope && !this.scopes.has(connection)) this.scopes.set(connection, d.scope);
      const key = `${connection}\0${d.scope ?? ''}\0${model}`;
      let u = t.subscriptions.get(key);
      if (!u) t.subscriptions.set(key, (u = { connection, ...(d.scope ? { scope: d.scope } : {}), model, calls: 0, inputTokens: 0, outputTokens: 0 }));
      u.calls += 1;
      u.inputTokens += inT;
      u.outputTokens += outT;
      if (usd === 0) return;
    }
    const w = (t.priced ??= emptyWindow());
    for (const c of [w, (w.byModel[model] ??= { usd: 0, calls: 0, inputTokens: 0, outputTokens: 0 })]) {
      c.usd += usd;
      c.calls += 1;
      c.inputTokens += inT;
      c.outputTokens += outT;
    }
  }
}

const NOTHING = new Period();

/** USD spend per agent and subscription token usage per connection/agent, derived from gatekeeper-egress-attested `llm` ledger rows. */
export class SpendTracker {
  private readonly days = new Map<string, Period>();
  private readonly months = new Map<string, Period>();
  private readonly runs = new Map<string, number>();

  static fromLedger(events: Iterable<LedgerEvent>, trusted: (e: LedgerEvent) => boolean): SpendTracker {
    const t = new SpendTracker();
    for (const e of events) if (e.type === 'llm' && typeof e.costUsd === 'number' && trusted(e)) t.add(e.agentId, e.runId, e.costUsd, e.timestamp, spendDetail(e));
    return t;
  }

  add(agentId: string, runId: string | undefined, usd: number, ts = new Date().toISOString(), detail: SpendDetail = {}) {
    for (const [periods, key] of [[this.days, ts.slice(0, 10)], [this.months, ts.slice(0, 7)]] as const) {
      let p = periods.get(key);
      if (!p) periods.set(key, (p = new Period()));
      p.add(agentId, usd, detail);
    }
    if (runId) {
      const run = `${agentId}\0${runId}`;
      this.runs.set(run, (this.runs.get(run) ?? 0) + usd);
    }
  }

  /**
   * Per-agent priced model spend for the current UTC day and month (`GET /api/v1/spend`).
   * M5(8): `$0` subscription rows are reported apart from priced spend via `subscriptionReport()`; if an admin prices a
   * `factory` subscription `> $0`, its USD spend still appears here while its tokens also appear in `subscriptionReport()`.
   */
  report(now = new Date()): { day: string; month: string; agents: Record<string, { day: SpendWindow; month: SpendWindow }> } {
    const day = now.toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const agents: Record<string, { day: SpendWindow; month: SpendWindow }> = {};
    const today = this.days.get(day) ?? NOTHING;
    for (const [id, t] of (this.months.get(month) ?? NOTHING).agents) {
      if (t.priced) agents[id] = { day: structuredClone(today.agents.get(id)?.priced ?? emptyWindow()), month: structuredClone(t.priced) };
    }
    return { day, month, agents };
  }

  /**
   * M5(8): Subscription token totals per connection and per agent, separate from priced spend. With a `filter` (an
   * owner's view), `connections` holds only `filter.connections`, and `agents` only `filter.agents`, each counting calls
   * on a visible connection or on a `factory` subscription.
   */
  subscriptionReport(now = new Date(), filter?: SubscriptionSpendFilter): SubscriptionSpendReport {
    const day = now.toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const connections: SubscriptionSpendReport['connections'] = {};
    const agents: SubscriptionSpendReport['agents'] = {};
    const collect = (period: Period, window: 'day' | 'month') => {
      for (const [agentId, t] of period.agents) {
        for (const u of t.subscriptions.values()) {
          const allowConn = !filter?.connections || filter.connections.has(u.connection);
          if (allowConn) {
            const scope = period.scopes.get(u.connection);
            const c = (connections[u.connection] ??= { ...(scope ? { scope } : {}), day: emptySubConnectionWindow(), month: emptySubConnectionWindow() })[window];
            for (const w of [c, (c.byModel[u.model] ??= emptySubTotals()), (c.byAgent[agentId] ??= emptySubTotals())]) addUse(w, u);
          }
          if ((!filter?.agents || filter.agents.has(agentId)) && (!filter?.connections || allowConn || u.scope === 'factory')) {
            const a = (agents[agentId] ??= { day: emptySubAgentWindow(), month: emptySubAgentWindow() })[window];
            for (const w of [a, (a.byModel[u.model] ??= emptySubTotals()), (a.byConnection[u.connection] ??= emptySubTotals())]) addUse(w, u);
          }
        }
      }
    };
    collect(this.months.get(month) ?? NOTHING, 'month');
    collect(this.days.get(day) ?? NOTHING, 'day');
    return { day, month, connections, agents };
  }

  /** Total tokens (`inputTokens + outputTokens`) used by `agentId` on subscription `connection` during `utcDay` (`YYYY-MM-DD`). */
  connectionAgentDayTokens(connection: string, agentId: string, utcDay = new Date().toISOString().slice(0, 10)): number {
    let total = 0;
    for (const u of this.days.get(utcDay)?.agents.get(agentId)?.subscriptions.values() ?? []) {
      if (u.connection === connection) total += u.inputTokens + u.outputTokens;
    }
    return total;
  }

  /** Model spend per agent for one UTC month (`YYYY-MM`), e.g. the previous month for the spend report. */
  monthByAgent(month: string): Record<string, number> {
    return Object.fromEntries([...(this.months.get(month) ?? NOTHING).agents].map(([id, t]) => [id, t.usd]));
  }

  get(agentId: string, runId: string | undefined, now = new Date()): Spend {
    const day = now.toISOString().slice(0, 10);
    return {
      run: (runId && this.runs.get(`${agentId}\0${runId}`)) || 0,
      day: this.days.get(day)?.agents.get(agentId)?.usd ?? 0,
      month: this.months.get(day.slice(0, 7))?.agents.get(agentId)?.usd ?? 0,
    };
  }
}

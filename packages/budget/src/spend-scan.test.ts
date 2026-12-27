// Kept totals must be what a scan of every row gives.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SpendTracker, type SpendDetail, type SubscriptionSpendFilter } from './spend.js';

type Row = { agentId: string; runId?: string; ts: string; usd: number } & SpendDetail;
const isSub = (r: Row) => r.credentialMode === 'subscription' || Boolean(r.connection);

/** The straightforward answer, from the rows. */
const scan = {
  get(rows: Row[], agentId: string, runId: string | undefined, day: string) {
    const out = { run: 0, day: 0, month: 0 };
    for (const r of rows) {
      if (r.agentId !== agentId) continue;
      if (runId && r.runId === runId) out.run += r.usd;
      if (r.ts.startsWith(day.slice(0, 7))) out.month += r.usd;
      if (r.ts.startsWith(day)) out.day += r.usd;
    }
    return out;
  },
  priced(rows: Row[], period: string) {
    const out: Record<string, { usd: number; calls: number; inputTokens: number; outputTokens: number; byModel: Record<string, unknown> }> = {};
    for (const r of rows) {
      if (!r.ts.startsWith(period) || (isSub(r) && r.usd === 0)) continue;
      const a = (out[r.agentId] ??= { usd: 0, calls: 0, inputTokens: 0, outputTokens: 0, byModel: {} });
      const m = (a.byModel[r.model ?? 'unknown'] ??= { usd: 0, calls: 0, inputTokens: 0, outputTokens: 0 }) as typeof a;
      for (const w of [a, m]) (w.usd += r.usd), (w.calls += 1), (w.inputTokens += r.inputTokens ?? 0), (w.outputTokens += r.outputTokens ?? 0);
    }
    return out;
  },
  subs(rows: Row[], period: string, key: (r: Row) => string, keep: (r: Row) => boolean) {
    const out: Record<string, { calls: number; totalTokens: number }> = {};
    for (const r of rows) {
      if (!r.ts.startsWith(period) || !isSub(r) || !keep(r)) continue;
      const w = (out[key(r)] ??= { calls: 0, totalTokens: 0 });
      w.calls += 1;
      w.totalTokens += (r.inputTokens ?? 0) + (r.outputTokens ?? 0);
    }
    return out;
  },
};

/** A small seeded generator, so a failure can be repeated. */
function random(seed: number) {
  let x = seed;
  const next = () => ((x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  return { next, pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] };
}

describe('SpendTracker keeps the totals a scan gives', () => {
  it('on random histories', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const { next, pick } = random(seed);
      const rows: Row[] = [];
      const t = new SpendTracker();
      const agents = ['ada', 'bea', 'cal', 'dot'];
      const scopeOf: Record<string, 'factory' | 'personal'> = { c1: 'factory', c2: 'personal', c3: 'factory' };
      for (let i = 0; i < 400; i++) {
        const connection = pick([undefined, undefined, 'c1', 'c2', 'c3']);
        const r: Row = {
          agentId: pick(agents), runId: pick([undefined, 'r1', 'r2', 'r3']), ts: `2026-${pick(['09', '10'])}-0${1 + Math.floor(next() * 5)}T0${i % 10}:00:00.000Z`,
          usd: pick([0, 0, 1.1, 0.07, 3.3333]), model: pick([undefined, 'm1', 'm2']), inputTokens: pick([undefined, 5, 70]), outputTokens: pick([undefined, 1, 9]),
          ...(connection ? { connection, scope: scopeOf[connection], credentialMode: 'subscription' as const } : {}),
        };
        rows.push(r);
        const { agentId, runId, ts, usd, ...detail } = r;
        t.add(agentId, runId, usd, ts, detail);
      }
      for (const day of ['2026-09-03', '2026-10-01', '2026-10-05', '2026-11-01']) {
        const now = new Date(`${day}T12:00:00.000Z`);
        const month = day.slice(0, 7);
        for (const a of [...agents, 'nobody']) for (const run of [undefined, 'r1', 'r3', 'none']) assert.deepEqual(t.get(a, run, now), scan.get(rows, a, run, day), `seed ${seed}`);
        const report = t.report(now);
        assert.deepEqual(Object.fromEntries(Object.entries(report.agents).map(([k, w]) => [k, w.month])), scan.priced(rows, month));
        const days = scan.priced(rows, day);
        for (const [k, w] of Object.entries(report.agents)) if (days[k]) assert.deepEqual(w.day, days[k]);
        for (const filter of [undefined, { connections: new Set(['c2']), agents: new Set(['ada', 'bea']) }, { agents: new Set(['cal']) }] as Array<SubscriptionSpendFilter | undefined>) {
          const s = t.subscriptionReport(now, filter);
          const conn = (r: Row) => !filter?.connections || filter.connections.has(r.connection!);
          const agent = (r: Row) => (!filter?.agents || filter.agents.has(r.agentId)) && (!filter?.connections || conn(r) || r.scope === 'factory');
          for (const [window, period] of [['month', month], ['day', day]] as const) {
            const brief = (o: Record<string, Record<'day' | 'month', { calls: number; totalTokens: number }>>) =>
              Object.fromEntries(Object.entries(o).filter(([, w]) => w[window].calls).map(([k, w]) => [k, { calls: w[window].calls, totalTokens: w[window].totalTokens }]));
            assert.deepEqual(brief(s.connections), scan.subs(rows, period, (r) => r.connection!, conn));
            assert.deepEqual(brief(s.agents), scan.subs(rows, period, (r) => r.agentId, agent));
          }
          for (const [id, c] of Object.entries(s.connections)) assert.equal(c.scope, scopeOf[id]);
        }
        assert.deepEqual(t.monthByAgent(month), Object.fromEntries(agents.filter((a) => rows.some((r) => r.agentId === a && r.ts.startsWith(month))).map((a) => [a, scan.get(rows, a, undefined, `${month}-01`).month])));
        assert.equal(t.connectionAgentDayTokens('c1', 'ada', day), scan.subs(rows, day, () => 'x', (r) => r.connection === 'c1' && r.agentId === 'ada').x?.totalTokens ?? 0);
      }
    }
  });
});

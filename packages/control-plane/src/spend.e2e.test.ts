import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker, type CloudCostSource, type ComputeSource, type CostAllocation } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createTreasury } from './spend.js';
import type { AgentRecord } from '@beercanlabs/factory-registrar';

const KEY = 'spend-e2e-run-token-key-0123456789abcdef';
const ADMIN = 'admin-spend-e2e';
const VIEWER = 'viewer-spend-e2e';
const GATEKEEPER_EGRESS = 'gatekeeper-egress-spend-e2e';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

async function call(port: number, path: string, method = 'GET', token?: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}

const agent = (id: string): AgentRecord => ({
  id,
  name: id,
  role: 'test',
  state: 'SLEEPING',
  provider: 'local',
  artifact: '',
  requires: [],
  ungated: [],
  gated: [],
  triggers: [{ type: 'http', path: '/run' }],
  memoryPrefix: id,
  dir: `/tmp/${id}`,
});

describe('GET /api/v1/spend (TSK-045, E7 explicit grant)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const ledger = new MemoryLedger();
  const runTokens = new RunTokens(KEY);
  const tokenFor = async (agentId: string, runState: 'WORKING' | 'DONE') => {
    const run = state.runs.create({ agentId, state: runState, actor: 'test', trigger: 'test' });
    return { run, token: await runTokens.mint({ runId: run.runId, agentId }) };
  };

  before(async () => {
    state = {
      agents: new Map<string, AgentRecord>(),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
        { name: 'gatekeeper-egress', token: GATEKEEPER_EGRESS, roles: ['gatekeeper-egress'] },
      ]),
      version: '0.1.0-test',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: new PolicyStore(undefined, { routes: ['models'], tools: { 'factory-spend': { allow: '*' } } }),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set<string>(),
    } as FactoryState;
    for (const id of ['finley', 'castle', 'donna']) state.agents.set(id, agent(id));
    state.policies.set('finley', { routes: ['models'], tools: { 'factory-spend': { allow: '*' } } });
    state.policies.set('castle', { routes: ['models', 'github'] });
    cp = createFactoryServer(state);
    port = await listen(cp);

    // Two metered model calls by donna, attested by the gatekeeper-egress (the same path production uses).
    const { run } = await tokenFor('donna', 'WORKING');
    for (const [model, inT, outT, usd] of [['claude-sonnet-4-5', 1000, 200, 0.006], ['claude-haiku-4-5', 500, 100, 0.001]] as const) {
      const r = await call(port, '/api/v1/ledger', 'POST', GATEKEEPER_EGRESS, {
        agentId: 'donna', runId: run.runId, type: 'llm', actor: 'run:donna', model, inputTokens: inT, outputTokens: outT, costUsd: usd,
      });
      assert.ok(r.status < 300, r.text);
    }
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
  });

  it('a live run whose policy grants factory-spend reads per-agent spend by model, and the read is ledgered', async () => {
    const { run, token } = await tokenFor('finley', 'WORKING');
    const r = await call(port, '/api/v1/spend', 'GET', token);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.currency, 'USD');
    const d = r.body.agents.donna;
    assert.equal(d.day.calls, 2);
    assert.equal(d.month.calls, 2);
    assert.equal(d.day.usd, 0.007);
    assert.equal(d.day.inputTokens, 1500);
    assert.equal(d.day.outputTokens, 300);
    assert.deepEqual(d.day.byModel['claude-sonnet-4-5'], { usd: 0.006, calls: 1, inputTokens: 1000, outputTokens: 200 });
    assert.equal(r.body.totalUsd.day, 0.007);
    assert.ok(!r.text.includes('messages') && !r.text.includes('prompt'));
    const row = ledger.query().find((e) => e.action === 'SPEND_READ' && e.runId === undefined && e.actor === `run:finley:${run.runId}`);
    assert.ok(row, 'SPEND_READ not ledgered');
  });

  it('a live run without the grant is 403, even when the factory fallback policy has it', async () => {
    const castle = await tokenFor('castle', 'WORKING');
    assert.equal((await call(port, '/api/v1/spend', 'GET', castle.token)).status, 403);
    // hydra has no admin-set policy: the fallback (which lists factory-spend) must not grant it.
    state.agents.set('hydra', agent('hydra'));
    const hydra = await tokenFor('hydra', 'WORKING');
    assert.equal((await call(port, '/api/v1/spend', 'GET', hydra.token)).status, 403);
  });

  it('a dead run token is 401', async () => {
    const { token } = await tokenFor('finley', 'DONE');
    assert.equal((await call(port, '/api/v1/spend', 'GET', token)).status, 401);
  });

  it('GAP-551: model spend by what started the work matches the ledger to the cent and says what is not conversation', async () => {
    const start = (over: Record<string, unknown>) => state.runs.create({ agentId: 'donna', state: 'WORKING', actor: 'test', trigger: 'conversation', ...over } as never);
    const charge = async (runId: string, costUsd: number, over: Record<string, unknown> = {}, token = GATEKEEPER_EGRESS) => {
      const r = await call(port, '/api/v1/ledger', 'POST', token, { agentId: 'donna', runId, type: 'llm', actor: 'run:donna', model: 'm', inputTokens: 1, outputTokens: 1, costUsd, ...over });
      assert.ok(r.status < 300, r.text);
    };
    const chat = start({});
    const schedule = start({ trigger: 'schedule' });
    await charge(chat.runId, 0.61);
    await charge(chat.runId, 0.05, { work: 'background' });
    await charge(schedule.runId, 0.2, { work: 'conversation' }); // the run record decides, not the row
    await charge(schedule.runId, 0.02, { work: 'background' });
    await charge(start({ trigger: 'subagent', parentRunId: schedule.runId, parentAgentId: 'donna' }).runId, 0.1);
    await charge(start({ trigger: 'agent' }).runId, 0.03);
    await charge(start({ trigger: 'webhook' }).runId, 0.04);
    await charge(start({ trigger: 'smoke' }).runId, 0.07);
    // A row from before rows carried their kind, whose run is gone.
    ledger.append({ timestamp: new Date().toISOString(), agentId: 'donna', type: 'llm', runId: 'gone', costUsd: 0.015 });

    const r = await call(port, '/api/v1/spend/work', 'GET', VIEWER);
    assert.equal(r.status, 200, r.text);
    const usd = Object.fromEntries(Object.entries(r.body.byWork as Record<string, { usd: number }>).filter(([, w]) => w.usd > 0).map(([k, w]) => [k, w.usd]));
    // The two calls made before the tests came from a run with a trigger the factory does not name.
    assert.deepEqual(usd, { conversation: 0.61, schedule: 0.22, background: 0.05, helper: 0.1, agent: 0.03, event: 0.04, checks: 0.07, other: 0.007, unknown: 0.015 });
    const rows = ledger.query().filter((e) => e.type === 'llm' && typeof e.costUsd === 'number');
    assert.equal(r.body.totalUsd.toFixed(2), rows.reduce((n, e) => n + e.costUsd!, 0).toFixed(2));
    assert.equal(r.body.calls, rows.length);
    assert.deepEqual(r.body.notConversation, { usd: 0.532, share: 0.4658 });
    assert.ok(ledger.query().some((e) => e.action === 'SPEND_WORK_READ'));

    assert.equal((await call(port, '/api/v1/spend/work?period=last', 'GET', VIEWER)).body.totalUsd, 0);
    assert.equal((await call(port, '/api/v1/spend/work?period=year', 'GET', VIEWER)).status, 400);
    assert.equal((await call(port, '/api/v1/spend/work')).status, 401);
    assert.equal((await call(port, '/api/v1/spend/work', 'GET', (await tokenFor('castle', 'WORKING')).token)).status, 403);
    assert.equal((await call(port, '/api/v1/spend/work', 'GET', (await tokenFor('finley', 'WORKING')).token)).status, 200);
  });

  it('viewer principals may read; anonymous callers may not', async () => {
    assert.equal((await call(port, '/api/v1/spend', 'GET', VIEWER)).status, 200);
    assert.equal((await call(port, '/api/v1/spend', 'GET', ADMIN)).status, 200);
    assert.equal((await call(port, '/api/v1/spend')).status, 401);
    assert.equal((await call(port, '/api/v1/spend', 'GET', 'not-a-token')).status, 401);
  });
});

describe('Treasurer endpoints (/report, /compute, /budgets) (DESIGN_AUTHORITY §6.15)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const ledger = new MemoryLedger();
  const runTokens = new RunTokens(KEY);

  let attachedAllocation: CostAllocation | undefined;
  const mockCloud: CloudCostSource = {
    provider: 'aws',
    costs: async (window) => ({
      provider: 'aws',
      start: window.start,
      end: window.end,
      lines: [
        { recordType: 'Usage', service: 'Amazon Elastic Compute Cloud - Compute', usd: 40 },
        { recordType: 'Usage', service: 'Amazon Bedrock Edition', usd: 10 },
        { recordType: 'Credit', service: 'Amazon Elastic Compute Cloud - Compute', usd: -50 },
      ],
      usage: [
        { service: 'Amazon Elastic Compute Cloud - Compute', usageType: 'BoxUsage:t4g.small', usd: 40, quantity: 720 },
        { service: 'Amazon Bedrock Edition', usageType: 'BedrockUsage', usd: 10, quantity: 100 },
      ],
      ...(attachedAllocation ? { allocation: attachedAllocation } : {}),
    }),
  };

  const mockCompute: ComputeSource = {
    provider: 'aws',
    cluster: 'factory-prod-cluster',
    inventory: async () => ({
      provider: 'aws',
      cluster: 'factory-prod-cluster',
      services: [
        { name: 'control-plane', group: 'service:control-plane', running: 1, vcpu: 0.5, memoryGb: 1, spot: false },
      ],
      tasks: [
        { taskArn: 'arn:task:1', group: 'agent-finley', status: 'RUNNING', vcpu: 0.25, memoryGb: 0.5, spot: true, startedAt: new Date(Date.now() - 3600_000).toISOString() },
        { taskArn: 'arn:task:2', group: 'agent-ghost', status: 'RUNNING', vcpu: 0.25, memoryGb: 0.5, spot: false, startedAt: new Date(Date.now() - 7200_000).toISOString() },
      ],
    }),
  };

  const tokenFor = async (agentId: string, runState: 'WORKING' | 'DONE') => {
    const run = state.runs.create({ agentId, state: runState, actor: 'test', trigger: 'test' });
    return { run, token: await runTokens.mint({ runId: run.runId, agentId }) };
  };

  before(async () => {
    const treasury = createTreasury({ cloud: mockCloud, compute: mockCompute });
    treasury.budgets.set({ totalMonthUsd: 300 }, 'system');
    state = {
      agents: new Map<string, AgentRecord>(),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
      ]),
      version: '0.1.0-test',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      treasury,
      approvals: new ApprovalStore(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set<string>(),
    } as FactoryState;

    for (const id of ['finley', 'castle']) state.agents.set(id, agent(id));
    state.policies.set('finley', { routes: ['models'], tools: { 'factory-spend': { allow: '*' } } });
    state.policies.set('castle', { routes: ['models'] });

    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
  });

  it('GET /api/v1/spend/report builds report, splits gross vs credits, and ledgers read', async () => {
    const r = await call(port, '/api/v1/spend/report', 'GET', VIEWER);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.period.period, 'current');
    assert.equal(r.body.currency, 'USD');
    assert.equal(r.body.totals.infraGrossUsd, 40);
    assert.equal(r.body.totals.creditsUsd, -50);
    assert.equal(r.body.totals.netUsd, -10);
    assert.ok(r.body.budgets);
    assert.equal(r.body.allocation.costCenter, 'beercanlabs');
    assert.equal(r.body.allocation.source, 'cost-explorer-fallback');
    assert.equal(r.body.allocation.totalUsd, 50);
    assert.equal(r.body.allocation.untaggedUsd, 50);
    assert.equal(r.body.allocation.taggedUsd, 0);
    assert.deepEqual(r.body.allocation.bySubCenter, [{ subCenter: 'untagged', usd: 50 }]);
    assert.deepEqual(r.body.allocation.backfill, []);
    assert.equal(r.text.includes('secretAccessKey'), false);
    assert.equal(r.text.includes('AKIA'), false);

    const log = ledger.query().find((e) => e.action === 'SPEND_REPORT_READ');
    assert.ok(log, 'SPEND_REPORT_READ not logged');
  });

  it('passes a Data Export allocation through and does not mark a backfill applied', async () => {
    attachedAllocation = {
      costCenter: 'beercanlabs',
      source: 'aws-data-export',
      totalUsd: 6.5,
      taggedUsd: 2,
      untaggedUsd: 4.5,
      taggedFraction: 0.3077,
      centerCoverage: 1,
      bySubCenter: [{ subCenter: 'agent-factory', usd: 2 }, { subCenter: 'untagged', usd: 4.5 }],
      byService: [{ service: 'Amazon Elastic Container Service', usd: 2, taggedUsd: 2, untaggedUsd: 0 }],
      byProject: [{ project: 'agent-factory', usd: 2 }],
      byTag: { 'cost-center': [{ value: 'beercanlabs', usd: 2 }], project: [], env: [], owner: [] },
      backfill: [{
        status: 'proposed',
        applied: false,
        queuedFor: 'dale',
        reason: 'missing-cost-center',
        service: 'Amazon Virtual Private Cloud',
        resourceId: null,
        observedCostCenter: null,
        proposedTags: { 'cost-center': 'beercanlabs' },
        usd: 4,
      }],
      backfillTruncated: false,
      notes: ['Every dollar is mapped to cost center beercanlabs.'],
    };
    try {
      const r = await call(port, '/api/v1/spend/report?period=last', 'GET', VIEWER);
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.allocation.source, 'aws-data-export');
      assert.equal(r.body.allocation.byProject[0].project, 'agent-factory');
      assert.equal(r.body.allocation.backfill[0].applied, false);
      assert.equal(r.body.allocation.backfill[0].queuedFor, 'dale');
      assert.equal(r.text.includes('secretAccessKey'), false);
    } finally {
      attachedAllocation = undefined;
    }
  });

  it('GET /api/v1/spend/report?period=last queries previous month', async () => {
    const r = await call(port, '/api/v1/spend/report?period=last', 'GET', VIEWER);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.period.period, 'last');
  });

  it('GET /api/v1/spend/report?period=invalid returns 400', async () => {
    const r = await call(port, '/api/v1/spend/report?period=tomorrow', 'GET', VIEWER);
    assert.equal(r.status, 400);
  });

  it('live run with factory-spend can read report; run without it is 403', async () => {
    const finley = await tokenFor('finley', 'WORKING');
    const rAllowed = await call(port, '/api/v1/spend/report', 'GET', finley.token);
    assert.equal(rAllowed.status, 200);

    const castle = await tokenFor('castle', 'WORKING');
    const rDenied = await call(port, '/api/v1/spend/report', 'GET', castle.token);
    assert.equal(rDenied.status, 403);
  });

  it('GET /api/v1/spend/compute reports house services, tasks, spot awareness, and orphans', async () => {
    const r = await call(port, '/api/v1/spend/compute', 'GET', VIEWER);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.cluster, 'factory-prod-cluster');
    assert.equal(r.body.services.length, 1);
    assert.equal(r.body.services[0].name, 'control-plane');
    assert.ok(r.body.houseMonthlyUsd > 0);

    const tasks = r.body.agentTasks;
    assert.equal(tasks.length, 2);
    const finleyTask = tasks.find((t: any) => t.agentId === 'finley');
    assert.ok(finleyTask);
    assert.equal(finleyTask.spot, true);
    // ghost agent is not registered: orphan
    const ghostTask = tasks.find((t: any) => t.agentId === 'ghost');
    assert.ok(ghostTask);
    assert.equal(ghostTask.orphan, true);

    const log = ledger.query().find((e) => e.action === 'SPEND_COMPUTE_READ');
    assert.ok(log, 'SPEND_COMPUTE_READ not logged');
  });

  it('GET /api/v1/spend/budgets returns current and history', async () => {
    const r = await call(port, '/api/v1/spend/budgets', 'GET', VIEWER);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.current.budgets.totalMonthUsd, 300);
    assert.equal(r.body.history.length, 1);

    const log = ledger.query().find((e) => e.action === 'SPEND_BUDGETS_READ');
    assert.ok(log, 'SPEND_BUDGETS_READ not logged');
  });

  it('PUT /api/v1/spend/budgets enforces admin role and updates budget', async () => {
    const viewerAttempt = await call(port, '/api/v1/spend/budgets', 'PUT', VIEWER, { totalMonthUsd: 500 });
    assert.equal(viewerAttempt.status, 403);

    const badPayload = await call(port, '/api/v1/spend/budgets', 'PUT', ADMIN, { totalMonthUsd: -50 });
    assert.equal(badPayload.status, 400);

    const okUpdate = await call(port, '/api/v1/spend/budgets', 'PUT', ADMIN, { totalMonthUsd: 450 });
    assert.equal(okUpdate.status, 200, okUpdate.text);
    assert.equal(okUpdate.body.version, 2);
    assert.equal(okUpdate.body.budgets.totalMonthUsd, 450);

    const afterRead = await call(port, '/api/v1/spend/budgets', 'GET', VIEWER);
    assert.equal(afterRead.body.current.budgets.totalMonthUsd, 450);

    const log = ledger.query().find((e) => e.action === 'FACTORY_BUDGET_SET');
    assert.ok(log, 'FACTORY_BUDGET_SET not logged');
  });

  it('setting a budget that is already crossed emits a budget.alert event', async () => {
    // Current spend in mock is $40 infra + $10 bedrock = $50 total gross.
    // Setting budget to $40 means gross spend $50 exceeds 100% of budget.
    const res = await call(port, '/api/v1/spend/budgets', 'PUT', ADMIN, { totalMonthUsd: 40 });
    assert.equal(res.status, 200);

    const alerts = ledger.query().filter((e) => e.type === 'budget.alert');
    assert.ok(alerts.length > 0, 'No budget.alert emitted');
    assert.ok(alerts.some((a) => a.action?.includes('FACTORY_BUDGET_TOTAL')));
  });
});


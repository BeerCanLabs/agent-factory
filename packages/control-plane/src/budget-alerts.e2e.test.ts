// TSK-690 (GAP-529, E4): one budget alert the first time an agent is refused in each budget period.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { FileRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import type { AgentRecord } from '@beercanlabs/factory-registrar';
import { createFactoryServer, type FactoryState } from './app.js';

const ADMIN = 'admin-budget-alerts';
const EGRESS = 'egress-budget-alerts';
type Limits = { perRun?: number; perDay?: number; perMonth?: number };

let dir: string;
let state: FactoryState;
let server: http.Server;
let port: number;

/** A control plane over the same files, as it is after a restart. */
async function boot(limits: Limits) {
  const ledger = new FileLedger(join(dir, 'ledger.jsonl'));
  const agent = (id: string) => ({
    id, name: id, role: 'r', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [],
    triggers: [{ type: 'http', path: '/run' }], memoryPrefix: id, dir: join(dir, id),
  }) as unknown as AgentRecord;
  const policies = new PolicyStore();
  policies.set('ada', { routes: [], budgetUsd: limits });
  state = {
    agents: new Map(['ada', 'bea', 'finops-officer'].map((id) => [id, agent(id)])),
    ledger,
    auth: bearerAuth([
      { name: 'admin', token: ADMIN, roles: ['admin'] },
      { name: 'gatekeeper-egress', token: EGRESS, roles: ['gatekeeper-egress'] },
    ]),
    version: 'test',
    providers: [envProvider({})],
    runtime: noopRuntime(),
    runs: new FileRunStore(join(dir, 'runs')),
    runTokens: new RunTokens('budget-alerts-run-token-key-0123456789'),
    callbacks: { allowedProtocols: ['http:'], allowedHostnames: [], allowPrivateIps: true },
    policies,
    spend: SpendTracker.fromLedger(ledger.query(), () => true),
    approvals: new ApprovalStore(),
    idleMs: 0,
    idleTimers: new Map(),
    secretValues: new Set<string>(),
  } as unknown as FactoryState;
  server = createFactoryServer(state);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
}
const stop = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
const post = async (path: string, token: string, body?: unknown) =>
  (await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body ?? {}) })).status;
const wake = () => post('/api/v1/agents/ada/wake', ADMIN);
/** The gatekeeper-egress's own refusal row. */
const egressRefuses = (row: Record<string, unknown>) => post('/api/v1/ledger', EGRESS, { type: 'action', action: 'EGRESS_DENIED_BUDGET_EXCEEDED', ...row });
const alerts = () => state.ledger.query().filter((e) => e.type === 'budget.alert').map((e) => [e.agentId, e.action, e.runId ?? null]);
const run = (over: Record<string, unknown> = {}) => state.runs.create({ agentId: 'ada', state: 'WORKING', actor: 'test', trigger: 'manual', ...over } as never);

describe('E4: a budget alert at the first refusal in each budget period', { concurrency: false }, () => {
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'budget-alerts-')); });
  afterEach(stop);

  it('an agent with no budget is refused twice and alerts once, and once after a restart too', async () => {
    await boot({ perDay: 0 });
    assert.equal(await wake(), 402);
    assert.equal(await wake(), 402);
    assert.equal(await post('/api/v1/agents/ada/conversation', ADMIN, { message: 'hi' }), 402);
    assert.deepEqual(alerts(), [['ada', 'BUDGET_PERDAY_EXCEEDED', null]]);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(state.runs.list({ agentId: 'finops-officer' }).length, 1, 'the alert is routed as every budget alert is');
    await stop();
    await boot({ perDay: 0 });
    assert.equal(await wake(), 402);
    assert.equal(alerts().length, 1);
  });

  it('alerts again in the next day, and in the next month', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-30T12:00:00Z') });
    await boot({ perDay: 0 });
    await wake();
    t.mock.timers.setTime(Date.parse('2026-12-31T12:00:00Z'));
    await wake();
    await wake();
    assert.equal(alerts().length, 2);
    state.policies.set('ada', { routes: [], budgetUsd: { perMonth: 0 } });
    await wake();
    await wake();
    t.mock.timers.setTime(Date.parse('2027-01-01T12:00:00Z'));
    await wake();
    assert.deepEqual(alerts().map((a) => a[1]).slice(2), ['BUDGET_PERMONTH_EXCEEDED', 'BUDGET_PERMONTH_EXCEEDED']);
  });

  it('a refusal by the gatekeeper-egress alerts once per run for the run limit, and names the window it was refused for', async () => {
    await boot({ perRun: 5, perDay: 50 });
    const [one, two] = [run(), run()];
    for (const r of [one, one, two]) await egressRefuses({ agentId: 'ada', runId: r.runId, reason: 'per_run' });
    assert.deepEqual(alerts(), [['ada', 'BUDGET_PERRUN_EXCEEDED', one.runId], ['ada', 'BUDGET_PERRUN_EXCEEDED', two.runId]]);
    await egressRefuses({ agentId: 'ada', runId: two.runId, reason: 'per_day' });
    assert.equal(alerts().length, 3);
  });

  it('a refusal that names no window alerts once a day', async () => {
    await boot({ perRun: 5, perDay: 50 });
    const [one, two] = [run(), run()];
    for (const r of [one, one, two]) await egressRefuses({ agentId: 'ada', runId: r.runId, reason: 'blocked' });
    assert.deepEqual(alerts(), [['ada', 'BUDGET_EXCEEDED', one.runId]]);
  });

  it('a period whose limit already raised its alert gets no second one for a refusal', async () => {
    await boot({ perDay: 1 });
    const r = run();
    assert.equal(await post('/api/v1/ledger', EGRESS, { agentId: 'ada', runId: r.runId, type: 'llm', costUsd: 2 }), 201);
    assert.equal(alerts().length, 1);
    await egressRefuses({ agentId: 'ada', runId: r.runId });
    await wake();
    assert.equal(alerts().length, 1);
  });

  it('a helper\'s refusal alerts for the agent that pays', async () => {
    await boot({ perDay: 0 });
    const parent = run();
    const helper = run({ agentId: 'bea', parentAgentId: 'ada', parentRunId: parent.runId });
    await egressRefuses({ agentId: 'bea', runId: helper.runId, action: 'EGRESS_DENIED_SUPERVISING_AGENT_OUT_OF_BUDGET' });
    assert.deepEqual(alerts(), [['ada', 'BUDGET_PERDAY_EXCEEDED', parent.runId]]);
  });

  it('an activation check has a limit of its own and alerts nobody', async () => {
    await boot({ perDay: 5 });
    await egressRefuses({ agentId: 'ada', runId: run({ trigger: 'smoke' }).runId });
    assert.deepEqual(alerts(), []);
  });
});

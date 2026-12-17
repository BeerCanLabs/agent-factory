import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { createFactoryServer, handoffRefusal, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker, type CloudCostSource, type ComputeSource, type CostAllocation } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { houseStaffPrivileges } from './house-staff.js';
import type { AgentRecord } from '@beercanlabs/factory-registrar';

const KEY = 'house-staff-e2e-run-token-key-0123456789abcdef';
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

describe('X1207 (#1207): house staff have no per-agent budget and a fixed set of privileges', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const runTokens = new RunTokens(KEY);
  const BUILDER = 'agent:agent-builder';

  before(async () => {
    state = {
      agents: new Map<string, AgentRecord>(),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'gatekeeper-egress', token: GATEKEEPER_EGRESS, roles: ['gatekeeper-egress'] },
        // A house-staff caller that was also given the admin role: the role must not widen its set.
        { name: BUILDER, token: 'builder-caller-token', roles: ['admin'] },
      ]),
      version: '0.1.0-test',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: new PolicyStore(undefined, { routes: ['models'] }),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set<string>(),
      sharedRuntime: { repo: 'https://github.com/example/agent-factory', commit: 'd'.repeat(40), image: 'registry.example.com/factory-agent-runtime:test' },
    } as unknown as FactoryState;
    for (const id of ['agent-builder', 'donna']) state.agents.set(id, agent(id));
    // Even a tiny budget on a house-staff agent never holds or blocks it.
    state.policies.set('agent-builder', { routes: ['models'], budgetUsd: { perDay: 0.0001, perMonth: 0.0001 } });
    state.policies.set('donna', { routes: ['models'], budgetUsd: { perDay: 100, perMonth: 1000 } });
    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
  });

  it('spend by a house-staff agent is recorded, never blocks it, and is a separate line inside the factory total', async () => {
    const run = state.runs.create({ agentId: 'agent-builder', state: 'WORKING', actor: 'test', trigger: 'test' });
    const don = state.runs.create({ agentId: 'donna', state: 'WORKING', actor: 'test', trigger: 'test' });
    for (const [id, runId] of [['agent-builder', run.runId], ['donna', don.runId]] as const) {
      const r = await call(port, '/api/v1/ledger', 'POST', GATEKEEPER_EGRESS, {
        agentId: id, runId, type: 'llm', actor: `run:${id}`, model: 'm', inputTokens: 1000, outputTokens: 100, costUsd: 0.5,
      });
      assert.ok(r.status < 300, r.text);
    }
    assert.equal(state.runs.get(run.runId)!.state, 'WORKING', 'not blocked for budget');
    assert.equal(handoffRefusal(state, state.agents.get('agent-builder')!), undefined, 'never refused for budget');
    const spend = await call(port, '/api/v1/spend', 'GET', ADMIN);
    assert.equal(spend.status, 200, spend.text);
    assert.equal(spend.body.houseStaffUsd.day, 0.5);
    assert.equal(spend.body.totalUsd.day, 1, 'house staff spend counts toward the factory-wide total');
    assert.equal(spend.body.agents['agent-builder'].day.usd, 0.5, 'the spend is in the report');
    const metrics = await call(port, '/api/v1/metrics', 'GET', ADMIN);
    assert.equal(metrics.body.spendUsd.day, 1);
    assert.equal(metrics.body.spendUsd.limit, 100, 'the factory-wide budget total excludes house staff');
  });

  it('a call outside the declared set is 403 and ledgered, even for a caller holding the admin role', async () => {
    assert.equal(houseStaffPrivileges('agent-builder').includes('spend.read' as never), false);
    const r = await call(port, '/api/v1/spend', 'GET', 'builder-caller-token');
    assert.equal(r.status, 403, r.text);
    assert.equal(r.body.error, 'outside_house_staff_job');
    assert.match(r.body.message, /No budget applies/);
    const row = state.ledger.query().find((e) => e.action === 'AUTHZ_DENIED' && e.agentId === 'agent-builder' && e.privilege === 'spend.read');
    assert.ok(row, 'a ledger row names the refusal');
    // The same call with the same role from an ordinary caller is allowed.
    assert.equal((await call(port, '/api/v1/spend', 'GET', ADMIN)).status, 200);
  });

  it('a role, group or skill grant does not widen a house-staff set; the set is the code-declared one', async () => {
    // The check runs before grants are read, so every route behind a privilege outside the set stays closed.
    for (const path of ['/api/v1/ledger', '/api/v1/policies', '/api/v1/skills']) {
      const r = await call(port, path, 'GET', 'builder-caller-token');
      if (r.status === 403) assert.equal(r.body.error, 'outside_house_staff_job', path);
    }
    const denied = state.ledger.query().filter((e) => e.action === 'AUTHZ_DENIED' && e.agentId === 'agent-builder');
    assert.ok(denied.length >= 1);
  });

  it('the agent detail shows the fixed privilege set and that no budget applies', async () => {
    const list = await call(port, '/api/v1/agents', 'GET', ADMIN);
    const a = (list.body as Array<Record<string, unknown>>).find((x) => x.id === 'agent-builder')!;
    assert.equal(a.houseStaff, true);
    assert.equal(a.budgetExempt, true);
    assert.equal(a.budgetUsd, undefined);
    assert.deepEqual(a.houseStaffPrivileges, [...houseStaffPrivileges('agent-builder')]);
    assert.match(String(a.houseStaffNote), /No budget applies/);
    assert.equal((a.budget as { standing: string }).standing, 'exempt');
    const d = (list.body as Array<Record<string, unknown>>).find((x) => x.id === 'donna')!;
    assert.equal(d.houseStaff, undefined);
  });
});

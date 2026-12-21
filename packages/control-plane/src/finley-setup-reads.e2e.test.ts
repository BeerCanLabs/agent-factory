// GAP-414: after the Factory Manager hands budgets, budget approvers, and roles to Chuck,
// Chuck can read those values without a write and without a confirmation.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore, FileDocBackend, GrantStore, PrincipalStore, type GrantsDoc, type PrincipalsDoc } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { createTreasury } from './spend.js';
import { houseStaffPrivileges } from './house-staff.js';
import type { AgentRecord } from '@beercanlabs/factory-registrar';

const ADMIN = 'admin-finley-reads-token';
const KEY = 'finley-reads-run-token-key-0123456789ab';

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

async function call(port: number, path: string, method: string, token?: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}

describe('GAP-414: Chuck can read budgets, budget approvers, and roles', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let dir: string;
  let state: FactoryState;
  const runTokens = new RunTokens(KEY);

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'finley-setup-reads-'));
    const principals = await PrincipalStore.open(new FileDocBackend<PrincipalsDoc>(join(dir, 'principals.json')));
    const grants = await GrantStore.open(new FileDocBackend<GrantsDoc>(join(dir, 'grants.json')), { principals });
    const treasury = createTreasury({
      cloud: { provider: 'aws', costs: async (w: { start: string; end: string }) => ({ provider: 'aws', start: w.start, end: w.end, lines: [], usage: [] }) },
      compute: { provider: 'aws', cluster: 'c', inventory: async () => ({ provider: 'aws', cluster: 'c', services: [], tasks: [] }) },
    } as never);
    treasury.budgets.set({ totalMonthUsd: 300 }, 'system');
    state = {
      agents: new Map(),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: '0.1.0',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens,
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      treasury,
      principals,
      grants,
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
    } as unknown as FactoryState;
    state.agents.set('finley', { ...agent('finley'), name: 'Chuck Finley', role: 'House staff', kind: 'personal', category: 'user' });
    state.agents.set('donna', { ...agent('donna'), name: 'Donna' });
    state.policies.set('finley', { routes: ['models'], delegatedOps: ['factory.setup'] });
    state.policies.set('donna', { routes: ['models'], budgetUsd: { perDay: 5, perMonth: 50 } });
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
    assert.equal((await call(port, '/api/v1/principals', 'POST', ADMIN, { id: 'user:pat', displayName: 'Pat', emails: ['pat@example.com'] })).status < 300, true);
    const granted = await call(port, '/api/v1/grants', 'POST', ADMIN, { subject: 'user:pat', role: 'viewer', scope: { kind: 'fleet' } });
    assert.ok(granted.status < 300, granted.text);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads budgets, grants, and role assignments without a write or a confirmation, and a write still asks first', async () => {
    assert.equal(houseStaffPrivileges('finley').includes('spend.budget.set'), false);
    const run = state.runs.create({
      agentId: 'finley',
      state: 'WORKING',
      actor: 'token:admin',
      caller: { actor: 'token:admin', roles: ['admin'], provider: 'token' },
      trigger: 'api',
    } as never);
    const token = await runTokens.mint({ runId: run.runId, agentId: 'finley' });
    const setup = (body: unknown) => call(port, `/api/v1/runs/${run.runId}/setup-action`, 'POST', token, body);
    const before = (await call(port, '/api/v1/spend/budgets', 'GET', ADMIN)).body.current;

    const budgets = await setup({ op: 'get_spend_budgets' });
    assert.equal(budgets.status, 200, budgets.text);
    assert.equal(budgets.body.current.budgets.totalMonthUsd, 300);
    assert.notEqual(budgets.body.error, 'confirmation_required');

    const grants = await setup({ op: 'list_grants' });
    assert.equal(grants.status, 200, grants.text);
    assert.ok(Array.isArray(grants.body.grants) || Array.isArray(grants.body), grants.text);

    const principals = await setup({ op: 'list_principals' });
    assert.equal(principals.status, 200, principals.text);

    const agents = await setup({ op: 'list_agents' });
    assert.equal(agents.status, 200, agents.text);

    const policy = await setup({ op: 'get_agent_policy', params: { id: 'donna' } });
    assert.equal(policy.status, 200, policy.text);

    const roles = await setup({ op: 'get_agent_roles', params: { id: 'donna' } });
    assert.equal(roles.status, 200, roles.text);

    const assignments = await setup({ op: 'get_agent_role_assignments', params: { id: 'donna' } });
    assert.equal(assignments.status, 200, assignments.text);

    const after = (await call(port, '/api/v1/spend/budgets', 'GET', ADMIN)).body.current;
    assert.deepEqual(after, before, 'reading budgets does not change them');

    const write = await setup({ op: 'set_spend_budgets', body: { totalMonthUsd: 5 } });
    assert.equal(write.status, 202, write.text);
    assert.equal(write.body.error, 'confirmation_required');
    assert.deepEqual((await call(port, '/api/v1/spend/budgets', 'GET', ADMIN)).body.current, before, 'an unconfirmed write changes nothing');
  });
});

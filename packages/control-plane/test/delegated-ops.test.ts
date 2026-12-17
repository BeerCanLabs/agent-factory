// #962: delegated operations. An agent whose own policy delegates `skills.build` / `agents.build` calls those run-scoped
// routes for its verified person, with the person's privileges; mutations wait for the person's confirmation on the
// pending-actions API, and every step is ledgered as the agent on behalf of the person.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore, validatePolicy, DEFAULT_RISKY_OPS, ORDINARY_FIRST_RUN_OPS } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from '../src/app.js';
import { delegatedOpsOf } from '../src/agent-creation.js';
import { riskyOpsFor, summarize } from '../src/delegated-actions.js';
import { DEFAULT_SOUL } from '../src/factory-manager-admit.js';
import { CONTROL_PLANE_ROUTES } from '../src/route-registry.js';
import { loadSkills } from '../src/skills.js';
import { SystemsStore } from '../src/systems.js';

const KEY = 'delegated-ops-run-token-key-0123456789ab';
const AGENT = 'factory-manager';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

describe('delegated operations (#962)', { concurrency: false }, () => {
  let server: http.Server;
  let dir: string;
  let state: FactoryState;
  let port = 0;
  const tokens = new RunTokens(KEY);

  const post = async (path: string, token: string, body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const get = async (path: string, token: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  const openRun = async (agentId: string, extra: Record<string, unknown> = {}) => {
    const run = state.runs.create({
      agentId,
      state: 'WORKING',
      actor: 'token:dale',
      caller: { actor: 'token:dale', roles: ['admin'], provider: 'token' },
      trigger: 'api',
      ...extra,
    } as never);
    return { runId: run.runId, token: await tokens.mint({ runId: run.runId, agentId }) };
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-delegated-ops-'));
    const ledger = new MemoryLedger();
    const systems = await SystemsStore.open(join(dir, 'systems'), ledger);
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'dale', token: 'dale-token', roles: ['admin'] },
        { name: 'bob', token: 'bob-token', roles: ['admin'] },
        { name: 'nobody', token: 'nobody-token', roles: [] },
      ]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: tokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => 'a'.repeat(40),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      systems,
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    loadSkills(state, join(dir, 'skills'));
    server = createFactoryServer(state);
    port = await listen(server);
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('policy: delegatedOps names only known sets, and the legacy builder ids keep theirs', () => {
    assert.equal(validatePolicy({ routes: [], delegatedOps: ['skills.build', 'agents.build'] }).ok, true);
    assert.equal(validatePolicy({ routes: [], delegatedOps: ['skills.build', 'root'] }).ok, false);
    assert.equal(validatePolicy({ routes: [], delegatedOps: 'skills.build' }).ok, false);
    assert.deepEqual(delegatedOpsOf(state, 'agent-builder'), ['agents.build']);
    assert.deepEqual(delegatedOpsOf(state, 'skill-builder'), ['skills.build']);
    assert.deepEqual(delegatedOpsOf(state, AGENT), []);
  });

  it('a confirm card says what will happen', () => {
    assert.equal(summarize('register_package', { files: { 'skill.yaml': 'spec: 1\nid: csv-fold\nversion: 1.2.0\ndescription: Fold CSV rows into JSON\n' } }), 'Register skill package csv-fold@1.2.0 (Fold CSV rows into JSON) for your own use');
    assert.equal(summarize('attach_skill', { agentId: 'nova', skillId: 'csv-fold', version: '1.2.0' }), 'Attach skill csv-fold@1.2.0 to agent nova');
    assert.match(summarize('publish', { spec: { id: 'nova', name: 'Nova', skills: [{ id: 'a' }] } }), /Create agent "nova" \(Nova\) and request 1 skill adoption/);
  });

  it('an agent without the set is refused on both routes', async () => {
    const run = await openRun(AGENT);
    const skills = await post(`/api/v1/runs/${run.runId}/skill-builder`, run.token, { op: 'list_systems' });
    assert.equal(skills.status, 403);
    const agents = await post(`/api/v1/runs/${run.runId}/builder`, run.token, { op: 'catalog' });
    assert.equal(agents.status, 403);
  });

  it('the legacy built-in skill-builder id, with no policy grant, passes the gate as before (jury F1)', async () => {
    assert.equal(state.policies.has('skill-builder') && state.policies.get('skill-builder').delegatedOps !== undefined, false);
    const run = await openRun('skill-builder');
    const ran = await post(`/api/v1/runs/${run.runId}/skill-builder`, run.token, { op: 'propose_system', domain: 'api.legacy-builder.io' });
    assert.equal(ran.status, 201, JSON.stringify(ran.body));
  });

  it('a granted agent reads at once, as the person, and is refused for a cron or system turn', async () => {
    state.policies.set(AGENT, { routes: [], delegatedOps: ['skills.build'] });
    assert.deepEqual(delegatedOpsOf(state, AGENT), ['skills.build']);
    const run = await openRun(AGENT);
    const read = await post(`/api/v1/runs/${run.runId}/skill-builder`, run.token, { op: 'list_systems' });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    const ungranted = await post(`/api/v1/runs/${run.runId}/builder`, run.token, { op: 'catalog' });
    assert.equal(ungranted.status, 403, 'agents.build was not delegated');

    const cron = await openRun(AGENT, { trigger: 'cron' });
    assert.equal((await post(`/api/v1/runs/${cron.runId}/skill-builder`, cron.token, { op: 'list_systems' })).status, 403);
    const system = await openRun(AGENT, { actor: 'SYSTEM', caller: { actor: 'SYSTEM', roles: ['admin'] } });
    assert.equal((await post(`/api/v1/runs/${system.runId}/skill-builder`, system.token, { op: 'list_systems' })).status, 403);
  });

  it('risk is a policy: an ordinary change runs at once, ledgered on behalf of the person; an agent can only add risk', async () => {
    state.policies.set(AGENT, { routes: [], delegatedOps: ['skills.build'] });
    assert.equal(riskyOpsFor(state, AGENT).has('agents.build:publish'), true, 'publishing is risky by default');
    assert.equal(riskyOpsFor(state, AGENT).has('skills.build:attach_skill'), true, 'granting a skill is risky by default');
    assert.equal(riskyOpsFor(state, AGENT).has('skills.build:propose_system'), false, 'a proposal goes to Approvals, no card');
    const run = await openRun(AGENT);
    const ran = await post(`/api/v1/runs/${run.runId}/skill-builder`, run.token, { op: 'propose_system', domain: 'api.ordinary.io' });
    assert.equal(ran.status, 201, JSON.stringify(ran.body));
    const row = state.ledger.query({}).find((e: any) => e.action === 'DELEGATED_ACTION_RUN') as any;
    assert.equal(row.actor, `agent:${AGENT}`);
    assert.equal(row.onBehalfOf, 'token:dale');

    state.policies.set(AGENT, { routes: [], delegatedOps: ['skills.build'], riskyOps: ['skills.build:propose_system'] });
    assert.equal(riskyOpsFor(state, AGENT).has('agents.build:publish'), true, 'adding keeps the global list');
    assert.equal(riskyOpsFor(state, AGENT).has('skills.build:propose_system'), true);
    assert.equal(validatePolicy({ routes: [], riskyOps: ['Bad Key'] }).ok, false);
  });

  it('the admin edits the global risk classification', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/policies/budget`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer dale-token' },
      body: JSON.stringify({ routes: [], riskyOps: ['agents.build:publish', 'skills.build:propose_system'] }),
    });
    assert.equal(res.status, 200, await res.text());
    state.policies.set(AGENT, { routes: [], delegatedOps: ['skills.build'] });
    assert.equal(riskyOpsFor(state, AGENT).has('skills.build:propose_system'), true);
    assert.equal(riskyOpsFor(state, AGENT).has('skills.build:attach_skill'), false, 'the admin list replaces the default');
  });

  it('a risky operation waits for the person: pending, confirm by that person only, then one identical execution', async () => {
    state.policies.set(AGENT, { routes: [], delegatedOps: ['skills.build'], riskyOps: ['skills.build:propose_system'] });
    const run = await openRun(AGENT);
    const route = `/api/v1/runs/${run.runId}/skill-builder`;
    const body = { op: 'propose_system', domain: 'api.weather.gov', name: 'NWS' };

    const first = await post(route, run.token, body);
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(first.body.error, 'confirmation_required');
    const id = first.body.confirmationId as string;
    assert.equal(first.body.pendingAction.op, 'propose_system');
    assert.match(first.body.pendingAction.summary, /api\.weather\.gov/);
    assert.equal(systemsStoreHas(state, 'api.weather.gov'), false, 'nothing ran yet');

    const early = await post(route, run.token, { ...body, confirmationId: id });
    assert.equal(early.status, 409);
    assert.equal(early.body.error, 'confirmation_pending');

    const listed = await get(`/api/v1/agents/${AGENT}/pending-actions`, 'dale-token');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.pendingActions[0].id, id);
    assert.equal((await get(`/api/v1/agents/${AGENT}/pending-actions`, 'bob-token')).body.pendingActions.length, 0);

    // Not another person, and never the agent itself with its run token.
    assert.equal((await post(`/api/v1/agents/${AGENT}/pending-actions/${id}`, 'bob-token', { decision: 'confirm' })).status, 404);
    const selfConfirm = await post(`/api/v1/agents/${AGENT}/pending-actions/${id}`, run.token, { decision: 'confirm' });
    assert.ok(selfConfirm.status === 401 || selfConfirm.status === 403, String(selfConfirm.status));
    assert.equal((await post(`/api/v1/agents/${AGENT}/pending-actions/${id}`, 'dale-token', { decision: 'maybe' })).status, 400);

    const confirmed = await post(`/api/v1/agents/${AGENT}/pending-actions/${id}`, 'dale-token', { decision: 'confirm' });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.pendingAction.state, 'confirmed');

    const changed = await post(route, run.token, { ...body, name: 'Something else', confirmationId: id });
    assert.equal(changed.status, 409);
    assert.equal(changed.body.error, 'confirmation_mismatch');

    const ran = await post(route, run.token, { ...body, confirmationId: id });
    assert.equal(ran.status, 201, JSON.stringify(ran.body));
    assert.equal(ran.body.bound, false, 'a proposed system still waits for admin review');

    const again = await post(route, run.token, { ...body, confirmationId: id });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'confirmation_executed');

    const rows = state.ledger.query({}).filter((e: any) => String(e.action ?? '').startsWith('DELEGATED_ACTION_'));
    const kinds = rows.map((e: any) => e.action);
    for (const k of ['DELEGATED_ACTION_PENDING', 'DELEGATED_ACTION_CONFIRMED', 'DELEGATED_ACTION_EXECUTED', 'DELEGATED_ACTION_REFUSED']) {
      assert.ok(kinds.includes(k), k);
    }
    const pending = rows.find((e: any) => e.action === 'DELEGATED_ACTION_PENDING') as any;
    assert.equal(pending.actor, `agent:${AGENT}`);
    assert.equal(pending.onBehalfOf, 'token:dale');
    assert.equal(pending.agentId, AGENT);
    assert.equal((rows.find((e: any) => e.action === 'DELEGATED_ACTION_CONFIRMED') as any).actor, 'token:dale');
  });

  it('a declined action never runs', async () => {
    state.policies.set(AGENT, { routes: [], delegatedOps: ['skills.build'], riskyOps: ['skills.build:propose_system'] });
    const run = await openRun(AGENT);
    const route = `/api/v1/runs/${run.runId}/skill-builder`;
    const body = { op: 'propose_system', domain: 'api.example-declined.io' };
    const first = await post(route, run.token, body);
    assert.equal(first.status, 202);
    const id = first.body.confirmationId as string;
    assert.equal((await post(`/api/v1/agents/${AGENT}/pending-actions/${id}`, 'dale-token', { decision: 'decline' })).status, 200);
    const refused = await post(route, run.token, { ...body, confirmationId: id });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'confirmation_declined');
    assert.equal(systemsStoreHas(state, 'api.example-declined.io'), false);
  });

  // E7-S10 (#1221): first-run actions.
  const RISKY_FIRST_RUN = ['set_spend_budgets', 'allocate_agent_budget', 'set_registry_agent_budget', 'assign_agent_role', 'create_principal', 'set_idp_config', 'set_idp_group_mappings', 'admit_factory_manager', 'create_grant'];

  it('first-run: every risky op is in the default list, ordinary ones are not, and each names a real route', () => {
    const risky = riskyOpsFor({ policies: new PolicyStore() } as unknown as FactoryState, AGENT);
    for (const op of RISKY_FIRST_RUN) assert.equal(risky.has(op), true, `${op} asks first`);
    for (const op of ORDINARY_FIRST_RUN_OPS) assert.equal(risky.has(op), false, `${op} runs without asking`);
    const ids = new Set((CONTROL_PLANE_ROUTES as readonly { operationId?: string }[]).map((r) => r.operationId));
    for (const op of [...RISKY_FIRST_RUN, ...ORDINARY_FIRST_RUN_OPS]) assert.ok(ids.has(op), `${op} is a route`);
    assert.ok(RISKY_FIRST_RUN.every((op) => DEFAULT_RISKY_OPS.includes(op)));
  });

  it('first-run: a person with no role gets the 403 and the soul says to name the admins', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/spend/budgets`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer nobody-token' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 403);
    assert.match(DEFAULT_SOUL, /HTTP 403/);
    assert.match(DEFAULT_SOUL, /name the admins they should ask/);
    assert.match(DEFAULT_SOUL, /confirmation card/);
  });

  it('first-run: an admin edit of riskyOps is followed on the next turn', async () => {
    state.policies.set(AGENT, { routes: [], delegatedOps: ['skills.build'] });
    const put = (riskyOps: string[]) =>
      fetch(`http://127.0.0.1:${port}/api/v1/policies/budget`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: 'Bearer dale-token' },
        body: JSON.stringify({ routes: [], riskyOps }),
      });
    assert.equal((await put(['set_spend_budgets'])).status, 200);
    assert.equal(riskyOpsFor(state, AGENT).has('set_spend_budgets'), true);
    assert.equal(riskyOpsFor(state, AGENT).has('set_idp_config'), false);
    assert.equal((await put(['set_idp_config'])).status, 200);
    assert.equal(riskyOpsFor(state, AGENT).has('set_spend_budgets'), false);
    assert.equal(riskyOpsFor(state, AGENT).has('set_idp_config'), true);
  });

  it('the global policy may not carry delegatedOps', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/policies/budget`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer dale-token' },
      body: JSON.stringify({ routes: [], delegatedOps: ['skills.build'] }),
    });
    assert.equal(res.status, 400);
    assert.match(String((await res.json()).error), /delegatedOps/);
  });
});

function systemsStoreHas(state: FactoryState, host: string): boolean {
  return (state.systems as any).list().some((row: any) => String(row.upstream ?? '').includes(host));
}

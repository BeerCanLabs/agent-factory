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
import { PolicyStore, validatePolicy, GLOBAL_POLICY_ID, DEFAULT_RISKY_OPS, ORDINARY_FIRST_RUN_OPS } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from '../src/app.js';
import { delegatedOpsOf } from '../src/agent-creation.js';
import { riskyOpsFor, summarize } from '../src/delegated-actions.js';
import { DEFAULT_SOUL } from '../src/factory-manager-admit.js';
import { FINLEY_SETUP_OPS, SETUP_ACTION_OPS } from '../src/setup-action.js';
import { CONTROL_PLANE_ROUTES } from '../src/route-registry.js';
import { createTreasury } from '../src/spend.js';
import { loadSkills } from '../src/skills.js';
import { SystemsStore } from '../src/systems.js';

const KEY = 'delegated-ops-run-token-key-0123456789ab';
const AGENT = 'ops-helper';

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
      treasury: createTreasury({
        cloud: { provider: 'aws', costs: async (w: { start: string; end: string }) => ({ provider: 'aws', start: w.start, end: w.end, lines: [] }) },
        compute: { provider: 'aws', cluster: 'example', inventory: async () => ({ provider: 'aws', cluster: 'example', services: [] }) },
      } as never),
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

  it('a confirm card lists the groups and roles of a mapping array and hides credential fields (R2-F1)', () => {
    const card = summarize('set_idp_group_mappings', { op: 'set_idp_group_mappings', body: { mappings: [{ group: 'eng', role: 'admin' }, { group: 'ops', role: 'viewer', secret: 'x' }] } });
    assert.match(card, /mappings=\[eng:admin ops:viewer:\(hidden\)\]/);
    assert.doesNotMatch(card, /mappings=\[\]/);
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

  const RISKY_FIRST_RUN = ['set_spend_budgets', 'allocate_agent_budget', 'allocate_submission_budget', 'set_registry_agent_budget', 'assign_agent_role', 'create_principal', 'set_idp_config', 'set_idp_group_mappings', 'admit_factory_manager', 'admit_agent_builder', 'create_grant'];

  // E7-S10 (#1221): first-run actions through the setup-action route.
  const SETUP = (runId: string) => `/api/v1/runs/${runId}/setup-action`;
  const budgetsOf = async () => (await get('/api/v1/spend/budgets', 'dale-token')).body.current;
  const grantSetup = () => state.policies.set(AGENT, { routes: [], delegatedOps: ['factory.setup'] });
  const setGlobalRisky = (riskyOps: string[]) => state.policies.set(GLOBAL_POLICY_ID, { routes: [], riskyOps });

  it('first-run: every risky op is in the default list, ordinary ones are not, and each is a reachable route', () => {
    const risky = riskyOpsFor({ policies: new PolicyStore() } as unknown as FactoryState, AGENT);
    for (const op of RISKY_FIRST_RUN) assert.equal(risky.has(op), true, `${op} asks first`);
    for (const op of ORDINARY_FIRST_RUN_OPS) assert.equal(risky.has(op), false, `${op} runs without asking`);
    const ids = new Set((CONTROL_PLANE_ROUTES as readonly { operationId?: string }[]).map((r) => r.operationId));
    for (const op of [...RISKY_FIRST_RUN, ...ORDINARY_FIRST_RUN_OPS]) assert.ok(ids.has(op), `${op} is a route`);
    for (const op of [...RISKY_FIRST_RUN, ...ORDINARY_FIRST_RUN_OPS]) assert.ok(SETUP_ACTION_OPS.includes(op), `${op} is offered on the setup-action route`);
    assert.ok(SETUP_ACTION_OPS.includes('get_first_run_steps'), 'get_first_run_steps is offered on the setup-action route');
    for (const op of ['get_spend_budgets', 'list_grants', 'list_principals', 'list_agents', 'get_agent_policy', 'get_agent_roles', 'get_agent_role_assignments']) {
      assert.ok(FINLEY_SETUP_OPS.includes(op), `${op} is offered to Chuck`);
    }
    assert.ok(RISKY_FIRST_RUN.every((op) => DEFAULT_RISKY_OPS.includes(op)));
  });

  it('first-run: a risky action shows a card first, runs only after the person confirms, then executes once', async () => {
    grantSetup();
    setGlobalRisky(['set_spend_budgets']);
    const run = await openRun(AGENT);
    const call = { op: 'set_spend_budgets', body: { totalMonthUsd: 321 } };
    const before = await budgetsOf();

    const first = await post(SETUP(run.runId), run.token, call);
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(first.body.error, 'confirmation_required');
    assert.match(first.body.pendingAction.summary, /set_spend_budgets/);
    assert.deepEqual(await budgetsOf(), before, 'nothing ran before the card was confirmed');
    const id = first.body.confirmationId as string;

    assert.equal((await post(SETUP(run.runId), run.token, { ...call, confirmationId: id })).status, 409, 'not yet confirmed');
    assert.equal((await post(`/api/v1/agents/${AGENT}/pending-actions/${id}`, 'dale-token', { decision: 'confirm' })).status, 200);
    const changed = await post(SETUP(run.runId), run.token, { ...call, body: { totalMonthUsd: 999 }, confirmationId: id });
    assert.equal(changed.status, 409, 'a different call than the one confirmed is refused');
    assert.equal(changed.body.error, 'confirmation_mismatch');

    const ran = await post(SETUP(run.runId), run.token, { ...call, confirmationId: id });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal((await budgetsOf()).budgets.totalMonthUsd, 321);
    assert.equal((await post(SETUP(run.runId), run.token, { ...call, confirmationId: id })).status, 409, 'single use');
    const actions = state.ledger.query({}).map((e: any) => e.action);
    for (const a of ['DELEGATED_ACTION_PENDING', 'DELEGATED_ACTION_CONFIRMED', 'DELEGATED_ACTION_EXECUTED', 'SETUP_ACTION_RUN']) assert.ok(actions.includes(a), a);
  });

  it('first-run: a declined card never runs', async () => {
    grantSetup();
    setGlobalRisky(['set_spend_budgets']);
    const run = await openRun(AGENT);
    const call = { op: 'set_spend_budgets', body: { totalMonthUsd: 111 } };
    const first = await post(SETUP(run.runId), run.token, call);
    const id = first.body.confirmationId as string;
    assert.equal((await post(`/api/v1/agents/${AGENT}/pending-actions/${id}`, 'dale-token', { decision: 'decline' })).status, 200);
    assert.equal((await post(SETUP(run.runId), run.token, { ...call, confirmationId: id })).status, 409);
    assert.notEqual((await budgetsOf())?.budgets?.totalMonthUsd, 111);
  });

  it('first-run: an ordinary action runs at once with no card, ledgered for the person', async () => {
    grantSetup();
    const run = await openRun(AGENT);
    const out = await post(SETUP(run.runId), run.token, { op: 'probe_model', body: { model: 'no-such-model' } });
    assert.notEqual(out.status, 202, JSON.stringify(out.body));
    assert.notEqual(out.body?.error, 'confirmation_required');
    const row = state.ledger.query({}).filter((e: any) => e.action === 'DELEGATED_ACTION_RUN').pop() as any;
    assert.equal(row.onBehalfOf, 'token:dale');
  });

  it('first-run: admit_catalog_model declares an array of privileges and an admin is let through when any one is allowed', async () => {
    grantSetup();
    const route = (CONTROL_PLANE_ROUTES as readonly { operationId?: string; privilege?: unknown }[]).find((r) => r.operationId === 'admit_catalog_model');
    assert.ok(Array.isArray(route?.privilege), 'the route declares several privileges');
    const run = await openRun(AGENT);
    const out = await post(SETUP(run.runId), run.token, { op: 'admit_catalog_model', body: { model: 'example-model' } });
    assert.notEqual(out.status, 403, JSON.stringify(out.body));
    const none = await openRun(AGENT, { actor: 'token:nobody', caller: { actor: 'token:nobody', roles: [], provider: 'token' } });
    assert.equal((await post(SETUP(none.runId), none.token, { op: 'admit_catalog_model', body: { model: 'example-model' } })).status, 403, 'a person with no role is still refused');
  });

  it('first-run: a person with no role is refused with 403 before any card, and nothing is pending', async () => {
    grantSetup();
    const run = await openRun(AGENT, { actor: 'token:nobody', caller: { actor: 'token:nobody', roles: [], provider: 'token' } });
    const out = await post(SETUP(run.runId), run.token, { op: 'set_spend_budgets', body: { totalMonthUsd: 5 } });
    assert.equal(out.status, 403, JSON.stringify(out.body));
    assert.match(out.body.message, /admins are who to ask/i);
    assert.ok(Array.isArray(out.body.admins), 'the refusal carries the admin names');
    assert.equal(out.body.confirmationId, undefined);
    assert.notEqual((await budgetsOf())?.budgets?.totalMonthUsd, 5);
    assert.equal(state.ledger.query({}).some((e: any) => e.action === 'DELEGATED_ACTION_PENDING' && e.onBehalfOf === 'token:nobody'), false);
    assert.equal(state.ledger.query({}).some((e: any) => e.action === 'SETUP_ACTION_RUN' && e.onBehalfOf === 'token:nobody'), false, 'nothing ran');
    assert.match(DEFAULT_SOUL, /name the admins they should ask/);
  });

  it('first-run: a person with no role who asks to create a grant is refused before any card, with who to ask', async () => {
    grantSetup();
    const run = await openRun(AGENT, { actor: 'token:nobody', caller: { actor: 'token:nobody', roles: [], provider: 'token' } });
    const out = await post(SETUP(run.runId), run.token, { op: 'create_grant', body: { subject: 'user:bea', scope: { kind: 'fleet' }, role: 'viewer' } });
    assert.equal(out.status, 403, JSON.stringify(out.body));
    assert.ok(Array.isArray(out.body.admins), 'the refusal carries the admin names');
    assert.equal(out.body.confirmationId, undefined);
    assert.equal(state.ledger.query({}).some((e: any) => e.action === 'DELEGATED_ACTION_PENDING' && e.onBehalfOf === 'token:nobody'), false);
  });

  it('first-run: the card states the amount, subject and role the person is confirming', async () => {
    grantSetup();
    setGlobalRisky(['set_spend_budgets', 'create_grant']);
    const run = await openRun(AGENT);
    const budget = await post(SETUP(run.runId), run.token, { op: 'set_spend_budgets', body: { totalMonthUsd: 4321 } });
    assert.equal(budget.status, 202, JSON.stringify(budget.body));
    assert.match(budget.body.pendingAction.summary, /totalMonthUsd=4321/);
    const grant = await post(SETUP(run.runId), run.token, { op: 'create_grant', body: { subject: 'user:bea', scope: { kind: 'fleet' }, role: 'viewer' } });
    assert.equal(grant.status, 202, JSON.stringify(grant.body));
    assert.match(grant.body.pendingAction.summary, /subject=user:bea/);
    assert.match(grant.body.pendingAction.summary, /role=viewer/);
    assert.match(grant.body.pendingAction.summary, /scope\.kind=fleet/);
  });

  it('first-run: a missing path parameter is refused with 400 before any card is drawn', async () => {
    grantSetup();
    const run = await openRun(AGENT);
    const before = state.ledger.query({}).filter((e: any) => e.action === 'DELEGATED_ACTION_PENDING').length;
    const out = await post(SETUP(run.runId), run.token, { op: 'allocate_agent_budget', body: { budgetUsd: 5 } });
    assert.equal(out.status, 400, JSON.stringify(out.body));
    assert.equal(out.body.error, 'missing_path_parameter');
    assert.equal(state.ledger.query({}).filter((e: any) => e.action === 'DELEGATED_ACTION_PENDING').length, before, 'no card was drawn');
  });

  it('first-run: the refusal for a person with no role names the admins who can help', async () => {
    grantSetup();
    const prevGrants = state.grants;
    const prevPrincipals = state.principals;
    (state as any).grants = { setAgentKindLookup: () => undefined, healthy: true, list: () => [
      { role: 'admin', subject: 'user:ada', scope: { kind: 'fleet' }, state: 'active' },
      { role: 'viewer', subject: 'user:vic', scope: { kind: 'fleet' }, state: 'active' },
    ] };
    (state as any).principals = { get: (id: string) => (id === 'user:ada' ? { displayName: 'Ada Admin' } : undefined) };
    try {
      const run = await openRun(AGENT, { actor: 'token:nobody', caller: { actor: 'token:nobody', roles: [], provider: 'token' } });
      const out = await post(SETUP(run.runId), run.token, { op: 'set_spend_budgets', body: { totalMonthUsd: 5 } });
      assert.equal(out.status, 403, JSON.stringify(out.body));
      assert.deepEqual(out.body.admins, ['Ada Admin']);
    } finally {
      (state as any).grants = prevGrants;
      (state as any).principals = prevPrincipals;
    }
  });

  it('first-run: secret values are redacted from the relayed response', async () => {
    grantSetup();
    const secret = 'no-such-model-redactme';
    state.secretValues.add(secret);
    const run = await openRun(AGENT);
    const out = await post(SETUP(run.runId), run.token, { op: 'probe_model', body: { model: secret } });
    assert.equal(JSON.stringify(out.body).includes(secret), false, JSON.stringify(out.body));
  });

  it('first-run: an agent without the set, an unlisted op and a cron turn are all refused', async () => {
    state.policies.set(AGENT, { routes: [], delegatedOps: ['skills.build'] });
    const run = await openRun(AGENT);
    assert.equal((await post(SETUP(run.runId), run.token, { op: 'set_spend_budgets', body: {} })).status, 403);
    grantSetup();
    assert.equal((await post(SETUP(run.runId), run.token, { op: 'delete_agent', params: { id: 'x' } })).status, 400);
    const cron = await openRun(AGENT, { trigger: 'cron' });
    assert.equal((await post(SETUP(cron.runId), cron.token, { op: 'set_spend_budgets', body: {} })).status, 403);
  });

  it('first-run: an admin edit of riskyOps is followed on the next call', async () => {
    grantSetup();
    const put = (riskyOps: string[]) =>
      fetch(`http://127.0.0.1:${port}/api/v1/policies/budget`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: 'Bearer dale-token' },
        body: JSON.stringify({ routes: [], riskyOps }),
      });
    const run = await openRun(AGENT);
    assert.equal((await put(['factory.setup:set_idp_config'])).status, 200);
    const eased = await post(SETUP(run.runId), run.token, { op: 'set_spend_budgets', body: { totalMonthUsd: 222 } });
    assert.equal(eased.status, 200, 'no longer risky, so no card');
    assert.equal((await put(['set_spend_budgets'])).status, 200);
    const asked = await post(SETUP(run.runId), run.token, { op: 'set_spend_budgets', body: { totalMonthUsd: 223 } });
    assert.equal(asked.status, 202, 'risky again, so a card');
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

// DESIGN_AUTHORITY.md §6.3.1 E11, E8, E9, §6.14 SK2 (GAP-070, TSK-722): which actions an agent may take at each system.
// Real control plane over HTTP, and for the last part a real gatekeeper-egress asking it.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { createGatekeeperEgress, type ControlClient } from '@beercanlabs/factory-gatekeeper';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { VersionedConfigStore, type ConfigRecord } from '@beercanlabs/factory-registrar';
import { grantExistingAgentsOnce } from './action-grants.js';
import { createFactoryServer, type FactoryState } from './app.js';
import { loadSkills, skillRegistry } from './skills.js';

const ADMIN = 'admin-action-grants';
const VIEWER = 'viewer-action-grants';
const EGRESS = 'egress-action-grants';
const LIST = { id: 'list', route: 'crm', method: 'GET', path: '/contacts', hold: false };
const ADD = { id: 'add', route: 'crm', method: 'POST', path: '/contacts', hold: false };
const REMOVE = { id: 'remove', route: 'crm', method: 'DELETE', path: '/contacts/{id}', hold: true };
const NOTE = { id: 'note', route: 'crm', method: 'POST', path: '/notes', hold: false };
const EXPORT = { id: 'export', route: 'crm', method: 'GET', path: '/export', hold: false };
const act = (a: { method: string; path: string }, hold?: boolean) => ({ method: a.method, path: a.path, ...(hold === undefined ? {} : { hold }) });
const names = (list: Array<{ method: string; path: string }> = []) => list.map((a) => `${a.method} ${a.path}`).sort();

describe('E11 E8 a policy owner approves every action an agent may take (TSK-722)', { concurrency: false }, () => {
  let dir: string;
  let state: FactoryState;
  let cp: http.Server;
  let port = 0;
  const records: ConfigRecord[] = [];
  const tokens = new RunTokens('action-grants-run-token-key-0123456789');

  const call = async (method: string, path: string, body?: unknown, token: string = ADMIN) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const agent = (id: string, actions: unknown[] = [], over: Record<string, unknown> = {}) =>
    state.agents.set(id, { id, name: id, state: 'IDLE', owners: ['token:alice'], egress: { routes: [], hosts: [], actions }, ...over } as never);
  const setPolicy = (id: string, body: unknown) => call('PUT', `/api/v1/agents/${id}/policy`, body);
  const grants = (id: string) => call('GET', `/api/v1/agents/${id}/action-grants`);
  const approve = (id: string, actions: unknown[], system = 'crm', token = ADMIN) => call('PUT', `/api/v1/agents/${id}/action-grants`, { system, actions }, token);
  const run = (over: Record<string, unknown>) => state.runs.create({ state: 'WORKING', actor: 'token:alice', trigger: 'conversation', ...over } as never);
  const context = async (over: Record<string, unknown>) => (await call('GET', `/api/v1/gatekeeper-egress/runs/${run(over).runId}`, undefined, EGRESS)).body;
  const rowsOf = (id: string, action: string) => state.ledger.query().filter((e) => e.agentId === id && e.action === action);

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-action-grants-'));
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
        { name: 'gatekeeper-egress', token: EGRESS, roles: ['gatekeeper-egress'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: tokens,
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open({ description: 'memory', loadAll: async () => records, write: async (r) => void records.push(r), remove: async () => {} });
    loadSkills(state, join(dir, 'skills'));
    for (const [version, actions] of [['1.0.0', [NOTE]], ['1.1.0', [NOTE, EXPORT]]] as const) {
      skillRegistry(state).save({
        id: 'crm-notes', version, status: 'approved', tests: 'passed', published: true,
        manifest: { id: 'crm-notes', version, name: 'CRM notes', description: 'Writes notes', language: 'python', entry: 'notes', visibility: 'public', requires: { routes: ['crm'], connections: [], credentials: [], models: [] }, actions, smoke: { action: 'note', dryRun: true, input: {} } },
      } as never);
    }
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as net.AddressInfo).port;
  });
  after(async () => {
    cp.closeAllConnections();
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('a declaration grants nothing; allowing the system approves what it lists there, and says who approved it', async () => {
    agent('flo', [LIST, ADD, REMOVE]);
    assert.deepEqual((await context({ agentId: 'flo' })).actionGrants, []);
    const before = (await grants('flo')).body.systems[0];
    assert.deepEqual([before.system, before.allowed, before.actions.map((a: any) => a.approved)], ['crm', false, [false, false, false]]);
    const set = await setPolicy('flo', { routes: ['crm'] });
    assert.equal(set.status, 200);
    assert.equal(set.body.actionGrants.crm.approvedBy, 'token:admin');
    const ctx = await context({ agentId: 'flo' });
    assert.deepEqual(names(ctx.actionGrants), names([LIST, ADD, REMOVE]));
    assert.equal(ctx.policy.actionGrants, undefined, 'never the raw policy field');
    assert.deepEqual(ctx.actionGrants.filter((a: any) => a.hold).map((a: any) => a.actionId), ['remove'], 'E9 the author’s hold comes with it');
  });

  it('an action declared later waits for its own approval, and an unrelated policy change does not give it', async () => {
    agent('flo', [LIST, ADD, REMOVE, EXPORT]);
    assert.equal((await setPolicy('flo', { routes: ['crm'], hosts: ['api.example.com'] })).status, 200);
    const ctx = await context({ agentId: 'flo' });
    assert.ok(!names(ctx.actionGrants).includes('GET /export'));
    assert.ok(names(ctx.grantedActions).includes('GET /export'), 'the egress can say it only waits for approval');
    assert.equal((await approve('flo', [LIST, ADD, EXPORT].map((a) => act(a)))).status, 200);
    assert.deepEqual(names((await context({ agentId: 'flo' })).actionGrants), names([LIST, ADD, EXPORT]), 'and one left out is taken away');
    assert.ok(rowsOf('flo', 'ACTION_GRANTS_UPDATED').some((r) => r.route === 'crm' && r.actor === 'token:admin'));
  });

  it('E9 an admin can add a hold, and cannot take off one the author declared', async () => {
    assert.equal((await approve('flo', [act(LIST), act(ADD, true), act(REMOVE)])).status, 200);
    const held = (await context({ agentId: 'flo' })).actionGrants.filter((a: any) => a.hold);
    assert.deepEqual(names(held), names([ADD, REMOVE]));
    const loosen = await approve('flo', [act(REMOVE, false)]);
    assert.deepEqual([loosen.status, loosen.body.error], [422, 'hold_declared']);
    assert.equal((await approve('flo', [act(ADD, false)])).status, 200, 'the admin’s own hold can be taken off again');
  });

  it('refuses what is undeclared, malformed, not allowed, or asked by someone who may not set policy', async () => {
    const undeclared = await approve('flo', [act(LIST), { method: 'DELETE', path: '/accounts' }]);
    assert.deepEqual([undeclared.status, undeclared.body.error, undeclared.body.path], [422, 'action_not_declared', '/accounts']);
    for (const bad of [undefined, [{ method: 'GET' }], [{ ...act(LIST), extra: 1 }], [act(LIST), act(LIST)], [{ method: 'get', path: '/x' }]]) assert.equal((await approve('flo', bad as never)).status, 400, JSON.stringify(bad));
    assert.deepEqual([(await approve('flo', [], 'mail')).status, (await approve('nobody', [])).status], [409, 404]);
    assert.equal((await approve('flo', [act(LIST)], 'crm', VIEWER)).status, 403);
    assert.deepEqual(names((await context({ agentId: 'flo' })).actionGrants), names([ADD]), 'nothing changed');
  });

  it('the policy route takes the approved actions back as read, and never as a way to change them', async () => {
    const read = (await call('GET', '/api/v1/agents/flo/policy')).body;
    assert.equal((await setPolicy('flo', read)).status, 200);
    const wider = structuredClone(read);
    wider.actionGrants.crm.actions.push(act(EXPORT));
    const r = await setPolicy('flo', wider);
    assert.deepEqual([r.status, r.body.error], [409, 'action_grants_differ']);
    assert.equal((await call('PUT', '/api/v1/registry/agents/flo/budget', { ...wider, budgetUsd: { perDay: 1 } })).status, 403);
    assert.equal((await call('PUT', '/api/v1/policies/budget', { routes: ['crm'], actionGrants: read.actionGrants })).status, 400);
    assert.deepEqual(names((await context({ agentId: 'flo' })).actionGrants), names([ADD]));
  });

  it('a budget change keeps them, and no longer allowing the system drops them', async () => {
    const read = (await call('GET', '/api/v1/agents/flo/policy')).body;
    assert.equal((await call('PUT', '/api/v1/registry/agents/flo/budget', { routes: read.routes, budgetUsd: { perDay: 2 } })).status, 200);
    assert.deepEqual(names((await context({ agentId: 'flo' })).actionGrants), names([ADD]));
    assert.equal((await setPolicy('flo', { routes: [] })).body.actionGrants, undefined);
    assert.deepEqual((await context({ agentId: 'flo' })).actionGrants, []);
  });

  it('E8 an action no longer declared is no longer in force', async () => {
    agent('gus', [LIST, ADD]);
    await setPolicy('gus', { routes: ['crm'] });
    agent('gus', [LIST]);
    assert.deepEqual(names((await context({ agentId: 'gus' })).actionGrants), ['GET /contacts']);
  });

  it('SK2 approving a skill for an agent approves the actions it lists, with no second approval; a new version’s are part of its own', async () => {
    agent('hal', [], { createdFrom: 'configuration' });
    await setPolicy('hal', { routes: ['crm'] });
    const adopt = async (version: string) => {
      assert.equal((await call('POST', '/api/v1/agents/hal/skills', { skillId: 'crm-notes', version })).status, 201);
      assert.ok(!names((await context({ agentId: 'hal' })).actionGrants).includes(version === '1.0.0' ? 'POST /notes' : 'GET /export'), 'asking grants nothing');
      const ok = await call('POST', '/api/v1/agents/hal/skills/crm-notes/adoption/approve', { redeploy: false });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
    };
    await adopt('1.0.0');
    assert.deepEqual(names((await context({ agentId: 'hal' })).actionGrants), ['POST /notes']);
    await adopt('1.1.0');
    assert.deepEqual(names((await context({ agentId: 'hal' })).actionGrants), ['GET /export', 'POST /notes']);
    assert.equal((await approve('hal', [act(NOTE, true)])).status, 200);
    const [only, ...more] = (await context({ agentId: 'hal' })).actionGrants;
    assert.deepEqual([only.path, only.hold, only.skillId, more.length], ['/notes', true, 'crm-notes', 0]);
  });

  it('a helper gets no more than its parent, and the factory’s own agents keep their own rules', async () => {
    agent('ivy', [LIST, ADD]);
    await setPolicy('ivy', { routes: ['crm'] });
    agent('ivy-helper', [], { ephemeral: { subagent: 'h' } });
    state.policies.setEphemeral('ivy-helper', { routes: ['crm'] });
    const helper = await context({ agentId: 'ivy-helper', parentAgentId: 'ivy', parentRunId: run({ agentId: 'ivy' }).runId });
    assert.deepEqual(names(helper.actionGrants), names([LIST, ADD]));
    agent('finley');
    agent('built', [], { category: 'builtin' });
    for (const id of ['finley', 'built']) {
      assert.equal((await context({ agentId: id })).actionGrants, undefined, id);
      assert.equal((await approve(id, [])).status, 409, id);
    }
  });

  it('on upgrade an existing agent keeps the declared actions at the systems it was allowed, once', async () => {
    agent('old', [LIST, ADD]);
    agent('quiet', [LIST]);
    agent('fresh', [LIST]);
    state.policies.set('old', { routes: ['crm', 'mail'] });
    state.policies.set('quiet', {} as never);
    assert.deepEqual(grantExistingAgentsOnce(state), ['old']);
    assert.deepEqual(names((await context({ agentId: 'old' })).actionGrants), names([LIST, ADD]));
    assert.equal(state.policies.get('old').actionGrants?.crm?.approvedBy, 'migration:action-grants');
    assert.deepEqual(names((await context({ agentId: 'hal' })).actionGrants), ['POST /notes'], 'an approval made since is left as it is');
    state.policies.set('fresh', { routes: ['crm'] });
    assert.deepEqual(grantExistingAgentsOnce(state), [], 'a later start approves nothing');
    assert.deepEqual((await context({ agentId: 'fresh' })).actionGrants, []);
  });

  it('end to end: a changed grant applies to the next request, and a refusal shows in the report', async () => {
    let seen = 0;
    const upstream = http.createServer((_q, r) => (seen++, r.end('{}')));
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const control = {
      runContext: async (id: string) => (await call('GET', `/api/v1/gatekeeper-egress/runs/${id}`, undefined, EGRESS)).body,
      holdRequest: async () => ({ approvalId: 'h1', state: 'pending' }),
      ledger: async (e: unknown) => assert.equal((await call('POST', '/api/v1/ledger', e, EGRESS)).status, 201),
    } as unknown as ControlClient;
    const gk = createGatekeeperEgress({ routes: [{ id: 'crm', kind: 'http', upstream: `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}` }], prices: {}, runTokens: tokens, control, providers: [], contextTtlMs: 0 });
    await new Promise<void>((r) => gk.listen(0, '127.0.0.1', r));
    try {
      agent('jo', [LIST, ADD]);
      await setPolicy('jo', { routes: ['crm'] });
      const token = await tokens.mint({ runId: run({ agentId: 'jo' }).runId, agentId: 'jo' });
      const send = async (method: string, path: string) => (await fetch(`http://127.0.0.1:${(gk.address() as net.AddressInfo).port}/crm${path}`, { method, headers: { authorization: `Bearer ${token}` } })).status;
      assert.equal(await send('GET', '/contacts'), 200);
      assert.equal(await send('GET', '/contacts/ann'), 403, 'an undeclared read');
      await approve('jo', [act(ADD, true)]);
      assert.equal(await send('GET', '/contacts'), 403, 'taken away');
      assert.equal(await send('POST', '/contacts'), 202, 'E9 now it waits for a person');
      await approve('jo', [act(LIST), act(ADD)]);
      assert.equal(await send('GET', '/contacts'), 200);
      assert.equal(await send('POST', '/contacts'), 200);
      assert.equal(seen, 3);
      await new Promise((r) => setTimeout(r, 50));
      const { actions } = (await call('GET', '/api/v1/egress/undeclared-actions?agent=jo')).body;
      assert.deepEqual(actions.map((a: any) => [a.system, a.method, a.path, a.outcome, a.needsApproval === true]).sort(), [
        ['crm', 'GET', '/contacts', 'refused', true],
        ['crm', 'GET', '/contacts/{}', 'refused', false],
      ]);
    } finally {
      for (const s of [gk, upstream]) (s.closeAllConnections(), s.close());
    }
  });
});

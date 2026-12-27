// DESIGN_AUTHORITY.md §6.20 AS6, GAP-540, TSK-710: which add-ons an agent may call, and the assertion the factory signs
// for one call. Real control plane over HTTP: what a grant needs, what the gatekeeper-egress is told, when an assertion
// is signed and refused, that it is no other kind of token, and that removing an add-on leaves no grant behind.
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, generateEphemeralAsKey, RunTokens, verifyAccessToken, verifyAddonAssertion, type AsKeySet } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime, memoryAddonHost } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { VersionedConfigStore, type ConfigRecord } from '@beercanlabs/factory-registrar';
import { loadSkills, skillRegistry } from './skills.js';

const ADMIN = 'admin-addon-grants';
const EGRESS = 'gatekeeper-egress-addon-grants';
const IMAGE = `ghcr.io/example/portal@sha256:${'a'.repeat(64)}`;
const ISSUER = 'https://factory.example';
const REVIEW = { method: 'POST', path: '/api/reviews/{id}', hold: false };
const READ = { method: 'GET', path: '/api/reviews', hold: false };
const MERGE = { method: 'POST', path: '/api/merges', hold: true };
const FROM_SKILL = { method: 'POST', path: '/api/from-skill', hold: false };

describe('an agent and an add-on (§6.20 AS6, TSK-710)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let ledger: MemoryLedger;
  let keys: AsKeySet;
  let answering = true;
  let port = 0;
  const records: ConfigRecord[] = [];

  const call = async (method: string, path: string, body?: unknown, token: string = ADMIN, headers: Record<string, string> = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
  };
  const install = (name: string) => call('PUT', `/api/v1/addons/${name}`, { image: IMAGE });
  const grant = (addons: unknown, agent = 'flo', extra: Record<string, unknown> = {}) => call('PUT', `/api/v1/agents/${agent}/policy`, { routes: ['anthropic'], ...extra, addons });
  const newRun = (over: Record<string, unknown> = {}) => state.runs.create({ agentId: 'flo', state: 'WORKING', actor: 'token:alice', trigger: 'conversation', ...over } as never);
  const context = async (runId: string) => (await call('GET', `/api/v1/gatekeeper-egress/runs/${runId}`, undefined, EGRESS)).body;
  const mint = (body: unknown, token = EGRESS) => call('POST', '/api/v1/gatekeeper-egress/addons/assertion', body, token);

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-addon-grants-'));
    ledger = new MemoryLedger();
    keys = { current: await generateEphemeralAsKey(), ephemeral: true };
    state = {
      agents: new Map(),
      addonsDir: join(dir, 'addons'),
      registryDir: join(dir, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'gatekeeper-egress', token: EGRESS, roles: ['gatekeeper-egress'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      asKeys: keys,
      // Signed with the same key as the assertion: the hardest case for a mix-up.
      runTokens: new RunTokens(undefined, { alg: 'ES256', asKeys: keys, issuer: ISSUER }),
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      gatekeeperEgressHeldSecrets: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      publicUrl: 'http://control-plane:8088',
      consoleBaseUrl: `${ISSUER}/`,
      addonHost: memoryAddonHost(),
      addonFetch: (async () => (answering ? new Response('ok') : Promise.reject(new Error('refused')))) as typeof fetch,
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open({ description: 'memory', loadAll: async () => records, write: async (r) => void records.push(r), remove: async () => {} });
    loadSkills(state, join(dir, 'skills'));
    for (const id of ['flo', 'rev']) {
      state.agents.set(id, { id, name: id, state: 'IDLE', owners: ['token:alice'], egress: { routes: [], hosts: [], addons: { fleet: { actions: [REVIEW, READ, MERGE] } } } } as never);
    }
    skillRegistry(state).save({
      id: 'portal-notes',
      version: '1.0.0',
      manifest: {
        id: 'portal-notes', version: '1.0.0', name: 'Portal notes', description: 'Writes notes', language: 'python', entry: 'notes',
        requires: { routes: ['addon:fleet'] },
        actions: [{ id: 'write_note', route: 'addon:fleet', ...FROM_SKILL }],
        smoke: { action: 'write_note', dryRun: true, input: {} },
      },
      status: 'approved',
      tests: 'passed',
      published: true,
    } as never);
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    answering = true;
    for (const a of state.agents.values()) a.state = 'IDLE' as never;
  });

  it('a grant needs an installed add-on and an action the agent declares', async () => {
    const early = await grant({ fleet: { actions: [REVIEW] } });
    assert.deepEqual([early.status, early.body.error, early.body.addon], [422, 'addon_not_installed', 'fleet']);
    assert.equal((await install('fleet')).status, 201);
    const undeclared = await grant({ fleet: { actions: [REVIEW, { method: 'DELETE', path: '/api/reviews/{id}', hold: true }] } });
    assert.deepEqual([undeclared.status, undeclared.body.error, undeclared.body.method, undeclared.body.path], [422, 'addon_action_not_declared', 'DELETE', '/api/reviews/{id}']);
    assert.equal(state.policies.has('flo'), false, 'a refused policy is not stored');
    assert.equal((await grant({ fleet: { actions: [{ method: 'POST', path: '/api/reviews/{id}' }] } })).status, 400, 'hold must be said');
    assert.equal((await call('PUT', '/api/v1/agents/flo/policy', { routes: ['addon:fleet'] })).status, 400, 'never a route');
    const ok = await grant({ fleet: { actions: [{ ...REVIEW, path: '/api/reviews/{review}' }, READ, { ...MERGE, hold: false }] } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  it('tells the egress what is in force: the grant, the port, and an approval either side asks for', async () => {
    const run = newRun();
    const ctx = await context(run.runId);
    assert.deepEqual(ctx.addons, [{ name: 'fleet', port: 8080, running: true, actions: [{ ...REVIEW, path: '/api/reviews/{review}' }, READ, MERGE] }]);
    assert.equal(ctx.policy?.addons, undefined, 'never the raw policy field');
    assert.deepEqual((await context(newRun({ agentId: 'rev' }).runId)).addons, [], 'another agent that only declares it');
  });

  it('a helper run and a smoke run reach no add-on', async () => {
    const parent = newRun();
    for (const run of [newRun({ trigger: 'smoke' }), newRun({ parentAgentId: 'flo', parentRunId: parent.runId })]) {
      const ctx = await call('GET', `/api/v1/gatekeeper-egress/runs/${run.runId}`, undefined, EGRESS);
      assert.deepEqual([ctx.status, ctx.body.addons ?? []], [200, []], JSON.stringify(ctx.body));
      const m = await mint({ runId: run.runId, agentId: 'flo', addon: 'fleet' });
      assert.deepEqual([m.status, m.body.error], [403, 'addon_not_granted']);
    }
  });

  it('an adopted skill declares an action, and the grant ends when the skill goes', async () => {
    const actions = [READ, FROM_SKILL];
    assert.equal((await grant({ fleet: { actions } })).body.error, 'addon_action_not_declared');
    const config = (skills: unknown[]) => state.configs!.put({ agentId: 'flo', source: {}, skills, policy: null, owners: ['token:alice'] } as never, { updatedBy: 'test', reason: 'test' });
    await config([{ id: 'portal-notes', version: '1.0.0', holds: { write_note: true } }]);
    assert.equal((await grant({ fleet: { actions } })).status, 200);
    const run = newRun();
    assert.deepEqual((await context(run.runId)).addons[0].actions, [READ, { ...FROM_SKILL, hold: true }], "the skill's hold for this agent counts");
    await config([]);
    assert.deepEqual((await context(run.runId)).addons[0].actions, [READ]);
    assert.equal((await grant({ fleet: { actions } }, 'flo', { spendCapUsd: undefined })).status, 200, 'an unrelated save still works');
    assert.equal((await grant({ fleet: { actions: [REVIEW, READ, MERGE] } })).status, 200);
  });

  it('no other route grants one', async () => {
    const all = await call('PUT', '/api/v1/policies/budget', { routes: ['anthropic'], addons: { fleet: { actions: [READ] } } });
    assert.equal(all.status, 400, JSON.stringify(all.body));
    const budget = await call('PUT', '/api/v1/registry/agents/flo/budget', { routes: ['anthropic'], addons: { fleet: { actions: [READ] } } });
    assert.equal(budget.status, 403, JSON.stringify(budget.body));
    const kept = await call('PUT', '/api/v1/registry/agents/flo/budget', { routes: ['anthropic'], budgetUsd: { perDay: 5 } });
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.equal(state.policies.get('flo').addons?.fleet?.actions.length, 3, 'a budget change keeps the grant');
  });

  it('two writers on one revision: the second is refused', async () => {
    const read = await call('GET', '/api/v1/agents/flo/policy');
    const etag = read.headers.get('etag')!;
    const put = (actions: unknown[]) => call('PUT', '/api/v1/agents/flo/policy', { routes: ['anthropic'], addons: { fleet: { actions } } }, ADMIN, { 'if-match': etag });
    assert.equal((await put([READ])).status, 200);
    assert.equal((await put([REVIEW])).status, 409);
    assert.equal((await grant({ fleet: { actions: [REVIEW, READ, MERGE] } })).status, 200);
  });

  it('signs a 60 second assertion for this agent, run and add-on, which the published keys verify', async () => {
    const run = newRun();
    const m = await mint({ runId: run.runId, agentId: 'flo', addon: 'fleet' });
    assert.equal(m.status, 200, JSON.stringify(m.body));
    assert.equal(m.headers.get('cache-control'), 'no-store');
    assert.equal(decodeProtectedHeader(m.body.assertion).typ, 'factory-addon-agent+jwt');
    const claims = decodeJwt(m.body.assertion);
    assert.deepEqual(Object.keys(claims).sort(), ['aud', 'exp', 'iat', 'iss', 'jti', 'run_id', 'sub']);
    assert.deepEqual([claims.sub, claims.run_id, claims.aud, claims.iss, claims.exp! - claims.iat!, claims.jti], ['flo', run.runId, 'addon:fleet', ISSUER, 60, m.body.jti]);
    const jwks = (await call('GET', '/jwks')).body;
    assert.deepEqual(await verifyAddonAssertion(m.body.assertion, jwks, { addon: 'fleet', issuer: ISSUER }), { agentId: 'flo', runId: run.runId, jti: m.body.jti });
    assert.equal(await verifyAddonAssertion(m.body.assertion, jwks, { addon: 'other', issuer: ISSUER }), null);
  });

  it('an assertion is no run token or access token, and a run token is no assertion', async () => {
    const run = newRun();
    const { assertion } = (await mint({ runId: run.runId, agentId: 'flo', addon: 'fleet' })).body;
    const runToken = await state.runTokens.mint({ runId: run.runId, agentId: 'flo' });
    assert.ok(await state.runTokens.verify(runToken), 'the run token itself is good');
    assert.equal(await state.runTokens.verify(assertion), null);
    assert.equal((await verifyAccessToken(assertion, { keys, issuers: [ISSUER], audience: ['addon:fleet', `${ISSUER}/api`] })).ok, false);
    for (const path of ['/api/v1/agents', '/api/v1/addons', `/api/v1/gatekeeper-egress/runs/${run.runId}`]) assert.equal((await call('GET', path, undefined, assertion)).status, 401, path);
    const jwks = (await call('GET', '/jwks')).body;
    assert.equal(await verifyAddonAssertion(runToken, jwks, { addon: 'fleet', issuer: ISSUER }), null);
  });

  it('refuses to sign for anyone but the egress, or for a run, agent or add-on that may not call', async () => {
    const run = newRun();
    const good = { runId: run.runId, agentId: 'flo', addon: 'fleet' };
    assert.equal((await mint(good, ADMIN)).status, 403, 'not even an admin');
    assert.equal((await mint(good, 'nobody')).status, 401);
    assert.equal((await mint(good, await state.runTokens.mint({ runId: run.runId, agentId: 'flo' }))).status, 401, 'nor the agent itself');
    const refused = async (body: unknown, status: number, error: string) => {
      const m = await mint(body);
      assert.deepEqual([m.status, m.body.error, m.body.assertion], [status, error, undefined]);
    };
    await refused({ runId: run.runId }, 400, 'invalid_request');
    await refused({ ...good, runId: 'nope' }, 403, 'run_not_live');
    await refused({ ...good, agentId: 'rev' }, 403, 'run_not_live');
    await refused({ ...good, runId: newRun({ state: 'DONE' }).runId }, 403, 'run_not_live');
    await refused({ ...good, addon: 'other' }, 403, 'addon_not_granted');
    await refused({ ...good, runId: newRun({ agentId: 'rev' }).runId, agentId: 'rev' }, 403, 'addon_not_granted');
    state.agents.get('flo')!.state = 'PAUSED' as never;
    await refused(good, 503, 'paused');
    state.agents.get('flo')!.state = 'ISOLATED' as never;
    await refused(good, 403, 'isolated');
  });

  it('an add-on that is down is refused, and is looked at again', async () => {
    const run = newRun();
    const record = (await import('./addons.js')).addonsOf(state).get('fleet')!;
    record.state = 'failed';
    const m = await mint({ runId: run.runId, agentId: 'flo', addon: 'fleet' });
    assert.deepEqual([m.status, m.body.error], [503, 'addon_unavailable']);
    for (let i = 0; i < 100 && !(await context(run.runId)).addons[0].running; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await context(run.runId)).addons[0].running, true);
    assert.equal((await mint({ runId: run.runId, agentId: 'flo', addon: 'fleet' })).status, 200);
  });

  it('removing an add-on removes its grants, so another product under the name starts with none', async () => {
    assert.equal((await install('ledgers')).status, 201);
    (state.agents.get('rev') as { egress: { addons: Record<string, unknown> } }).egress.addons.ledgers = { actions: [READ] };
    assert.equal((await grant({ fleet: { actions: [READ] }, ledgers: { actions: [READ] } }, 'rev')).status, 200);
    const run = newRun();
    const seen = ledger.events.length;
    assert.equal((await call('DELETE', '/api/v1/addons/fleet')).status < 300, true);
    assert.equal(state.policies.get('flo').addons, undefined);
    assert.deepEqual(state.policies.get('flo').routes, ['anthropic'], 'the rest of the policy stays');
    assert.deepEqual(Object.keys(state.policies.get('rev').addons!), ['ledgers'], 'another add-on keeps its grant');
    assert.deepEqual(ledger.events.slice(seen).filter((e) => e.action === 'POLICY_UPDATED').map((e) => e.agentId).sort(), ['flo', 'rev']);
    assert.deepEqual((await context(run.runId)).addons, []);
    assert.equal((await install('fleet')).status, 201);
    assert.deepEqual((await context(run.runId)).addons, []);
    assert.equal((await mint({ runId: run.runId, agentId: 'flo', addon: 'fleet' })).body.error, 'addon_not_granted');
  });
});

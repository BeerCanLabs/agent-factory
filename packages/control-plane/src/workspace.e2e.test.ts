// DESIGN_AUTHORITY.md §6.18 RT10: only an admin gives an agent a workspace, and the agent then runs the workspace image.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { MemoryRunStore, noopRuntime, RunTokens, type DeployProvider, type Runtime } from '@beercanlabs/factory-property-manager';
import { TeamStore, VersionedConfigStore, type ConfigBackend, type ConfigRecord } from '@beercanlabs/factory-registrar';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { applyConfig } from './apply.js';
import { createFactoryServer, type FactoryState } from './app.js';

const COMMIT = 'c'.repeat(40);
const WORKSPACE = { repositories: ['acme/app'], packageSites: ['registry.npmjs.org'] };
const memoryBackend = (): ConfigBackend => {
  const records: ConfigRecord[] = [];
  return { description: 'memory', loadAll: async () => records, write: async (r) => void records.push(r), remove: async () => {} };
};

describe('RT10 a workspace is given by an admin', { concurrency: false }, () => {
  let dir = '';
  let port = 0;
  let server: http.Server;
  let state: FactoryState;
  let registered: Array<{ image: string; workspace: boolean }>;
  let started: Array<boolean | undefined>;
  const call = async (method: string, path: string, body?: unknown, who = 'user:root') => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', authorization: who.startsWith('Bearer ') ? who : `Who ${who}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const agent = () => state.agents.get('coder')!;
  const settled = async (image: string) => {
    for (let i = 0; i < 400 && !(agent().state !== 'DEPLOYING' && agent().artifact === image); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(agent().artifact, image);
  };
  before(() => { dir = mkdtempSync(join(tmpdir(), 'cp-workspace-')); });
  after(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(async () => {
    server?.close();
    registered = [];
    started = [];
    const provider: DeployProvider = {
      async buildImage() { throw new Error('unused'); },
      async provisionIdentity() { return { identity: 'role' }; },
      async registerCompute(_id, image, _s, _i, _e, _m, _l, opts) { registered.push({ image, workspace: opts?.workspace === true }); },
    };
    const quiet = noopRuntime();
    const runtime: Runtime = { ...quiet, async start(a, s, ctx) { started.push(ctx.workspace); return quiet.start(a, s, ctx); } };
    const record = (id: string, over: object = {}) => ({ id, name: id, role: 'Worker', state: 'SLEEPING', provider: 'cloud', artifact: 'runtime:1', requires: [], triggers: [], memoryPrefix: id, dir: '/tmp', deployedCommit: COMMIT, deployedSkills: [], ...over });
    state = {
      agents: new Map([['coder', record('coder', { createdFrom: 'configuration', deployedRuntime: { repo: 'r', commit: COMMIT, image: 'runtime:1' } })], ['cartridge', record('cartridge')]]),
      registryDir: join(dir, 'registry'), ledger: new MemoryLedger(),
      auth: { name: 'named', verify: async (a?: string) => (a?.startsWith('Who ') ? { ok: true, principal: { actor: a.slice(4), roles: a.slice(4) === 'user:root' ? ['admin'] : ['operator'] } } : { ok: false, reason: 'nobody' }) },
      version: 'test', providers: [envProvider({})], runtime, runs: new MemoryRunStore(), approvals: new ApprovalStore(), policies: new PolicyStore(), spend: new SpendTracker(),
      deployProvider: provider, idleMs: 0, idleTimers: new Map(), callbacks: { allowHosts: [] }, runTokens: new RunTokens('workspace-e2e-run-token-key-0123456789'), secretValues: new Set(), schedules: undefined,
      sharedRuntime: { repo: 'r', commit: COMMIT, image: 'runtime:1' }, workspaceImage: 'workspace:1',
      configs: await VersionedConfigStore.open(memoryBackend()),
    } as unknown as FactoryState;
    state.policies.set('coder', { routes: ['models'] });
    await state.configs!.put({ agentId: 'coder', source: { repo: 'r', commit: COMMIT }, skills: [], policy: { routes: ['models'] }, owners: [], agent: { soul: 's', memory: { archetype: 'purpose-built' } } } as never, { updatedBy: 't', reason: 't' });
    server = createFactoryServer(state);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());

  it('moves the agent to the workspace image at a workspace’s size, tells its run what is approved, and moves it back', async () => {
    assert.equal((await call('PUT', '/agents/coder/policy', { routes: ['models'], workspace: WORKSPACE })).status, 200);
    await settled('workspace:1');
    assert.deepEqual(registered.at(-1), { image: 'workspace:1', workspace: true });
    assert.equal(agent().deployedWorkspace, 'workspace:1');
    assert.equal(applyConfig(state, 'coder', 't', 't').status, 'unchanged');

    const woken = await call('POST', '/agents/coder/runs', { input: { message: 'hi' } });
    assert.equal(woken.status, 202, JSON.stringify(woken.body));
    assert.equal(started.at(-1), true, 'the run is started as one with a workspace');
    const run = state.runs.get(woken.body.runId)!;
    const token = `Bearer ${await state.runTokens.mint!(run)}`;
    assert.deepEqual((await call('GET', `/runs/${run.runId}/agent-config`, undefined, token)).body.workspace, WORKSPACE);

    assert.equal((await call('PUT', '/agents/coder/policy', { routes: ['models'] })).status, 200);
    assert.equal((await call('GET', `/runs/${run.runId}/agent-config`, undefined, token)).body.workspace, undefined, 'taking it away counts at once');
    await settled('runtime:1');
    assert.deepEqual(registered.at(-1), { image: 'runtime:1', workspace: false });
    assert.equal(agent().deployedWorkspace, undefined);
  });

  it('is refused to anyone but an admin, by the budget route, in the global policy, and for a mistaken setting', async () => {
    assert.equal((await call('PUT', '/agents/coder/policy', { routes: ['models'], workspace: WORKSPACE }, 'user:ann')).status, 403);
    assert.equal((await call('PUT', '/registry/agents/coder/budget', { routes: ['models'], workspace: WORKSPACE })).status, 403);
    assert.equal((await call('PUT', '/registry/agents/coder/budget', { routes: ['models'], teams: ['alpha'] })).status, 403, 'nor the teams it serves (RT9)');
    assert.equal((await call('PUT', '/policies/budget', { routes: [], workspace: WORKSPACE })).status, 400);
    assert.equal((await call('PUT', '/agents/coder/policy', { routes: [], workspace: { repositories: ['*'] } })).status, 400);
    assert.equal(state.policies.get('coder').workspace, undefined);
  });

  it('RT10 so are the CI jobs an agent may start', async () => {
    const ciJobs = [{ repository: 'acme/app', workflow: 'test.yml', ref: 'main' }];
    assert.equal((await call('PUT', '/agents/coder/policy', { routes: ['models'], ciJobs }, 'user:ann')).status, 403);
    assert.equal((await call('PUT', '/registry/agents/coder/budget', { routes: ['models'], ciJobs })).status, 403);
    assert.equal((await call('PUT', '/policies/budget', { routes: [], ciJobs })).status, 400);
    assert.equal((await call('PUT', '/agents/coder/policy', { routes: [], ciJobs: [{ ...ciJobs[0], ref: '*' }] })).status, 400);
    assert.equal((await call('PUT', '/agents/coder/policy', { routes: ['models'], ciJobs })).status, 200);
    assert.equal((await call('PUT', '/registry/agents/coder/budget', { routes: ['models'], budgetUsd: { perDay: 2 } })).status, 200);
    assert.deepEqual(state.policies.get('coder').ciJobs, ciJobs, 'the budget route keeps them');
    assert.equal((await call('PUT', '/agents/coder/policy', { routes: ['models'] })).status, 200);
    assert.equal(state.policies.get('coder').ciJobs, undefined);
  });

  it('is refused where no image could carry it', async () => {
    assert.equal((await call('PUT', '/agents/cartridge/policy', { routes: [], workspace: WORKSPACE })).body.error, 'workspace_needs_shared_runtime');
    delete state.workspaceImage;
    assert.equal((await call('PUT', '/agents/coder/policy', { routes: [], workspace: WORKSPACE })).body.error, 'workspace_not_configured');
  });

  it('the budget route keeps the workspace the admin set', async () => {
    assert.equal((await call('PUT', '/agents/coder/policy', { routes: ['models'], workspace: WORKSPACE })).status, 200);
    await settled('workspace:1');
    const kept = await call('PUT', '/registry/agents/coder/budget', { routes: ['models'], budgetUsd: { perDay: 1 } });
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.deepEqual(state.policies.get('coder').workspace, WORKSPACE);
  });

  it('a job for a team an add-on made is told that team’s repositories too (AS7)', async () => {
    const addonsDir = join(dir, 'addons');
    mkdirSync(join(addonsDir, 'setup'), { recursive: true });
    writeFileSync(join(addonsDir, 'setup', 'fleet.json'), JSON.stringify({ addon: 'fleet', teams: [{ id: 'fleet-shop', createdBy: 'user:ann', createdAt: '2026-12-31T00:00:00Z', repositories: ['acme/shop'], agents: ['coder'], jobs: [], workspaces: [{ agent: 'coder', repository: 'acme/shop' }] }] }));
    Object.assign(state, { addonsDir, teams: new TeamStore(join(dir, 'teams')) });
    state.teams!.create({ id: 'fleet-shop', name: 'Shop' }, 'addon:fleet');
    state.teams!.create({ id: 'ops', name: 'Ops' });
    state.policies.set('coder', { routes: ['models'], teams: ['fleet-shop', 'ops'] });
    const nothing = { ...WORKSPACE, repositories: [] };
    assert.equal((await call('PUT', '/agents/coder/policy', { routes: ['models'], workspace: nothing, teams: ['fleet-shop', 'ops'] })).status, 200);
    await settled('workspace:1');
    const told = async (teamId?: string) => {
      const run = state.runs.create({ agentId: 'coder', state: 'WORKING', actor: 'user:root', trigger: 'api', ...(teamId ? { teamId } : {}) } as never);
      return (await call('GET', `/runs/${run.runId}/agent-config`, undefined, `Bearer ${await state.runTokens.mint!(run)}`)).body.workspace;
    };
    assert.deepEqual(await told('fleet-shop'), { ...WORKSPACE, repositories: ['acme/shop'] });
    for (const team of ['ops', undefined]) assert.deepEqual(await told(team), nothing);
  });
});

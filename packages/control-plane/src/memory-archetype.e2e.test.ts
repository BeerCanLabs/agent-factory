// GAP-116 (AM1, #775): the factory, not the cartridge, decides what FACTORY_MEMORY_ARCHETYPE the shim sees.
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
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { IdentityLinkStore } from './identity-links.js';

const ADMIN = 'admin-requester';



const SHA = '1'.repeat(40);

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}



describe('the factory sets each agent\'s memory archetype from its cartridge, canonical, and says when none (GAP-116, #775)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let api: (path: string, method?: string, token?: string, body?: unknown) => Promise<{ status: number; body: any }>;

  const register = (id: string, cartridge: Record<string, unknown>) =>
    api('/api/v1/registry/agents', 'POST', ADMIN, { repo: `https://github.com/beercanlabs/SM-${id}`, commit: SHA, cartridge: { id, name: id, ...cartridge } });
  const wakeEnv = async (id: string): Promise<Record<string, string> | undefined> => {
    const r = await api(`/api/v1/agents/${id}/wake`, 'POST', ADMIN, { input: { content: 'hi' } });
    assert.ok(r.status === 202 || r.status === 200, `${id}: ${r.status} ${JSON.stringify(r.body)}`);
    return (state.runtime as unknown as { started: Array<{ agentId: string; runEnv?: Record<string, string> }> }).started.filter((s) => s.agentId === id).at(-1)?.runEnv;
  };
  const stopRuns = (id: string) => {
    for (const r of state.runs.list({ agentId: id, active: true })) state.runs.update(r.runId, { state: 'DONE' } as never);
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-archetype-'));
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('archetype-e2e-run-token-key-0123456789'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set(),
      idleMs: 0,
      defaultModel: 'test-model',
      idleTimers: new Map(),
      identityLinks: new IdentityLinkStore(join(dir, 'links')),
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    cp = createFactoryServer(state);
    const port = await listen(cp);
    api = async (path, method = 'GET', token, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
  });

  after(() => {
    cp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a cartridge-hosted agent with no factory memory setting runs with the cartridge\'s archetype', async () => {
    assert.equal((await register('pa-cart', { memory: { archetype: 'personal-assistant' } })).status, 201);
    assert.equal((await wakeEnv('pa-cart'))?.FACTORY_MEMORY_ARCHETYPE, 'personal-assistant');
  });

  it('pre-AM1 aliases reach the run as the canonical name, from memory or persistence, so the shim skips sync for purpose-built', async () => {
    assert.equal((await register('alias-mem', { memory: { archetype: 'ephemeral' } })).status, 201);
    assert.equal((await wakeEnv('alias-mem'))?.FACTORY_MEMORY_ARCHETYPE, 'purpose-built');
    assert.equal((await register('alias-persist', { persistence: { archetype: 'workspace' } })).status, 201);
    assert.equal((await wakeEnv('alias-persist'))?.FACTORY_MEMORY_ARCHETYPE, 'team-member');
    assert.equal((await register('alias-epi', { memory: { archetype: 'episodic' } })).status, 201);
    assert.equal((await wakeEnv('alias-epi'))?.FACTORY_MEMORY_ARCHETYPE, 'personal-assistant');
  });

  it('the factory\'s own configuration wins over the cartridge, and is canonical too', async () => {
    assert.equal((await register('cfg-wins', { memory: { archetype: 'team-member' } })).status, 201);
    const orig = state.configs!.current.bind(state.configs!);
    (state.configs as unknown as { current: unknown }).current = (id: string) => (id === 'cfg-wins' ? { agent: { memory: { archetype: 'ephemeral' } } } : orig(id));
    try {
      assert.equal((await wakeEnv('cfg-wins'))?.FACTORY_MEMORY_ARCHETYPE, 'purpose-built');
    } finally {
      (state.configs as unknown as { current: unknown }).current = orig;
    }
  });

  it('no archetype anywhere: the run starts without one, and MEMORY_ARCHETYPE_MISSING is ledgered once per deploy', async () => {
    // Registration now refuses a cartridge with no archetype (AM1); a record admitted before that has none, so strip it.
    assert.equal((await register('no-arch', { memory: { archetype: 'team-member' } })).status, 201);
    delete state.agents.get('no-arch')!.memoryArchetype;
    const missing = () => state.ledger.query({ agentId: 'no-arch' }).filter((e) => e.action === 'MEMORY_ARCHETYPE_MISSING');
    const env = await wakeEnv('no-arch');
    assert.equal(env?.FACTORY_MEMORY_ARCHETYPE, undefined, 'memory sync proceeds as before');
    assert.equal(missing().length, 1);
    stopRuns('no-arch');
    await wakeEnv('no-arch');
    assert.equal(missing().length, 1, 'once per deploy, not once per run');
    assert.equal(JSON.stringify(missing()[0]).includes('hi'), false, 'the ledger row carries no turn content');
  });
});

// X1208 (#1208): on island placement the control plane reaches AWS only through the island's interface endpoints. A
// configuration agent is created, admitted (policy set), deployed and smoke-checked, and ends SLEEPING when the IAM
// call can reach an endpoint. The deploy provider here models the island: a call to a service with no endpoint in
// landing-zones/aws/network.tf times out, exactly as the real SDK client does with no internet route.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { createFactoryServer, type FactoryState } from '../src/app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { IdentityLinkStore } from '../src/identity-links.js';
import { loadSkills } from '../src/skills.js';

const ADMIN = 'admin-island';
const RUNTIME_SHA = 'd'.repeat(40);
const IMAGE = 'registry.example/factory-agent-runtime:test';

const networkTf = readFileSync(fileURLToPath(new URL('../../../landing-zones/aws/network.tf', import.meta.url)), 'utf8');
const islandDef = '\n  island_interface_endpoint_services = [';
const islandServices = [...networkTf.slice(networkTf.indexOf(islandDef) + islandDef.length).split(']')[0].matchAll(/"([^"]+)"/g)].map((m) => m[1]);

describe('a configuration agent deploys on island placement and reaches SLEEPING (X1208)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let port = 0;
  let reachable: string[] = islandServices;
  const calls: string[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const reach = (service: string) => {
    calls.push(service);
    if (!reachable.includes(service)) throw new Error(`connect ETIMEDOUT: ${service}.amazonaws.example is unreachable from the island`);
  };
  const agent = (id: string) => ({ id, name: id, soul: `You are ${id}.`, memory: { archetype: 'personal-assistant' }, roles: [] });

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-island-'));
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('island-run-token-key-0123456789abcdef'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => 'a'.repeat(40),
      secretValues: new Set(),
      defaultModel: 'gemini-2.0-flash', // as an admin sets it: nothing falls back to a name in code (M2)
      idleMs: 0,
      idleTimers: new Map(),
      identityLinks: new IdentityLinkStore(join(dir, 'links')),
      sharedRuntime: { repo: 'https://github.com/BeerCanLabs/agent-factory', commit: RUNTIME_SHA, image: IMAGE },
      deployProvider: {
        buildImage: async () => { throw new Error('never built'); },
        // The first thing a deploy does is create the agent's IAM roles.
        provisionIdentity: async () => { reach('iam'); return { identity: 'id', executionIdentity: 'exec' }; },
        registerCompute: async () => { reach('ecs'); },
      },
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    loadSkills(state, join(dir, 'skills'));
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('create, admit, deploy and smoke leave the agent SLEEPING, with the IAM call made against an island endpoint', async () => {
    assert.ok(islandServices.includes('iam'), 'the island list carries iam');
    assert.equal((await call('POST', '/api/v1/agents', agent('isle'))).status, 201);
    assert.equal(state.agents.get('isle')!.state, 'PENDING_BUDGET');
    assert.equal((await call('PUT', '/api/v1/agents/isle/policy', { routes: ['models'] })).status, 200); // admit
    const deployed = await call('POST', '/api/v1/registry/agents/isle/deploy', {});
    assert.equal(deployed.status, 200, JSON.stringify(deployed.body));
    assert.equal(deployed.body.smoke.ok, true, 'the smoke check passed');
    assert.equal(state.agents.get('isle')!.state, 'SLEEPING');
    assert.ok(calls.includes('iam'), 'the deploy called IAM');
  });

  it('without an iam endpoint the same deploy times out, rolls back and the agent does not reach SLEEPING', async () => {
    reachable = islandServices.filter((s) => s !== 'iam');
    try {
      assert.equal((await call('POST', '/api/v1/agents', agent('stuck'))).status, 201);
      assert.equal((await call('PUT', '/api/v1/agents/stuck/policy', { routes: ['models'] })).status, 200);
      const failed = await call('POST', '/api/v1/registry/agents/stuck/deploy', {});
      assert.equal(failed.status, 502);
      assert.match(failed.body.message, /ETIMEDOUT/);
      assert.notEqual(state.agents.get('stuck')!.state, 'SLEEPING');
    } finally {
      reachable = islandServices;
    }
  });
});

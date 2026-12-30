// GAP-569 (E8, SK2, K5): a credential an adopted skill declares can be stored for a configuration-created agent and
// is then delivered to its compute. Declaring it delivers nothing and stops no run; only a factory admin stores it.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import type { SecretProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime, SKILLS_MANIFEST_ENV, SKILLS_MANIFEST_PATH } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { IdentityLinkStore } from './identity-links.js';
import { loadSkills, recordSkillChecks } from './skills.js';

const ADMIN = 'admin-skill-credentials';
const OWNER = 'owner-skill-credentials';
const SHA = '7'.repeat(40);
const RUNTIME_SHA = 'e'.repeat(40);
const IMAGE = 'registry.example/factory-agent-runtime:test';

describe('credentials declared by adopted skills (E8, SK2, K5, GAP-569)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let port = 0;
  const values = new Map<string, string>();
  const registered: Array<{ agentId: string; secrets: string[] }> = [];
  const provider: SecretProvider = {
    name: 'mem',
    async get(n) { return values.get(n); },
    async has(n) { return values.has(n); },
    async put(n, v) { values.set(n, v); },
  };
  const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const waitFor = async (cond: () => boolean, what: string) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(cond(), `timed out waiting for ${what}`);
  };
  const submit = (id: string, name: string, token = ADMIN) => call('POST', `/api/v1/keymaster/agents/${id}/credentials/${name}`, { value: 'test-value-0123456789' }, token);
  const item = async (id: string, name: string) =>
    (await call('GET', `/api/v1/keymaster/agents/${id}/credentials`)).body.credentials.find((c: { name: string }) => c.name === name);
  const deployed = async (id: string) => {
    assert.equal((await call('POST', `/api/v1/registry/agents/${id}/deploy`, {})).status, 202);
    await waitFor(() => state.agents.get(id)!.state === 'SLEEPING', 'the deploy to finish');
  };
  /** A configuration-created agent with a private skill of its own that declares two credentials. */
  const agentWithSkill = async (id: string) => {
    const made = await call('POST', '/api/v1/agents', { id, name: id, soul: `You are ${id}.`, memory: { archetype: 'personal-assistant' }, roles: [] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await call('PUT', `/api/v1/agents/${id}/policy`, { routes: ['models'] })).status, 200);
    const skill = `${id}-cloud`;
    const manifest = { id: skill, version: '1.0.0', name: skill, description: 'A skill.', language: 'python', entry: skill, visibility: 'private', owner: id, requires: { routes: ['models'], credentials: [{ name: 'AWS_ROLE' }, { name: 'GCP' }] }, smoke: { action: 'ping', input: {} } };
    assert.equal((await call('POST', '/api/v1/registry/skills', { repo: 'https://github.com/BeerCanLabs/skill-x', path: '.', commit: SHA, manifest })).status, 201);
    recordSkillChecks(state, skill, '1.0.0', { passed: true });
    assert.equal((await call('POST', `/api/v1/registry/skills/${skill}/versions/1.0.0/approve`, {})).status, 200);
    return skill;
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-skill-credentials-'));
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }, { name: 'alice', token: OWNER, roles: ['ingest'] }]),
      version: '0.1.0',
      providers: [provider],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('skill-credentials-run-token-key-0123456789'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set(),
      defaultModel: 'gemini-2.0-flash',
      idleMs: 0,
      idleTimers: new Map(),
      identityLinks: new IdentityLinkStore(join(dir, 'links')),
      newAgentsFromConfigurationOnly: true,
      sharedRuntime: { repo: 'https://github.com/BeerCanLabs/agent-factory', commit: RUNTIME_SHA, image: IMAGE },
      deployProvider: {
        buildImage: async () => { throw new Error('a configuration agent is never built from a repository'); },
        buildSkillsImage: async (agentId: string) => `registry.example/dynamic:${agentId}`,
        provisionIdentity: async () => ({ identity: 'id', executionIdentity: 'exec' }),
        registerCompute: async (agentId: string, _image: string, secrets: string[]) => { registered.push({ agentId, secrets: [...secrets] }); },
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

  it('lists them as declared, gives the compute nothing, and runs the agent with no value stored', async () => {
    await agentWithSkill('thor');
    await deployed('thor');
    assert.equal((await item('thor', 'AWS_ROLE')).status, 'missing');
    assert.deepEqual(registered.at(-1), { agentId: 'thor', secrets: [] });
    assert.deepEqual(state.agents.get('thor')!.requires, []);
    const wake = await call('POST', '/api/v1/agents/thor/wake', {});
    assert.ok(wake.status < 300, JSON.stringify(wake.body));
  });

  it('refuses the value from an agent owner who is not a factory admin, and writes nothing', async () => {
    assert.equal((await call('PUT', '/api/v1/agents/thor/owners', { owners: ['token:alice'] })).status, 200);
    assert.equal((await submit('thor', 'AWS_ROLE', OWNER)).status, 403);
    assert.equal(values.has('AWS_ROLE'), false);
    assert.deepEqual(state.agents.get('thor')!.requires, []);
  });

  it('still refuses a name nothing declares', async () => {
    const res = await submit('thor', 'OTHER_SECRET');
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'undeclared_credential');
  });

  it('stores an admin\'s value and redeploys the agent with that secret only', async () => {
    const before = registered.length;
    const res = await submit('thor', 'AWS_ROLE');
    assert.equal(res.status, 201, JSON.stringify(res.body));
    await waitFor(() => registered.length > before && state.agents.get('thor')!.deployedSkillSecrets?.length === 1, 'the apply to finish');
    assert.deepEqual(registered.at(-1), { agentId: 'thor', secrets: ['AWS_ROLE'] });
    assert.deepEqual(state.agents.get('thor')!.ungated, ['AWS_ROLE']);
    assert.equal((await item('thor', 'AWS_ROLE')).status, 'present');
    assert.equal((await item('thor', 'GCP')).status, 'missing');
  });

  it('does not give another agent a stored secret just because its skill names it', async () => {
    await agentWithSkill('loki');
    await deployed('loki');
    assert.deepEqual(registered.at(-1), { agentId: 'loki', secrets: [] });
  });

  it('takes the secret away when the skill that declares it is removed', async () => {
    const before = registered.length;
    assert.equal((await call('DELETE', '/api/v1/agents/thor/skills/thor-cloud', {})).status, 200);
    await waitFor(() => registered.length > before && !state.agents.get('thor')!.deployedSkillSecrets, 'the apply to finish');
    assert.deepEqual(registered.at(-1), { agentId: 'thor', secrets: [] });
    assert.deepEqual(state.agents.get('thor')!.requires, []);
  });
});

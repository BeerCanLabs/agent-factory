// GAP-555 (CF1, S1, K5): a webhook trigger for an agent created from a configuration. Real control plane over HTTP.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { RunTokens, bearerAuth } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, createRun, finishRun, isHeldSecret, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import type { SecretProvider } from '@beercanlabs/factory-secrets-bind';
import { createFactoryServer, type FactoryState } from './app.js';
import { loadSkills } from './skills.js';
import { webhookSecretName } from './webhook-triggers.js';

const ADMIN = 'admin-triggers'; // secret-scan:allow (test fixture)
const OWNER = 'owner-triggers'; // secret-scan:allow (test fixture)
const RUNTIME_SHA = 'e'.repeat(40);
const TRIGGERS = [{ type: 'webhook', secretRef: 'CI_HOOK' }];
const NOVA_SECRET = 'nova-signing-value-0123456789'; // secret-scan:allow (test fixture)
const VEGA_SECRET = 'vega-signing-value-0123456789'; // secret-scan:allow (test fixture)

describe('GAP-555 a webhook trigger from a configuration', { concurrency: false }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-triggers-'));
  const vault = new Map<string, string>();
  const started: Array<{ agentId: string; secrets: unknown; ctx: unknown }> = [];
  const servers: http.Server[] = [];
  let state: FactoryState;
  let port = 0;

  const provider: SecretProvider = {
    name: 'vault',
    async get(name) { return vault.get(name); },
    async has(name) { return vault.has(name); },
    async put(name, value) { vault.set(name, value); },
  } as SecretProvider;
  const boot = async () => {
    const before = state as FactoryState | undefined;
    state = {
      agents: before?.agents ?? new Map(),
      registryDir: join(dir, 'registry'),
      ledger: before?.ledger ?? new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'owner-svc', token: OWNER, roles: [] },
      ]),
      version: '0.1.0',
      providers: [provider],
      runtime: { ...noopRuntime(), start: async (agent: { id: string }, secrets: unknown, ctx: { runId: string }) => { started.push({ agentId: agent.id, secrets, ctx }); return { handle: `h-${ctx.runId}` }; } },
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('triggers-run-token-key-0123456789abcdef'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: before?.policies ?? new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => RUNTIME_SHA,
      secretValues: new Set(),
      defaultModel: 'test-model',
      idleMs: 0,
      idleTimers: new Map(),
      sharedRuntime: { repo: 'https://github.com/BeerCanLabs/agent-factory', commit: RUNTIME_SHA, image: 'registry.example/runtime:test' },
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    loadSkills(state, join(dir, 'skills'));
    const cp = createFactoryServer(state);
    servers.push(cp);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  };
  const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, body: text ? JSON.parse(text) : null };
  };
  const create = (id: string, extra: Record<string, unknown> = {}, token = ADMIN) =>
    call('POST', '/api/v1/agents', { id, soul: `You are ${id}.`, memory: { archetype: 'purpose-built' }, owners: ['token:owner-svc'], ...extra }, token);
  /** Ready to be woken: deployed, with a policy. */
  const ready = (id: string) => {
    state.agents.set(id, { ...state.agents.get(id)!, state: 'SLEEPING' } as never);
    state.policies.set(id, { routes: ['models'], models: ['test-model'], budgetUsd: { perMonth: 5 } } as never);
  };
  const setSecret = async (id: string, value: string, token = ADMIN) => {
    const listed = (await call('GET', `/api/v1/keymaster/agents/${id}/credentials`, undefined, token)).body.credentials as Array<{ name: string; status: string; action: { path: string } }>;
    return call('POST', listed.find((c) => c.name.includes('CI_HOOK'))!.action.path, { value }, token);
  };
  let n = 0;
  const hook = async (id: string, secret: string | undefined, opts: { body?: string; headers?: Record<string, string> } = {}) => {
    const body = opts.body ?? JSON.stringify({ build: ++n });
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/hooks/${id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(secret ? { 'x-factory-signature': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` } : {}), ...opts.headers },
      body,
    });
    const out = (await res.json()) as { runId?: string; error?: string; duplicate?: boolean };
    if (res.status === 202 && out.runId) await finishRun(state as never, out.runId, 'DONE', { actor: 'test' });
    return { status: res.status, body: out };
  };

  before(boot);
  after(async () => {
    for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('an admin creates agents with a trigger; a person who may not set policy cannot add one', async () => {
    for (const id of ['nova', 'vega']) {
      const r = await create(id, { triggers: TRIGGERS });
      assert.equal(r.status, 201, r.text);
      ready(id);
    }
    assert.equal((await create('plain')).status, 201);
    ready('plain');
    const asOwner = await call('PUT', '/api/v1/agents/plain/settings', { triggers: TRIGGERS }, OWNER);
    assert.equal(asOwner.status, 403, asOwner.text);
    assert.equal((await hook('plain', NOVA_SECRET)).status, 401);
  });

  it('with no secret set, nothing starts the agent', async () => {
    assert.equal((await hook('nova', NOVA_SECRET)).status, 401);
    assert.equal((await hook('nova', undefined, { headers: { 'x-factory-secret': '' } })).status, 401);
    const listed = (await call('GET', '/api/v1/keymaster/agents/nova/credentials')).body;
    assert.deepEqual([listed.summary.outstanding, listed.credentials[0].status], [1, 'missing']);
  });

  it('a signed call starts its own agent and no other', async () => {
    assert.equal((await setSecret('nova', NOVA_SECRET)).status, 201);
    assert.equal((await setSecret('vega', VEGA_SECRET)).status, 201);
    const ok = await hook('nova', NOVA_SECRET);
    assert.equal(ok.status, 202, JSON.stringify(ok.body));
    const run = state.runs.get(ok.body.runId!)!;
    assert.deepEqual([run.agentId, run.trigger, run.actor], ['nova', 'webhook', 'webhook:nova']);
    assert.equal((await hook('nova', 'not-the-signing-value-000')).status, 401);
    assert.equal((await hook('nova', VEGA_SECRET)).status, 401, "another agent's secret");
    assert.equal((await hook('vega', NOVA_SECRET)).status, 401);
    assert.equal((await hook('nova', undefined)).status, 401, 'no signature');
  });

  it('a call sent again starts nothing, also under a new delivery id', async () => {
    const body = JSON.stringify({ build: 'once' });
    assert.equal((await hook('nova', NOVA_SECRET, { body })).status, 202);
    const again = await hook('nova', NOVA_SECRET, { body });
    assert.deepEqual([again.status, again.body.duplicate], [200, true]);
    const renamed = await hook('nova', NOVA_SECRET, { body, headers: { 'x-github-delivery': 'other-1' } });
    assert.deepEqual([renamed.status, renamed.body.duplicate], [200, true]);
  });

  it('S1 the secret reaches no agent, configuration, answer or ledger row', async () => {
    const r = await createRun(state as never, 'nova', { actor: 'test', trigger: 'api' });
    const { runId } = r.body as { runId: string };
    const token = await state.runTokens!.mint({ runId, agentId: 'nova' });
    const seen = [
      JSON.stringify(started),
      (await call('GET', `/api/v1/runs/${runId}/agent-config`, undefined, token)).text,
      (await call('GET', '/api/v1/keymaster/agents/nova/credentials')).text,
      (await call('GET', '/api/v1/agents/nova/settings')).text,
      (await call('GET', '/api/v1/agents/nova/bundle')).text,
      (await call('GET', '/api/v1/config/export')).text,
      JSON.stringify(state.ledger.query({})),
      ...(readdirSync(join(dir, 'config'), { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => readFileSync(join(f.parentPath, f.name), 'utf8')),
    ];
    for (const text of seen) assert.ok(!text.includes(NOVA_SECRET));
    const stored = webhookSecretName('nova', 'CI_HOOK');
    assert.equal(vault.get(stored), NOVA_SECRET);
    assert.ok(isHeldSecret(stored, new Set(), undefined), 'an agent that names it is not given it');
    assert.ok(!JSON.stringify(started).includes(stored));
    assert.ok(state.secretValues.has(NOVA_SECRET), 'it is redacted wherever it might turn up');
    await finishRun(state as never, runId, 'DONE', { actor: 'test' });
    assert.notEqual(webhookSecretName('a-b', 'X'), webhookSecretName('a_b', 'X'));
  });

  it('a new secret replaces the old one at once', async () => {
    const next = 'nova-signing-value-rotated-1'; // secret-scan:allow (test fixture)
    assert.equal((await setSecret('nova', next)).status, 200);
    assert.equal((await hook('nova', NOVA_SECRET)).status, 401);
    assert.equal((await hook('nova', next)).status, 202);
    assert.equal((await setSecret('nova', NOVA_SECRET)).status, 200);
  });

  it('it survives a restart, and a configuration export put back', async () => {
    await boot();
    assert.equal((await hook('nova', NOVA_SECRET)).status, 202);
    const exported = (await call('GET', '/api/v1/config/export')).body;
    assert.equal((await call('PUT', '/api/v1/agents/nova/settings', { triggers: null })).status, 200);
    assert.equal((await hook('nova', NOVA_SECRET)).status, 401);
    const back = await call('POST', '/api/v1/config/import?dryRun=false', exported);
    assert.equal(back.status, 200, back.text);
    assert.deepEqual(back.body.agents.find((a: { agentId: string }) => a.agentId === 'nova').changed, ['triggers']);
    assert.equal((await hook('nova', NOVA_SECRET)).status, 202);
  });

  it('a bundle carries the trigger and not the secret', async () => {
    const bundle = (await call('GET', '/api/v1/agents/nova/bundle')).body;
    assert.deepEqual(bundle.settings.triggers, TRIGGERS);
    bundle.agent.id = 'nova-copy';
    const made = await call('POST', '/api/v1/agents/import', bundle);
    assert.equal(made.status, 201, made.text);
    ready('nova-copy');
    assert.equal((await hook('nova-copy', NOVA_SECRET)).status, 401, 'its own secret has not been supplied');
  });

  it("the agent's owner may remove the trigger, and that stops it at once", async () => {
    const r = await call('PUT', '/api/v1/agents/nova/settings', { triggers: [] }, OWNER);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.settings.triggers, undefined);
    assert.equal((await hook('nova', NOVA_SECRET)).status, 401);
    assert.equal((await hook('vega', VEGA_SECRET)).status, 202, 'the other agent keeps its own');
    assert.equal((await call('GET', '/api/v1/keymaster/agents/nova/credentials')).body.credentials.length, 0);
  });

  it('refuses anything that is not one plain webhook, and an agent from a repository', async () => {
    const put = (triggers: unknown) => call('PUT', '/api/v1/agents/nova/settings', { triggers });
    for (const bad of ['x', [{ type: 'cron', schedule: '* * * * *' }], [{ type: 'webhook' }], [{ type: 'webhook', secretRef: 'not a name' }], [{ type: 'webhook', secretRef: 'WEBHOOK_SIGNING_X' }], [{ type: 'webhook', secretRef: 'A', secret: 'x' }], [{ type: 'webhook', secretRef: 'A', path: 'no-slash' }], [...TRIGGERS, ...TRIGGERS]]) {
      assert.equal((await put(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await put([{ type: 'webhook', secretRef: 'CI_HOOK', path: '/hooks/nova' }])).status, 200);
    state.agents.set('from-repo', { id: 'from-repo', name: 'r', role: 'Agent', state: 'SLEEPING', requires: [], ungated: [], gated: [], triggers: [] } as never);
    assert.equal((await call('PUT', '/api/v1/agents/from-repo/settings', { triggers: TRIGGERS })).body.error, 'triggers_from_repository');
  });
});

// #964: the staff pack. Each member is configuration only (no skills, no code), passes the same checks as an import, and
// imports into a factory whose served configuration carries its soul, runtime settings and (once an admin applies the
// policy template) its delegated operation sets.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore, loadCatalog } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from '../src/app.js';
import { loadSkills } from '../src/skills.js';
import { loadStaffPack } from '../src/staff-pack.js';

const STAFF_PACK_IDS = ['factory-manager', 'agent-builder', 'skill-builder'] as const;

const AGENTS = fileURLToPath(new URL('../../../agents', import.meta.url));
const PACK = join(AGENTS, 'staff-pack');
const ADMIN = 'admin-staff';
const KEY = 'staff-pack-run-token-key-0123456789abcd';

describe('staff pack (#964)', { concurrency: false }, () => {
  it('has the three members, each configuration only, passing the import and policy checks', () => {
    const loaded = loadStaffPack(PACK);
    assert.equal(loaded.ok, true, JSON.stringify(loaded.ok ? [] : loaded.issues));
    if (!loaded.ok) return;
    assert.deepEqual(loaded.members.map((m) => m.id).sort(), [...STAFF_PACK_IDS].sort());
    for (const m of loaded.members) {
      assert.deepEqual(m.bundle.skills, [], `${m.id} carries no skills`);
      assert.deepEqual(readdirSync(join(PACK, m.id)).sort(), ['bundle.json', 'soul.md'], `${m.id} carries no code`);
      const settings = m.bundle.settings as Record<string, any>;
      assert.equal(settings.memory.archetype, 'personal-assistant');
      assert.equal(settings.runtime.backgroundTasks.enabled, false);
      assert.ok(settings.runtime.excludeTools.includes('set_preferred_dm'), 'no personal-assistant extras');
      assert.ok(m.policy.routes.includes('models'));
      assert.ok(m.policy.budgetUsd?.perDay, 'a small daily budget');
    }
    const by = Object.fromEntries(loaded.members.map((m) => [m.id, m]));
    assert.deepEqual(by['factory-manager'].policy.delegatedOps, undefined, 'the manager acts through the person\'s own console or CLI tools');
    assert.deepEqual(by['agent-builder'].policy.delegatedOps, ['agents.build']);
    assert.deepEqual(by['skill-builder'].policy.delegatedOps, ['skills.build']);
    assert.ok(by['skill-builder'].policy.routes.includes('skill-docs'));
  });

  it('souls carry the final interaction design', () => {
    const loaded = loadStaffPack(PACK);
    if (!loaded.ok) throw new Error(loaded.issues.join('; '));
    const soul = (id: string) => String((loaded.members.find((m) => m.id === id)!.bundle.settings as any).soul);
    assert.match(soul('factory-manager'), /handoff_conversation/);
    assert.match(soul('factory-manager'), /confirm card/);
    assert.match(soul('factory-manager'), /page/);
    for (const step of ['agent_catalog', 'validate_agent', 'Test chat', 'publish_agent', 'confirmation id']) assert.ok(soul('agent-builder').includes(step), step);
    for (const step of ['search_skills', 'validate_skill_package', 'register_skill_package', 'attach_skill', 'propose_system']) assert.ok(soul('skill-builder').includes(step), step);
  });

  it('refuses a member with skills, a soul in bundle.json, or a policy the factory would refuse', () => {
    const root = mkdtempSync(join(tmpdir(), 'staff-pack-bad-'));
    try {
      cpSync(PACK, root, { recursive: true });
      const b = JSON.parse(String(readFileSync(join(root, 'skill-builder', 'bundle.json'))));
      writeFileSync(join(root, 'skill-builder', 'bundle.json'), JSON.stringify({ ...b, skills: [{ id: 'csv-fold', version: '1.0.0' }], policy: { ...b.policy, delegatedOps: ['root'] } }));
      const a = JSON.parse(String(readFileSync(join(root, 'agent-builder', 'bundle.json'))));
      writeFileSync(join(root, 'agent-builder', 'bundle.json'), JSON.stringify({ ...a, settings: { ...a.settings, soul: 'x' } }));
      const loaded = loadStaffPack(root);
      assert.equal(loaded.ok, false);
      if (loaded.ok) return;
      assert.ok(loaded.issues.some((i) => i.startsWith('skill-builder:')), loaded.issues.join('; '));
      assert.ok(loaded.issues.some((i) => i.includes('soul lives in soul.md')));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('is not baked into the catalog', () => {
    assert.equal(loadCatalog(AGENTS).some((a) => (STAFF_PACK_IDS as readonly string[]).includes(a.id) && a.dir?.includes('staff-pack')), false);
  });

  describe('imports into a factory', () => {
    let cp: http.Server;
    let dir: string;
    let state: FactoryState;
    let port = 0;
    const tokens = new RunTokens(KEY);
    const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };

    before(async () => {
      dir = mkdtempSync(join(tmpdir(), 'cp-staff-pack-'));
      state = {
        agents: new Map(),
        registryDir: join(dir, 'registry'),
        ledger: new MemoryLedger(),
        auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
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
        sharedRuntime: { repo: 'https://github.com/BeerCanLabs/agent-factory', commit: 'd'.repeat(40), image: 'registry.example/runtime:test' },
      } as unknown as FactoryState;
      state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
      mkdirSync(join(dir, 'skills'), { recursive: true });
      loadSkills(state, join(dir, 'skills'));
      cp = createFactoryServer(state);
      await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
      port = (cp.address() as { port: number }).port;
    });

    after(async () => {
      await new Promise<void>((r) => cp.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    });

    it('each member imports, takes its policy template, and the runtime is served its settings and delegated sets', async () => {
      const loaded = loadStaffPack(PACK);
      if (!loaded.ok) throw new Error(loaded.issues.join('; '));
      for (const m of loaded.members) {
        const imported = await call('POST', '/api/v1/agents/import', { bundle: m.bundle });
        assert.equal(imported.status, 201, `${m.id}: ${JSON.stringify(imported.body)}`);
        const applied = await call('PUT', `/api/v1/agents/${m.id}/policy`, m.policy);
        assert.equal(applied.status, 200, `${m.id}: ${JSON.stringify(applied.body)}`);
        const run = state.runs.create({ agentId: m.id, state: 'WORKING', trigger: 'api' } as never);
        const token = await tokens.mint({ runId: run.runId, agentId: m.id });
        const served = await call('GET', `/api/v1/runs/${run.runId}/agent-config`, undefined, token);
        assert.equal(served.status, 200, `${m.id}: ${JSON.stringify(served.body)}`);
        assert.match(served.body.soul, /^# Soul: /);
        assert.equal(served.body.backgroundTasks.enabled, false);
        assert.ok(served.body.excludeTools.includes('get_preferred_dm'));
        assert.deepEqual(served.body.skills, []);
        assert.deepEqual(served.body.delegatedOps ?? [], m.policy.delegatedOps ?? []);
      }
    });
  });
});

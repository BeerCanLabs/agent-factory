// #965: the staff pack is seeded on a fresh factory, by default, once a human admin exists and a model route answers;
// never on a factory that already has staff, and not at all when FACTORY_SEED_STAFF is off.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore, FileDocBackend, GrantStore, PrincipalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import type { FactoryState } from '../src/app.js';
import { loadSkills } from '../src/skills.js';
import { SEED_ACTOR, seedEnabled, seedStaffPack } from '../src/staff-seed.js';

const PACK = fileURLToPath(new URL('../../../agents/staff-pack', import.meta.url));
const IDS = ['agent-builder', 'factory-manager', 'skill-builder'];
const ON = { FACTORY_SEED_STAFF: 'on' } as NodeJS.ProcessEnv;

describe('staff pack seeding (#965)', { concurrency: false }, () => {
  let dir: string;
  let state: FactoryState;
  let registered: string[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-staff-seed-'));
    registered = [];
    const principals = await PrincipalStore.open(new FileDocBackend(join(dir, 'principals')));
    const grants = await GrantStore.open(new FileDocBackend(join(dir, 'grants')), { principals });
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      principals,
      grants,
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('staff-seed-run-token-key-0123456789abcdef'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => 'a'.repeat(40),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      sharedRuntime: { repo: 'https://github.com/BeerCanLabs/agent-factory', commit: 'd'.repeat(40), image: 'registry.example/runtime:test' },
      deployProvider: {
        buildImage: async () => 'unused',
        provisionIdentity: async (id: string) => ({ identity: `role/${id}`, executionIdentity: `exec/${id}` }),
        registerCompute: async (id: string) => void registered.push(id),
      },
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    loadSkills(state, join(dir, 'skills'));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const addAdmin = async () => {
    await state.principals!.create({ id: 'user:first-admin', displayName: 'First Admin', emails: ['first@example.com'], by: 'factory:setup' });
    await state.grants!.grant({ subject: 'user:first-admin', scope: { kind: 'fleet' }, role: 'admin', by: 'factory:setup', granterIsAdmin: true });
  };

  it('is on unless switched off', () => {
    assert.equal(seedEnabled({}), true);
    assert.equal(seedEnabled({ FACTORY_SEED_STAFF: 'on' }), true);
    for (const off of ['off', 'false', '0', 'no', 'OFF']) assert.equal(seedEnabled({ FACTORY_SEED_STAFF: off }), false, off);
  });

  it('does nothing when switched off', async () => {
    await addAdmin();
    assert.equal(await seedStaffPack(state, { root: PACK, env: { FACTORY_SEED_STAFF: 'off' }, modelHealthy: async () => true }), 'disabled');
    assert.equal(state.agents.size, 0);
  });

  it('waits for the first human admin', async () => {
    assert.equal(await seedStaffPack(state, { root: PACK, env: ON, modelHealthy: async () => true }), 'waiting_for_admin');
    assert.equal(state.agents.size, 0);
  });

  it('creates the members as the admin, applies their policies, and deploys only once a model route answers', async () => {
    await addAdmin();
    let healthy = false;
    const opts = { root: PACK, env: ON, modelHealthy: async () => healthy };
    assert.equal(await seedStaffPack(state, opts), 'waiting_for_model');
    assert.deepEqual([...state.agents.keys()].sort(), IDS);
    for (const id of IDS) {
      assert.equal(state.agents.get(id)!.state, 'PENDING_DEPLOY', id);
      assert.ok(state.policies.get(id).routes.includes('models'), id);
    }
    assert.deepEqual(state.policies.get('agent-builder').delegatedOps, ['agents.build']);
    assert.deepEqual(state.policies.get('skill-builder').delegatedOps, ['skills.build']);
    assert.deepEqual(registered, [], 'nothing deployed before a model answers');

    healthy = true;
    assert.equal(await seedStaffPack(state, opts), 'seeded');
    for (const id of IDS) assert.equal(state.agents.get(id)!.state, 'SLEEPING', id);
    assert.deepEqual(registered.sort(), IDS);
    const rows = state.ledger.query();
    assert.equal(rows.filter((r) => r.action === 'STAFF_PACK_MEMBER_CREATED' && r.actor === SEED_ACTOR).length, 3);
    assert.equal(rows.filter((r) => r.action === 'STAFF_PACK_SEEDED').length, 1);

    assert.equal(await seedStaffPack(state, opts), 'done', 'seeded once');
    assert.equal(rows.filter((r) => r.action === 'STAFF_PACK_SEED_STARTED').length, 1);
  });

  it('a restarted control plane reads where seeding stands from the ledger', async () => {
    await addAdmin();
    assert.equal(await seedStaffPack(state, { root: PACK, env: ON, modelHealthy: async () => false }), 'waiting_for_model');
    // A new process: same ledger and agents, nothing in memory. Its own members are not "existing staff".
    const restarted = { ...state } as FactoryState;
    assert.equal(await seedStaffPack(restarted, { root: PACK, env: ON, modelHealthy: async () => true }), 'seeded');
    assert.equal(await seedStaffPack({ ...state } as FactoryState, { root: PACK, env: ON, modelHealthy: async () => true }), 'done');
  });

  it('never touches a factory that already has staff', async () => {
    await addAdmin();
    state.agents.set('factory-manager', { id: 'factory-manager', state: 'SLEEPING' } as never);
    assert.equal(await seedStaffPack(state, { root: PACK, env: ON, modelHealthy: async () => true }), 'skipped_existing');
    assert.deepEqual([...state.agents.keys()], ['factory-manager']);
    assert.equal(state.ledger.query().filter((r) => r.action === 'STAFF_PACK_SEED_SKIPPED').length, 1);
    state.agents.delete('factory-manager');
    assert.equal(await seedStaffPack(state, { root: PACK, env: ON, modelHealthy: async () => true }), 'skipped_existing', 'for good');
    assert.equal(state.agents.size, 0);
  });
});

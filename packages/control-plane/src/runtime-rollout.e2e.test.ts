// TSK-280 (DESIGN_AUTHORITY.md §6.18 RT1, §6.8 L4, GAP-206): Admin-approved runtime rollout.
// The runtime version is factory data, persisted and covered by R1, seeded from env on first boot.
// PUT /api/v1/runtime (admin; privilege runtime.set) rolls out to configuration agents with
// ledgered rebuild and activation smoke gate; failure keeps previous image and compute.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { VersionedConfigStore, FileConfigBackend, type DeployProvider } from '@beercanlabs/factory-registrar';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { IdentityLinkStore } from './identity-links.js';
import { loadSkills, recordSkillChecks } from './skills.js';
import { loadSharedRuntime, saveSharedRuntime, type SharedRuntimePin } from './agent-creation.js';
import { checkRegistry } from './config-store.js';
import { applyConfig, recoverInterruptedDeploys, runDeploy } from './apply.js';
import { registryOf } from '@beercanlabs/factory-registrar';

const ADMIN = 'admin-token-runtime-rollout';
const OPERATOR = 'operator-token-runtime-rollout';
const VIEWER = 'viewer-token-runtime-rollout';

const COMMIT_1 = '1'.repeat(40);
const COMMIT_2 = '2'.repeat(40);
const COMMIT_3 = '3'.repeat(40);
const REPO_COMMIT = '9'.repeat(40);

const DIGEST_1 = '1'.repeat(64);
const DIGEST_2 = '2'.repeat(64);
const DIGEST_3 = '3'.repeat(64);

const IMAGE_1 = `ghcr.io/beercanlabs/agent-runtime@sha256:${DIGEST_1}`;
const IMAGE_2 = `ghcr.io/beercanlabs/agent-runtime@sha256:${DIGEST_2}`;
const IMAGE_3 = `ghcr.io/beercanlabs/agent-runtime@sha256:${DIGEST_3}`;

const KEY = 'runtime-rollout-run-token-key-0123456789abc';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

describe('Admin-approved runtime rollout (TSK-280, RT1, L4, GAP-206)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let ledger: MemoryLedger;
  let port = 0;
  const tokens = new RunTokens(KEY);
  const computeRegistered: Array<{ agentId: string; imageUri: string }> = [];

  const call = async (path: string, method = 'GET', token: string = ADMIN, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-runtime-rollout-'));
    ledger = new MemoryLedger();

    const provider: DeployProvider = {
      async buildImage(agentId, source, skills) {
        return `repo-image:${agentId}:${source.commit}`;
      },
      async buildSkillsImage(agentId, runtime, skills) {
        return `layered-image:${agentId}:${runtime.commit}:${skills.map((s) => s.id).join('-')}`;
      },
      async provisionIdentity() {
        return { identity: 'task-role', executionIdentity: 'exec-role' };
      },
      async registerCompute(agentId, imageUri) {
        computeRegistered.push({ agentId, imageUri });
      },
    };

    const initialRuntime: SharedRuntimePin = {
      repo: 'https://github.com/BeerCanLabs/agent-factory',
      commit: COMMIT_1,
      image: IMAGE_1,
    };

    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'operator', token: OPERATOR, roles: ['operator'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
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
      resolveCommit: async () => REPO_COMMIT,
      secretValues: new Set(),
      defaultModel: 'gemini-2.0-flash', // as an admin sets it: nothing falls back to a name in code (M2)
      idleMs: 0,
      idleTimers: new Map(),
      identityLinks: new IdentityLinkStore(join(dir, 'links')),
      sharedRuntime: initialRuntime,
      deployProvider: provider,
      newAgentsFromConfigurationOnly: true,
      repositoryAgentIds: new Set(['repo-agent']),
    } as unknown as FactoryState;

    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    loadSkills(state, join(dir, 'skills'));
    saveSharedRuntime(state.registryDir, initialRuntime);

    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('1. Authorization & Validation: role gating and image digest / commit validation', async () => {
    // Viewer is rejected with 403
    const viewerPut = await call('/api/v1/runtime', 'PUT', VIEWER, {
      repo: 'https://github.com/BeerCanLabs/agent-factory',
      commit: COMMIT_2,
      image: IMAGE_2,
    });
    assert.equal(viewerPut.status, 403);
    assert.equal(viewerPut.body?.error, 'forbidden');

    // Operator is rejected with 403
    const operatorPut = await call('/api/v1/runtime', 'PUT', OPERATOR, {
      repo: 'https://github.com/BeerCanLabs/agent-factory',
      commit: COMMIT_2,
      image: IMAGE_2,
    });
    assert.equal(operatorPut.status, 403);
    assert.equal(operatorPut.body?.error, 'forbidden');

    // Tag-only image without @sha256:<64-hex> is rejected with 400 invalid_runtime
    const tagOnlyPut = await call('/api/v1/runtime', 'PUT', ADMIN, { wait: true,
      repo: 'https://github.com/BeerCanLabs/agent-factory',
      commit: COMMIT_2,
      image: 'ghcr.io/beercanlabs/agent-runtime:latest',
    });
    assert.equal(tagOnlyPut.status, 400);
    assert.equal(tagOnlyPut.body?.error, 'invalid_runtime');
    assert.match(tagOnlyPut.body?.message, /sha256/i);

    // Non-40-hex commit is rejected with 400 invalid_runtime
    const badCommitPut = await call('/api/v1/runtime', 'PUT', ADMIN, { wait: true,
      repo: 'https://github.com/BeerCanLabs/agent-factory',
      commit: 'main',
      image: IMAGE_2,
    });
    assert.equal(badCommitPut.status, 400);
    assert.equal(badCommitPut.body?.error, 'invalid_runtime');
    assert.match(badCommitPut.body?.message, /40-character hex sha/i);

    // Empty repo is rejected with 400 invalid_runtime
    const emptyRepoPut = await call('/api/v1/runtime', 'PUT', ADMIN, { wait: true,
      repo: '',
      commit: COMMIT_2,
      image: IMAGE_2,
    });
    assert.equal(emptyRepoPut.status, 400);
    assert.equal(emptyRepoPut.body?.error, 'invalid_runtime');
  });

  it('2. Fleet Rollout across 0-skill and 1-skill Configuration Agents', async () => {
    // 2a. Register a skill with declared smoke
    const skillRes = await call('/api/v1/registry/skills', 'POST', ADMIN, {
      repo: 'https://github.com/BeerCanLabs/ping-skill',
      path: '.',
      commit: COMMIT_1,
      manifest: {
        id: 'ping-skill',
        version: '1.0.0',
        name: 'Ping Skill',
        description: 'Ping with smoke test',
        language: 'python',
        entry: 'entry.py',
        requires: { routes: ['ping'] },
        actions: [
          { id: 'ping', route: 'ping', method: 'GET', path: '/ping', hold: false },
        ],
        smoke: {
          action: 'ping',
          input: { check: 'ping' },
        },
      },
    });
    assert.equal(skillRes.status, 201, JSON.stringify(skillRes.body));
    recordSkillChecks(state, 'ping-skill', '1.0.0', { passed: true });
    const approvedSkill = await call('/api/v1/registry/skills/ping-skill/versions/1.0.0/approve', 'POST', ADMIN, {});
    assert.equal(approvedSkill.status, 200);

    // 2b. Create cfg-zero (0 skills)
    const zeroRes = await call('/api/v1/agents', 'POST', ADMIN, {
      id: 'cfg-zero',
      name: 'Config Zero',
      soul: 'You are cfg-zero.',
      memory: { archetype: 'personal-assistant' },
      roles: [],
    });
    assert.equal(zeroRes.status, 201);
    await call('/api/v1/agents/cfg-zero/policy', 'PUT', ADMIN, { routes: ['models'] });

    // Deploy cfg-zero
    const deployZero = await call('/api/v1/registry/agents/cfg-zero/deploy', 'POST', ADMIN, {});
    assert.equal(deployZero.status, 200);
    const cfgZero = state.agents.get('cfg-zero')!;
    assert.equal(cfgZero.state, 'SLEEPING');
    assert.equal(cfgZero.deployedCommit, COMMIT_1);
    assert.equal(cfgZero.artifact, IMAGE_1);
    assert.deepEqual(cfgZero.deployedRuntime, { repo: 'https://github.com/BeerCanLabs/agent-factory', commit: COMMIT_1, image: IMAGE_1 });

    // 2c. Create cfg-one (1 skill)
    const oneRes = await call('/api/v1/agents', 'POST', ADMIN, {
      id: 'cfg-one',
      name: 'Config One',
      soul: 'You are cfg-one.',
      memory: { archetype: 'personal-assistant' },
      roles: [],
    });
    assert.equal(oneRes.status, 201);
    await call('/api/v1/agents/cfg-one/policy', 'PUT', ADMIN, { routes: ['models', 'ping'] });

    // Adopt ping-skill for cfg-one
    await call('/api/v1/agents/cfg-one/skills', 'POST', ADMIN, { skillId: 'ping-skill', version: '1.0.0' });
    await call('/api/v1/agents/cfg-one/skills/ping-skill/adoption/approve', 'POST', ADMIN, {});

    // Deploy cfg-one
    const deployOne = await call('/api/v1/registry/agents/cfg-one/deploy', 'POST', ADMIN, {});
    assert.equal(deployOne.status, 202); // 202 for skills builder deploy

    // Wait for cfg-one to finish deploying
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 20));
      if (state.agents.get('cfg-one')?.state === 'SLEEPING') break;
    }
    const cfgOne = state.agents.get('cfg-one')!;
    assert.equal(cfgOne.state, 'SLEEPING');
    assert.equal(cfgOne.deployedCommit, COMMIT_1);
    assert.ok(cfgOne.artifact.startsWith('layered-image:cfg-one:'));
    assert.deepEqual(cfgOne.deployedRuntime, { repo: 'https://github.com/BeerCanLabs/agent-factory', commit: COMMIT_1, image: IMAGE_1 });

    // 2d. Register and deploy repository-mode agent repo-agent
    state.agents.set('repo-agent', {
      id: 'repo-agent',
      name: 'Repo Agent',
      role: 'Worker',
      state: 'PENDING_DEPLOY',
      provider: 'cloud',
      artifact: '',
      repo: 'https://github.com/BeerCanLabs/repo-agent',
      commit: REPO_COMMIT,
      requires: [],
      ungated: [],
      gated: [],
      triggers: [],
      dir: '/tmp/repo-agent',
    });
    await state.configs!.put({ agentId: 'repo-agent', source: { repo: 'https://github.com/BeerCanLabs/repo-agent', commit: REPO_COMMIT }, skills: [], policy: { routes: ['models'] }, owners: ['token:admin'] }, { updatedBy: 'test', reason: 'init' });
    state.policies.set('repo-agent', { routes: ['models'], budgetUsd: { perRun: 1.0, perDay: 10.0, perMonth: 50.0 } });
    const deployRepo = await call('/api/v1/registry/agents/repo-agent/deploy', 'POST', ADMIN, { commit: REPO_COMMIT });
    assert.equal(deployRepo.status, 202);
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 20));
      if (state.agents.get('repo-agent')?.state === 'SLEEPING') break;
    }
    const repoAgent = state.agents.get('repo-agent')!;
    assert.equal(repoAgent.state, 'SLEEPING');
    assert.equal(repoAgent.deployedCommit, REPO_COMMIT);
    assert.equal(repoAgent.createdFrom, undefined);

    // 2e. GET /api/v1/runtime -> returns v1 and both cfg-zero and cfg-one with upToDate: true
    const runtimeGet1 = await call('/api/v1/runtime', 'GET', VIEWER);
    assert.equal(runtimeGet1.status, 200);
    assert.deepEqual(runtimeGet1.body.runtime, {
      repo: 'https://github.com/BeerCanLabs/agent-factory',
      commit: COMMIT_1,
      image: IMAGE_1,
    });
    const agentList1 = runtimeGet1.body.agents as Array<{ id: string; upToDate: boolean; deployedRuntime: SharedRuntimePin }>;
    assert.equal(agentList1.length, 2, 'only configuration-mode agents are listed');
    assert.deepEqual(agentList1.map((a) => a.id).sort(), ['cfg-one', 'cfg-zero']);
    assert.equal(agentList1.find((a) => a.id === 'cfg-zero')?.upToDate, true);
    assert.equal(agentList1.find((a) => a.id === 'cfg-one')?.upToDate, true);

    // 2f. PUT /api/v1/runtime with runtime v2 -> rolls out to both cfg-zero and cfg-one
    computeRegistered.length = 0;
    const rolloutV2 = await call('/api/v1/runtime', 'PUT', ADMIN, { wait: true,
      repo: 'https://github.com/BeerCanLabs/agent-factory',
      commit: COMMIT_2,
      image: IMAGE_2,
    });
    assert.equal(rolloutV2.status, 200);
    assert.equal(rolloutV2.body.ok, true);
    assert.equal(rolloutV2.body.runtime.commit, COMMIT_2);
    assert.equal(rolloutV2.body.runtime.image, IMAGE_2);

    // Verify ledger has RUNTIME_VERSION_SET
    const setEntry = ledger.query().find((e) => e.action === 'RUNTIME_VERSION_SET');
    assert.ok(setEntry, 'RUNTIME_VERSION_SET was ledgered');
    assert.equal(setEntry.agentId, 'factory');
    assert.equal(setEntry.commit, COMMIT_2);

    // Verify cfg-zero was upgraded
    const updatedZero = state.agents.get('cfg-zero')!;
    assert.equal(updatedZero.deployedCommit, COMMIT_2);
    assert.equal(updatedZero.artifact, IMAGE_2);
    assert.equal(updatedZero.deployedRuntime?.commit, COMMIT_2);
    assert.equal(updatedZero.deployedRuntime?.image, IMAGE_2);

    // Verify cfg-one was upgraded with new layered image on v2
    const updatedOne = state.agents.get('cfg-one')!;
    assert.equal(updatedOne.deployedCommit, COMMIT_2);
    assert.ok(updatedOne.artifact.includes(COMMIT_2));
    assert.equal(updatedOne.deployedRuntime?.commit, COMMIT_2);
    assert.equal(updatedOne.deployedRuntime?.image, IMAGE_2);

    // Verify repo-agent was untouched
    const untouchedRepo = state.agents.get('repo-agent')!;
    assert.equal(untouchedRepo.deployedCommit, REPO_COMMIT);
    assert.equal(untouchedRepo.artifact, `repo-image:repo-agent:${REPO_COMMIT}`);

    // Verify GET /api/v1/runtime reports upToDate: true and deployedRuntime.commit === COMMIT_2
    const runtimeGet2 = await call('/api/v1/runtime', 'GET', VIEWER);
    assert.equal(runtimeGet2.status, 200);
    const agentList2 = runtimeGet2.body.agents as Array<{ id: string; upToDate: boolean; deployedRuntime: SharedRuntimePin }>;
    const getZero = agentList2.find((a) => a.id === 'cfg-zero');
    const getOne = agentList2.find((a) => a.id === 'cfg-one');
    assert.equal(getZero?.upToDate, true);
    assert.equal(getZero?.deployedRuntime.commit, COMMIT_2);
    assert.equal(getOne?.upToDate, true);
    assert.equal(getOne?.deployedRuntime.commit, COMMIT_2);
  });

  it('3. Partial Rollout Failure & Per-Agent Rollback (L4)', async () => {
    const v2ArtifactOne = state.agents.get('cfg-one')!.artifact;

    // Configure smoke so cfg-zero passes smoke on v3, but cfg-one fails smoke on v3
    state.smokeHandler = async ({ agent }) => {
      if (agent.id === 'cfg-one') {
        return { ok: false, error: 'simulated activation smoke failure for cfg-one on v3' };
      }
      return { ok: true };
    };

    try {
      computeRegistered.length = 0;
      const rolloutV3 = await call('/api/v1/runtime', 'PUT', ADMIN, { wait: true,
        repo: 'https://github.com/BeerCanLabs/agent-factory',
        commit: COMMIT_3,
        image: IMAGE_3,
      });
      assert.equal(rolloutV3.status, 200);

      // Verify cfg-zero successfully upgraded to v3
      const zero = state.agents.get('cfg-zero')!;
      assert.equal(zero.deployedCommit, COMMIT_3);
      assert.equal(zero.artifact, IMAGE_3);
      assert.equal(zero.deployedRuntime?.commit, COMMIT_3);

      // Verify cfg-one rolled back to v2
      const one = state.agents.get('cfg-one')!;
      assert.equal(one.deployedCommit, COMMIT_2, 'cfg-one kept v2 deployedCommit');
      assert.equal(one.artifact, v2ArtifactOne, 'cfg-one restored previous v2 layered artifact');
      assert.equal(one.deployedRuntime?.commit, COMMIT_2, 'cfg-one kept v2 deployedRuntime pin');
      assert.equal(state.configs?.current('cfg-one')?.source?.commit, COMMIT_2, 'cfg-one source.commit in config store remains COMMIT_2 on failed smoke upgrade');

      // Verify AGENT_SMOKE_FAILED was ledgered for cfg-one on commit v3
      const failedEntry = ledger.query().find((e) => e.agentId === 'cfg-one' && e.action === 'AGENT_SMOKE_FAILED' && e.commit === COMMIT_3);
      assert.ok(failedEntry, 'AGENT_SMOKE_FAILED was ledgered for cfg-one on v3');

      // Verify compute rollback was called for cfg-one with v2ArtifactOne
      const lastComputeOne = computeRegistered.filter((c) => c.agentId === 'cfg-one').at(-1);
      assert.equal(lastComputeOne?.imageUri, v2ArtifactOne, 'rollback compute registration restored v2 image');

      // Verify GET /api/v1/runtime reports upToDate: false for cfg-one and upToDate: true for cfg-zero
      const runtimeGet3 = await call('/api/v1/runtime', 'GET', VIEWER);
      const agentList3 = runtimeGet3.body.agents as Array<{ id: string; upToDate: boolean; deployedRuntime: SharedRuntimePin }>;
      const getZero = agentList3.find((a) => a.id === 'cfg-zero');
      const getOne = agentList3.find((a) => a.id === 'cfg-one');

      assert.equal(getZero?.upToDate, true);
      assert.equal(getZero?.deployedRuntime.commit, COMMIT_3);

      assert.equal(getOne?.upToDate, false, 'cfg-one is not upToDate after failed upgrade');
      assert.equal(getOne?.deployedRuntime.commit, COMMIT_2, 'cfg-one reports running v2');
    } finally {
      delete state.smokeHandler;
    }
  });

  it('4. Persistence across Restart', async () => {
    // checkRegistry succeeds with _runtime.json present in registryDir
    const regCheck = checkRegistry(state.registryDir!);
    assert.equal(regCheck.ok, true, `checkRegistry should pass with _runtime.json present: ${JSON.stringify(regCheck)}`);

    // loadSharedRuntime from state.registryDir reads back the latest approved pin (v3)
    const pin = loadSharedRuntime(state.registryDir);
    assert.ok(pin);
    assert.equal(pin.repo, 'https://github.com/BeerCanLabs/agent-factory');
    assert.equal(pin.commit, COMMIT_3);
    assert.equal(pin.image, IMAGE_3);
    assert.ok(pin.updatedAt);
    assert.equal(pin.updatedBy, 'token:admin');
  });

  it('5. #336: rollout returns 202 at once and runs in the background; an agents list limits it (canary)', async () => {
    const before = state.agents.get('cfg-one')!.deployedCommit;
    const put = await call('/api/v1/runtime', 'PUT', ADMIN, {
      repo: 'https://github.com/BeerCanLabs/agent-factory',
      commit: COMMIT_2,
      image: IMAGE_2,
      agents: ['cfg-zero'],
    });
    assert.equal(put.status, 202);
    assert.deepEqual(put.body.rollout.agents, ['cfg-zero']);
    let rollout: { done: boolean; remaining: string[] } | null = null;
    for (let i = 0; i < 200; i++) {
      rollout = (await call('/api/v1/runtime', 'GET', VIEWER)).body.rollout;
      if (rollout?.done) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(rollout?.done, true);
    assert.deepEqual(rollout?.remaining, []);
    assert.equal(state.agents.get('cfg-zero')!.deployedCommit, COMMIT_2);
    assert.equal(state.agents.get('cfg-one')!.deployedCommit, before, 'an agent outside the canary list is untouched');
  });

  it('6. GAP-420: an agent with a configuration but no deployedCommit is deployed onto the new pin; one with no configuration only records it', async () => {
    // cfg-undeployed: created from a configuration with a policy, SLEEPING on an older image whose deploy never recorded a
    // deployedCommit (the live case: compute registered, then the deploy failed and restored the empty deployedCommit).
    const created = await call('/api/v1/agents', 'POST', ADMIN, {
      id: 'cfg-undeployed',
      name: 'Config Undeployed',
      soul: 'You are cfg-undeployed.',
      memory: { archetype: 'personal-assistant' },
      roles: [],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    await call('/api/v1/agents/cfg-undeployed/policy', 'PUT', ADMIN, { routes: ['models'] });
    const undeployed = state.agents.get('cfg-undeployed')!;
    undeployed.state = 'SLEEPING';
    undeployed.artifact = IMAGE_1;
    delete undeployed.deployedCommit;
    delete undeployed.deployedRuntime;
    assert.ok(state.configs?.current('cfg-undeployed'), 'cfg-undeployed has a current configuration');

    // cfg-noconfig: a configuration agent with no current configuration has nothing to deploy yet.
    state.agents.set('cfg-noconfig', {
      id: 'cfg-noconfig',
      name: 'Config No Config',
      role: 'Worker',
      state: 'PENDING_DEPLOY',
      provider: 'cloud',
      artifact: '',
      repo: 'https://github.com/BeerCanLabs/agent-factory',
      commit: COMMIT_1,
      requires: [],
      ungated: [],
      gated: [],
      triggers: [],
      dir: '/tmp/cfg-noconfig',
      createdFrom: 'configuration',
    });
    state.policies.set('cfg-noconfig', { routes: ['models'], budgetUsd: { perRun: 1.0, perDay: 10.0, perMonth: 50.0 } });
    assert.equal(state.configs?.current('cfg-noconfig'), undefined);

    const before = (await call('/api/v1/runtime', 'GET', VIEWER)).body.agents as Array<{ id: string; upToDate: boolean; deployedRuntime: unknown }>;
    assert.equal(before.find((a) => a.id === 'cfg-undeployed')?.upToDate, false);
    assert.equal(before.find((a) => a.id === 'cfg-undeployed')?.deployedRuntime, null);

    computeRegistered.length = 0;
    const put = await call('/api/v1/runtime', 'PUT', ADMIN, {
      wait: true,
      repo: 'https://github.com/BeerCanLabs/agent-factory',
      commit: COMMIT_3,
      image: IMAGE_3,
      agents: ['cfg-undeployed', 'cfg-noconfig'],
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));

    // Applied: compute registered on the new image, and the agent records it as deployed.
    const rolled = state.agents.get('cfg-undeployed')!;
    assert.deepEqual(computeRegistered.filter((c) => c.agentId === 'cfg-undeployed').map((c) => c.imageUri), [IMAGE_3]);
    assert.equal(rolled.deployedCommit, COMMIT_3);
    assert.equal(rolled.artifact, IMAGE_3);
    assert.deepEqual(rolled.deployedRuntime, { repo: 'https://github.com/BeerCanLabs/agent-factory', commit: COMMIT_3, image: IMAGE_3 });
    assert.equal(rolled.state, 'SLEEPING');
    assert.ok(ledger.query().some((e) => e.agentId === 'cfg-undeployed' && e.action === 'AGENT_CONFIG_APPLIED' && e.commit === COMMIT_3));
    assert.equal(state.configs?.current('cfg-undeployed')?.source?.commit, COMMIT_3);

    // Not applied: only the pin is recorded, nothing is deployed.
    const noconfig = state.agents.get('cfg-noconfig')!;
    assert.equal(computeRegistered.some((c) => c.agentId === 'cfg-noconfig'), false);
    assert.equal(noconfig.deployedCommit, undefined);
    assert.equal(noconfig.commit, COMMIT_3);
    assert.equal(noconfig.state, 'PENDING_DEPLOY');
    assert.equal(ledger.query().some((e) => e.agentId === 'cfg-noconfig' && e.action === 'AGENT_CONFIG_APPLY_STARTED'), false);

    const after = (await call('/api/v1/runtime', 'GET', VIEWER)).body.agents as Array<{ id: string; upToDate: boolean }>;
    assert.equal(after.find((a) => a.id === 'cfg-undeployed')?.upToDate, true);
    assert.equal(after.find((a) => a.id === 'cfg-noconfig')?.upToDate, false);
  });

  it('7. GAP-420: a failed first deploy during a rollout leaves the never-deployed agent as it was', async () => {
    const created = await call('/api/v1/agents', 'POST', ADMIN, {
      id: 'cfg-undeployed-fail',
      name: 'Config Undeployed Fail',
      soul: 'You are cfg-undeployed-fail.',
      memory: { archetype: 'personal-assistant' },
      roles: [],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    await call('/api/v1/agents/cfg-undeployed-fail/policy', 'PUT', ADMIN, { routes: ['models'] });
    const agent = state.agents.get('cfg-undeployed-fail')!;
    agent.state = 'SLEEPING';
    delete agent.deployedCommit;
    delete agent.deployedRuntime;

    state.smokeHandler = async () => ({ ok: false, error: 'simulated smoke failure' });
    try {
      const put = await call('/api/v1/runtime', 'PUT', ADMIN, {
        wait: true,
        repo: 'https://github.com/BeerCanLabs/agent-factory',
        commit: COMMIT_2,
        image: IMAGE_2,
        agents: ['cfg-undeployed-fail'],
      });
      assert.equal(put.status, 200, JSON.stringify(put.body));
      const after = state.agents.get('cfg-undeployed-fail')!;
      assert.ok(ledger.query().some((e) => e.agentId === 'cfg-undeployed-fail' && e.action === 'AGENT_CONFIG_APPLY_FAILED' && e.commit === COMMIT_2));
      assert.equal(after.deployedCommit, undefined);
      assert.equal(after.deployedRuntime, undefined);
      assert.equal(after.state, 'SLEEPING', 'a failed apply puts back the state the agent had');
    } finally {
      delete state.smokeHandler;
    }
  });

  // GAP-420: a configuration agent created through the API (so it has a current configuration and a policy), then put
  // in the given state with no deployedCommit.
  const neverDeployed = async (id: string, agentState: string) => {
    const created = await call('/api/v1/agents', 'POST', ADMIN, { id, name: id, soul: `You are ${id}.`, memory: { archetype: 'personal-assistant' }, roles: [] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    state.policies.set(id, { routes: ['models'] } as never);
    const agent = state.agents.get(id)!;
    agent.state = agentState as never;
    agent.artifact = IMAGE_1;
    agent.commit = COMMIT_1;
    delete agent.deployedCommit;
    delete agent.deployedRuntime;
    registryOf(state).save(agent);
    assert.ok(state.configs?.current(id));
    return agent;
  };
  const currentPin = () => state.sharedRuntime!;
  const otherPin = () => (currentPin().commit === COMMIT_2 ? { commit: COMMIT_3, image: IMAGE_3 } : { commit: COMMIT_2, image: IMAGE_2 });

  it('8. GAP-420: a rollout never gives a first deploy to an agent held for budget, paused or isolated; an ERROR one is deployed', async () => {
    await neverDeployed('cfg-pending-budget', 'PENDING_BUDGET');
    await neverDeployed('cfg-pending-deploy', 'PENDING_DEPLOY');
    await neverDeployed('cfg-paused', 'PAUSED');
    await neverDeployed('cfg-isolated', 'ISOLATED');
    await neverDeployed('cfg-error', 'ERROR');
    const next = otherPin();
    computeRegistered.length = 0;
    const put = await call('/api/v1/runtime', 'PUT', ADMIN, {
      wait: true,
      repo: 'https://github.com/BeerCanLabs/agent-factory',
      ...next,
      agents: ['cfg-pending-budget', 'cfg-pending-deploy', 'cfg-paused', 'cfg-isolated', 'cfg-error'],
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    for (const [id, held] of [['cfg-pending-budget', 'PENDING_BUDGET'], ['cfg-pending-deploy', 'PENDING_DEPLOY'], ['cfg-paused', 'PAUSED'], ['cfg-isolated', 'ISOLATED']] as const) {
      const agent = state.agents.get(id)!;
      assert.equal(computeRegistered.some((c) => c.agentId === id), false, `${id} is not deployed`);
      assert.equal(agent.deployedCommit, undefined, id);
      assert.equal(agent.state, held, `${id} stays ${held}`);
      assert.equal(agent.commit, next.commit, `${id} records the pin as before`);
      assert.equal(ledger.query().some((e) => e.agentId === id && e.action === 'AGENT_CONFIG_APPLY_STARTED'), false, id);
    }
    const errored = state.agents.get('cfg-error')!;
    assert.deepEqual(computeRegistered.filter((c) => c.agentId === 'cfg-error').map((c) => c.imageUri), [next.image]);
    assert.equal(errored.deployedCommit, next.commit);
    assert.equal(errored.state, 'SLEEPING');
  });

  it('9. GAP-420: the background rollout (202) gives a never-deployed SLEEPING agent its first deploy', async () => {
    await neverDeployed('cfg-background', 'SLEEPING');
    const next = otherPin();
    const put = await call('/api/v1/runtime', 'PUT', ADMIN, { repo: 'https://github.com/BeerCanLabs/agent-factory', ...next, agents: ['cfg-background'] });
    assert.equal(put.status, 202, JSON.stringify(put.body));
    let rollout: { done: boolean } | null = null;
    for (let i = 0; i < 200; i++) {
      rollout = (await call('/api/v1/runtime', 'GET', VIEWER)).body.rollout;
      if (rollout?.done) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(rollout?.done, true);
    const agent = state.agents.get('cfg-background')!;
    assert.equal(agent.deployedCommit, next.commit);
    assert.equal(agent.artifact, next.image);
    const listed = ((await call('/api/v1/runtime', 'GET', VIEWER)).body.agents as Array<{ id: string; upToDate: boolean }>).find((a) => a.id === 'cfg-background');
    assert.equal(listed?.upToDate, true);
  });

  it('10. GAP-420: an agent retired or purged while the rollout runs is not saved again', async () => {
    await neverDeployed('cfg-trigger', 'SLEEPING');
    const retired = await neverDeployed('cfg-retired', 'SLEEPING');
    await neverDeployed('cfg-gone', 'SLEEPING');
    const goneFile = join(state.registryDir!, 'cfg-gone.json');
    const retiredFile = join(state.registryDir!, 'cfg-retired.json');
    assert.ok(existsSync(goneFile));
    // While cfg-trigger deploys, cfg-retired is retired and cfg-gone is purged (record and file removed).
    state.smokeHandler = async ({ agent }) => {
      if (agent.id === 'cfg-trigger') {
        const r = state.agents.get('cfg-retired')!;
        r.state = 'RETIRED_PENDING_PURGE';
        registryOf(state).save(r);
        state.agents.delete('cfg-gone');
        registryOf(state).remove('cfg-gone');
      }
      return { ok: true };
    };
    try {
      const next = otherPin();
      const put = await call('/api/v1/runtime', 'PUT', ADMIN, {
        wait: true,
        repo: 'https://github.com/BeerCanLabs/agent-factory',
        ...next,
        agents: ['cfg-trigger', 'cfg-retired', 'cfg-gone'],
      });
      assert.equal(put.status, 200, JSON.stringify(put.body));
      assert.equal(state.agents.get('cfg-trigger')!.deployedCommit, next.commit);
      assert.equal(existsSync(goneFile), false, 'a purged agent is not written back');
      assert.equal(state.agents.has('cfg-gone'), false);
      assert.equal(retired.commit, COMMIT_1, 'a retired agent is not given the new pin');
      assert.equal(JSON.parse(readFileSync(retiredFile, 'utf8')).commit, COMMIT_1);
      assert.equal(computeRegistered.some((c) => c.agentId === 'cfg-retired' || c.agentId === 'cfg-gone'), false);
    } finally {
      delete state.smokeHandler;
    }
  });

  it('11. GAP-420: a first deploy queued behind a running deploy keeps its flag when it is replayed', async () => {
    const agent = await neverDeployed('cfg-queued', 'SLEEPING');
    const pin = currentPin();
    let smokes = 0;
    // The running deploy fails its smoke, so the agent stays never-deployed; the replayed first deploy then succeeds.
    state.smokeHandler = async ({ agent: a }) => (a.id === 'cfg-queued' && ++smokes === 1 ? { ok: false, error: 'first smoke fails' } : { ok: true });
    try {
      agent.state = 'DEPLOYING';
      const running = runDeploy(state, { agent, actor: 'token:admin', source: { repo: pin.repo, commit: pin.commit }, skills: [], previousState: 'SLEEPING', isApply: true });
      assert.equal(applyConfig(state, 'cfg-queued', 'token:admin', 'runtime-upgrade', { firstDeploy: true }).status, 'pending');
      assert.equal(await running, 'failed');
      for (let i = 0; i < 100 && !state.agents.get('cfg-queued')!.deployedCommit; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(state.agents.get('cfg-queued')!.deployedCommit, pin.commit, 'the queued first deploy ran');
      assert.equal(smokes, 2);
    } finally {
      delete state.smokeHandler;
    }
  });

  // #336: agents deployed on the current pin, and a provider that says how many may be rolled out at once.
  const rollFleet = async (ids: string[], atOnce: number | undefined, smoke: (id: string, attempt: number) => Promise<boolean>) => {
    for (const id of ids) await neverDeployed(id, 'SLEEPING');
    const provider = state.deployProvider!;
    if (atOnce !== undefined) state.deployProvider = { ...provider, rolloutsAtOnce: atOnce } as DeployProvider;
    const attempts = new Map<string, number>();
    const order: string[] = [];
    let running = 0;
    let most = 0;
    state.smokeHandler = async ({ agent }) => {
      const n = (attempts.get(agent.id) ?? 0) + 1;
      attempts.set(agent.id, n);
      order.push(agent.id);
      most = Math.max(most, ++running);
      try {
        await new Promise((r) => setTimeout(r, 30));
        return (await smoke(agent.id, running)) ? { ok: true } : { ok: false, error: 'simulated' };
      } finally {
        running--;
      }
    };
    try {
      const next = otherPin();
      const put = await call('/api/v1/runtime', 'PUT', ADMIN, { wait: true, repo: 'https://github.com/BeerCanLabs/agent-factory', ...next, agents: ids });
      assert.equal(put.status, 200, JSON.stringify(put.body));
      return { attempts, order, most, next, results: put.body.results as Array<{ id: string; status: string }> };
    } finally {
      state.deployProvider = provider;
      delete state.smokeHandler;
    }
  };

  it('12. #336: never more agents at once than the provider allows, and one when it says nothing', async () => {
    const six = await rollFleet(['fl-1', 'fl-2', 'fl-3', 'fl-4', 'fl-5', 'fl-6'], 4, async () => true);
    assert.equal(six.most, 4);
    assert.ok(six.results.every((r) => r.status === 'updated') && six.results.length === 6, JSON.stringify(six.results));
    assert.equal((await rollFleet(['one-1', 'one-2', 'one-3'], undefined, async () => true)).most, 1);
  });

  it('13. #336: an agent whose deploy failed is tried once more at the end, alone; the rest go on', async () => {
    const beside: number[] = [];
    const seen = new Set<string>();
    const out = await rollFleet(['re-1', 're-2', 're-3', 're-4', 're-5'], 2, async (id, running) => {
      if (id === 're-5' || id === 're-4' || id === 're-3') return true;
      if (seen.has(id)) beside.push(running);
      const again = seen.has(id);
      seen.add(id);
      return again && id === 're-1';
    });
    assert.deepEqual(Object.fromEntries(out.attempts), { 're-1': 2, 're-2': 2, 're-3': 1, 're-4': 1, 're-5': 1 });
    assert.deepEqual(out.order.slice(-2), ['re-1', 're-2'], 'after all the others');
    assert.deepEqual(beside, [1, 1], 'alone');
    assert.deepEqual(out.results.map((r) => [r.id, r.status]), [['re-1', 'updated'], ['re-2', 'smoke_failed'], ['re-3', 'updated'], ['re-4', 'updated'], ['re-5', 'updated']]);
    const { rollout } = (await call('/api/v1/runtime', 'GET', VIEWER)).body;
    assert.deepEqual([rollout.done, rollout.remaining, rollout.retry], [true, [], []]);
  });

  it('14. #336: when most agents failed it is the runtime, and none is tried again', async () => {
    const out = await rollFleet(['mo-1', 'mo-2', 'mo-3', 'mo-4'], 2, async (id) => id === 'mo-4');
    assert.deepEqual(Object.fromEntries(out.attempts), { 'mo-1': 1, 'mo-2': 1, 'mo-3': 1, 'mo-4': 1 });
    assert.deepEqual([state.runtimeRollout!.done, state.runtimeRollout!.remaining, state.runtimeRollout!.retry], [true, [], []]);
  });

  const repo = 'https://github.com/BeerCanLabs/agent-factory';
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(done());
  };
  const stored = () => JSON.parse(readFileSync(join(state.registryDir!, '_rollout.json'), 'utf8')) as { commit: string; remaining: string[]; done: boolean };

  it('15. another pin supersedes a rollout that runs: its deploys end, it starts no more, and every agent gets the new pin', async () => {
    const ids = ['su-1', 'su-2', 'su-3', 'su-4', 'su-5'];
    for (const id of ids) await neverDeployed(id, 'SLEEPING');
    const provider = state.deployProvider!;
    state.deployProvider = { ...provider, rolloutsAtOnce: 2 } as DeployProvider;
    const bad = otherPin();
    const held: Array<() => void> = [];
    const smoked: string[] = [];
    state.smokeHandler = async ({ agent }) => {
      smoked.push(`${agent.id}@${agent.deployedRuntime?.commit === bad.commit ? 'bad' : 'good'}`);
      if (agent.deployedRuntime?.commit === bad.commit && agent.id !== 'su-1') await new Promise<void>((r) => held.push(r));
      return { ok: true };
    };
    try {
      assert.equal((await call('/api/v1/runtime', 'PUT', ADMIN, { repo, ...bad, agents: ids })).status, 202);
      await until(() => held.length === 2); // su-1 is on the bad runtime, su-2 and su-3 are on their way
      assert.equal((await call('/api/v1/runtime', 'PUT', ADMIN, { repo, ...bad, agents: ids })).status, 409, 'the same pin');
      const good = otherPin();
      assert.equal((await call('/api/v1/runtime', 'PUT', ADMIN, { repo, ...good, agents: ids })).status, 202);
      assert.deepEqual([stored().commit, stored().remaining], [good.commit, ids], 'a restart would go on with the new one');
      assert.deepEqual([loadSharedRuntime(state.registryDir)?.commit, state.runtimeRollout!.commit], [good.commit, good.commit]);
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(!smoked.some((x) => x.endsWith('good')), 'not before the running deploys have ended');
      held.forEach((end) => end());
      await until(() => state.runtimeRollout!.done);
      assert.deepEqual(smoked.filter((x) => x.endsWith('bad')).sort(), ['su-1@bad', 'su-2@bad', 'su-3@bad']); // two at once, in either order
      for (const id of ids) assert.deepEqual([state.agents.get(id)!.deployedRuntime?.image, state.agents.get(id)!.artifact], [good.image, good.image], id);
      const rows = (id: string) => ledger.query().filter((e) => e.agentId === id && e.action === 'AGENT_DEPLOYED').map((e) => e.commit);
      assert.deepEqual(rows('su-2'), [bad.commit, good.commit]);
      assert.ok(ledger.query().some((e) => e.action === 'RUNTIME_ROLLOUT_SUPERSEDED' && e.commit === bad.commit));
      assert.deepEqual([stored().commit, stored().done], [good.commit, true]);
    } finally {
      state.deployProvider = provider;
      delete state.smokeHandler;
    }
  });

  it('16. a deploy that never returns does not keep another pin from the rest', async () => {
    const ids = ['hu-1', 'hu-2', 'hu-3'];
    for (const id of ids) await neverDeployed(id, 'SLEEPING');
    const provider = state.deployProvider!;
    let hung = 0;
    state.rolloutWaitMs = 60;
    state.deployProvider = { ...provider, registerCompute: (id: string) => (id === 'hu-1' ? (hung++, new Promise<void>(() => {})) : Promise.resolve()) } as DeployProvider;
    try {
      assert.equal((await call('/api/v1/runtime', 'PUT', ADMIN, { repo, ...otherPin(), agents: ids })).status, 202);
      await until(() => hung === 1);
      const good = otherPin();
      assert.equal((await call('/api/v1/runtime', 'PUT', ADMIN, { repo, ...good, agents: ids })).status, 202);
      await until(() => state.runtimeRollout!.done);
      assert.deepEqual(ids.map((id) => state.agents.get(id)!.deployedCommit), [undefined, good.commit, good.commit]);
      assert.equal(hung, 1, 'no second deploy beside it');
      assert.deepEqual(stored().remaining, ['hu-1'], 'left for the next start');
      assert.equal(state.agents.get('hu-1')!.state, 'DEPLOYING', 'a restart repeats it');
    } finally {
      state.deployProvider = provider;
      delete state.rolloutWaitMs;
    }
  });

  it('17. the deploy route keeps what the agent ran until its smoke check has passed, so a restart puts it back', async () => {
    const agent = await neverDeployed('lg-1', 'PENDING_DEPLOY');
    let end: (() => void) | undefined;
    state.smokeHandler = async () => (await new Promise<void>((r) => (end = r)), { ok: true });
    try {
      const deploying = call('/api/v1/registry/agents/lg-1/deploy', 'POST', ADMIN, {});
      await until(() => end !== undefined);
      registryOf(state).save(agent);
      const onDisk = JSON.parse(readFileSync(join(state.registryDir!, 'lg-1.json'), 'utf8'));
      const after = { agents: new Map([['lg-1', onDisk]]), ledger: new MemoryLedger() } as unknown as FactoryState;
      recoverInterruptedDeploys(after, { reapply: false });
      assert.deepEqual([onDisk.state, onDisk.artifact, onDisk.deployedCommit, onDisk.deployedRuntime, onDisk.lastGood], ['ERROR', IMAGE_1, undefined, undefined, undefined]);
      end!();
      assert.equal((await deploying).status, 200);
      assert.deepEqual([agent.deployedCommit, agent.lastGood, agent.admission], [currentPin().commit, undefined, undefined]);

      // Isolated by a person, then deployed by this route, and cut off.
      agent.state = 'ISOLATED';
      end = undefined;
      const again = call('/api/v1/registry/agents/lg-1/deploy', 'POST', ADMIN, {});
      await until(() => end !== undefined);
      const isolated = JSON.parse(readFileSync(join(state.registryDir!, 'lg-1.json'), 'utf8'));
      recoverInterruptedDeploys({ agents: new Map([['lg-1', isolated]]), ledger: new MemoryLedger() } as unknown as FactoryState, { reapply: false });
      assert.equal(isolated.state, 'ISOLATED');
      end!();
      assert.equal((await again).status, 200);
    } finally {
      delete state.smokeHandler;
    }
  });

  it('18. an agent whose first deploy runs keeps its turn until its queued apply has ended, and that has the one more try', async () => {
    const agent = await neverDeployed('pe-1', 'PENDING_DEPLOY');
    let end: (() => void) | undefined;
    const fails = [false, true, false];
    let n = 0;
    state.smokeHandler = async () => {
      const mine = n++;
      if (mine === 0) await new Promise<void>((r) => (end = r));
      return fails[mine] ? { ok: false, error: 'simulated' } : { ok: true };
    };
    try {
      const was = currentPin();
      const deploying = call('/api/v1/registry/agents/pe-1/deploy', 'POST', ADMIN, {});
      await until(() => end !== undefined);
      const next = otherPin();
      assert.equal((await call('/api/v1/runtime', 'PUT', ADMIN, { repo, ...next, agents: ['pe-1'] })).status, 202);
      await until(() => ledger.query().some((e) => e.agentId === 'pe-1' && e.action === 'RUNTIME_ROLLOUT_QUEUED'));
      assert.deepEqual([stored().remaining, stored().done], [['pe-1'], false]);
      end!();
      assert.equal((await deploying).status, 200);
      await until(() => state.runtimeRollout!.done);
      assert.equal(n, 3, 'the first deploy, the queued one that fails, and its one more try');
      assert.notEqual(was.commit, next.commit);
      assert.equal(agent.deployedCommit, next.commit);
    } finally {
      delete state.smokeHandler;
    }
  });

  const lastImage = (id: string) => computeRegistered.filter((c) => c.agentId === id).at(-1)?.imageUri;
  const shown = async (id: string) => ((await call('/api/v1/runtime', 'GET', VIEWER)).body.agents as Array<{ id: string; upToDate: boolean }>).find((a) => a.id === id)!.upToDate;

  it('19. a smoke check that throws puts the previous image back; when that fails too, the next apply deploys again', async () => {
    const agent = await neverDeployed('th-1', 'SLEEPING');
    const good = otherPin();
    assert.equal((await call('/api/v1/runtime', 'PUT', ADMIN, { wait: true, repo, ...good, agents: ['th-1'] })).status, 200);
    const provider = state.deployProvider!;
    state.smokeHandler = async () => {
      throw new Error('simulated throw');
    };
    try {
      assert.equal((await call('/api/v1/runtime', 'PUT', ADMIN, { wait: true, repo, ...otherPin(), agents: ['th-1'] })).status, 200);
      assert.deepEqual([lastImage('th-1'), agent.artifact, agent.deployedRuntime?.image, agent.computeUncertain], [good.image, good.image, good.image, undefined]);

      // The same with a cloud that refuses to take the previous image back.
      const bad = otherPin().image === good.image ? currentPin() : otherPin();
      state.deployProvider = {
        ...provider,
        registerCompute: async (id: string, image: string, ...rest: never[]) => {
          if (image === good.image) throw new Error('refused');
          await (provider.registerCompute as (...a: unknown[]) => Promise<void>)(id, image, ...rest);
        },
      } as DeployProvider;
      await applyConfigEnd('th-1');
      assert.deepEqual([lastImage('th-1'), agent.artifact, agent.computeUncertain], [bad.image, good.image, true]);
    } finally {
      state.deployProvider = provider;
      delete state.smokeHandler;
    }
    // Back to the pin the record names: not taken as done, although everything on the record matches it.
    state.sharedRuntime = { ...state.sharedRuntime!, ...good };
    assert.equal(await shown('th-1'), false);
    await applyConfigEnd('th-1');
    assert.deepEqual([lastImage('th-1'), agent.computeUncertain, await shown('th-1')], [good.image, undefined, true]);
  });
  const applyConfigEnd = async (id: string) => {
    const out = applyConfig(state, id, 'token:admin', 'test');
    assert.equal(out.status, 'started');
    if (out.status === 'started') await out.done;
  };

  it('20. the deploy route puts the previous image back when its smoke check throws, and keeps an isolation set meanwhile', async () => {
    const agent = await neverDeployed('dr-1', 'PENDING_DEPLOY');
    const good = currentPin().image;
    assert.equal((await call('/api/v1/registry/agents/dr-1/deploy', 'POST', ADMIN, {})).status, 200);
    state.sharedRuntime = { ...state.sharedRuntime!, ...otherPin() };
    const deploy = async (smoke: () => Promise<{ ok: boolean; error?: string }>) => {
      state.smokeHandler = smoke as never;
      try {
        return (await call('/api/v1/registry/agents/dr-1/deploy', 'POST', ADMIN, {})).status;
      } finally {
        delete state.smokeHandler;
      }
    };
    assert.equal(await deploy(async () => { throw new Error('simulated throw'); }), 502);
    assert.deepEqual([lastImage('dr-1'), agent.artifact, agent.state], [good, good, 'SLEEPING']);
    for (const ok of [false, true]) {
      agent.state = 'SLEEPING';
      assert.equal(await deploy(async () => ((agent.state = 'ISOLATED'), ok ? { ok } : { ok, error: 'simulated' })), ok ? 200 : 502);
      assert.equal(agent.state, 'ISOLATED');
      assert.equal(lastImage('dr-1'), ok ? currentPin().image : good);
    }
  });
});

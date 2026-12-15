import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Build } from '@aws-sdk/client-codebuild';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { checkRepoUrl } from '@beercanlabs/factory-registrar';
import { AdmissionRefusedError, imageTagFor, MemoryRunStore, noopRuntime, type AdmissionRefusal, type DeployProvider, type SourceRef } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { recordModelProbe } from './model-probe-state.js';
import { DEFAULT_FACTORY_MANAGER_BUDGET_USD, FACTORY_MANAGER_ID } from './factory-manager-admit.js';
import { admissionFailure, buildAgentImage } from '@beercanlabs/factory-property-manager/aws/codebuild';

const ADMIN = 'admin-admission-token';
const REPO = 'https://github.com/BeerCanLabs/SM-donna.git';
const C1 = 'e3410b53beb5bfb037ff1444e1778acd32c39530';
const C2 = '0123456789abcdef0123456789abcdef01234567';
const HEAD = 'ffffffffffffffffffffffffffffffffffffffff';
const ECR = '123456789012.dkr.ecr.us-east-1.amazonaws.com/factory-dynamic-agents';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

type FakeDeploy = DeployProvider & {
  builds: Array<{ agentId: string; source: SourceRef }>;
  computes: Array<{ agentId: string; imageUri: string }>;
  refuse?: AdmissionRefusal;
};

function fakeDeployProvider(): FakeDeploy {
  const fake: FakeDeploy = {
    builds: [],
    computes: [],
    async buildImage(agentId, source) {
      fake.builds.push({ agentId, source });
      if (fake.refuse) throw new AdmissionRefusedError(fake.refuse, `refused: ${fake.refuse}`, 'PRE_BUILD');
      return `${ECR}:${imageTagFor(agentId, source.commit)}`;
    },
    async provisionIdentity(agentId) {
      return { identity: `role/${agentId}` };
    },
    async registerCompute(agentId, imageUri) {
      fake.computes.push({ agentId, imageUri });
    },
  };
  return fake;
}

describe('§6.8 L3/L4: pinned registration, admission build, and SHA-tagged deploy', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let regDir: string;
  let state: FactoryState;
  let deploy: FakeDeploy;
  const resolved: string[] = [];

  async function call(path: string, method = 'GET', body?: unknown) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  async function settled(id: string) {
    for (let i = 0; i < 100; i++) {
      const agent = state.agents.get(id)!;
      if (agent.state !== 'DEPLOYING') return agent;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`${id} still DEPLOYING`);
  }

  function actions(id: string) {
    return state.ledger.query().filter((e) => e.agentId === id);
  }

  before(async () => {
    regDir = mkdtempSync(join(tmpdir(), 'cp-admission-test-'));
    const ledger = new MemoryLedger();
    state = {
      agents: new Map(),
      registryDir: regDir,
      ledger,
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      approvals: new ApprovalStore(),
      // A fallback policy with routes must not count as the agent's own policy (L4).
      policies: new PolicyStore(undefined, { routes: ['anthropic'] }),
      spend: new SpendTracker(),
      resolveCommit: async (repo) => {
        resolved.push(repo);
        if (repo.includes('unreachable')) throw new Error('fatal: could not read Username');
        return HEAD;
      },
    } as FactoryState;
    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  beforeEach(() => {
    deploy = fakeDeployProvider();
    state.deployProvider = deploy;
  });

  after(() => {
    cp.close();
    rmSync(regDir, { recursive: true, force: true });
  });

  it('registration pins the given commit on the agent record', async () => {
    const res = await call('/api/v1/registry/agents', 'POST', { memory: { archetype: 'personal-assistant' }, id: 'donna', name: 'Donna', repo: REPO, commit: C1 });
    assert.equal(res.status, 201);
    assert.equal(res.body.repo, REPO);
    assert.equal(res.body.commit, C1);
    assert.equal(resolved.length, 0, 'an explicit commit is not re-resolved');
    const stored = JSON.parse(readFileSync(join(regDir, 'donna.json'), 'utf8'));
    assert.equal(stored.commit, C1);
    const reg = actions('donna').find((e) => e.action === 'AGENT_REGISTERED');
    assert.equal(reg?.commit, C1);
  });

  it('registration without a commit resolves the default-branch HEAD once and pins it', async () => {
    const res = await call('/api/v1/registry/agents', 'POST', { memory: { archetype: 'personal-assistant' }, id: 'headless', repo: 'https://github.com/example/agent.git' });
    assert.equal(res.status, 201);
    assert.equal(res.body.commit, HEAD);
    assert.deepEqual(resolved, ['https://github.com/example/agent.git']);
    const unresolved = await call('/api/v1/registry/agents', 'POST', { memory: { archetype: 'personal-assistant' }, id: 'nope', repo: 'https://github.com/example/unreachable.git' });
    assert.equal(unresolved.status, 422);
    assert.equal(unresolved.body.error, 'commit_unresolved');
    assert.equal(state.agents.has('nope'), false);
  });

  it('AM1 a registration from a repository must declare an archetype; a pre-AM1 name is accepted with a warning', async () => {
    const missing = await call('/api/v1/registry/agents', 'POST', { id: 'no-archetype', repo: REPO, commit: C1 });
    assert.equal(missing.status, 422);
    assert.equal((missing.body as { error: string }).error, 'archetype_required');
    const legacy = await call('/api/v1/registry/agents', 'POST', { id: 'legacy-archetype', repo: REPO, commit: C1, memory: { archetype: 'episodic' } });
    assert.equal(legacy.status, 201);
    assert.deepEqual((legacy.body as { warnings?: string[] }).warnings, ['memory.archetype "episodic" is deprecated; declare "personal-assistant" (AM1)']);
  });

  it('registration refuses a short or mutable ref, a credentialed URL, and built-in ids', async () => {
    for (const commit of ['main', 'e3410b5', C1.toUpperCase()]) {
      const r = await call('/api/v1/registry/agents', 'POST', { memory: { archetype: 'personal-assistant' }, id: 'bad-commit', repo: REPO, commit });
      assert.equal(r.status, 400, commit);
      assert.equal(r.body.error, 'invalid_commit');
    }
    const cred = await call('/api/v1/registry/agents', 'POST', { memory: { archetype: 'personal-assistant' }, id: 'bad-repo', repo: 'https://x-access-token:ghp_abc@github.com/o/r.git', commit: C1 });
    assert.equal(cred.status, 400);
    assert.equal(cred.body.error, 'invalid_repo');
    assert.equal(checkRepoUrl('--upload-pack=touch /tmp/x'), undefined);
    const builtin = await call('/api/v1/registry/agents', 'POST', { memory: { archetype: 'personal-assistant' }, id: 'gatekeeper-ingress', repo: REPO, commit: C1 });
    assert.equal(builtin.status, 409);
    assert.equal(state.agents.has('gatekeeper-ingress'), false, 'a system service id never becomes an agent');
  });

  it('deploy without the agent’s own policy (or with no routes) is refused 409 policy_required', async () => {
    const res = await call('/api/v1/registry/agents/donna/deploy', 'POST');
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'policy_required');
    state.policies.set('donna', { routes: [] });
    const empty = await call('/api/v1/registry/agents/donna/deploy', 'POST');
    assert.equal(empty.status, 409);
    assert.equal(empty.body.error, 'policy_required');
    assert.equal(deploy.builds.length, 0);
  });

  it('deploy of an agent with no pinned source is refused rather than built from latest', async () => {
    await call('/api/v1/registry/agents', 'POST', { memory: { archetype: 'personal-assistant' }, id: 'unpinned', name: 'No repo' });
    state.policies.set('unpinned', { routes: ['anthropic'] });
    const res = await call('/api/v1/registry/agents/unpinned/deploy', 'POST');
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'commit_required');
    assert.equal(deploy.builds.length, 0);
  });

  it('deploy builds exactly the pinned commit and registers the SHA-tagged image, recording deployedCommit', async () => {
    state.policies.set('donna', { routes: ['xai', 'discord'] });
    const res = await call('/api/v1/registry/agents/donna/deploy', 'POST');
    assert.equal(res.status, 202);
    const agent = await settled('donna');
    assert.deepEqual(deploy.builds, [{ agentId: 'donna', source: { repo: REPO, commit: C1 } }]);
    const image = `${ECR}:donna-${C1.slice(0, 12)}`;
    assert.deepEqual(deploy.computes, [{ agentId: 'donna', imageUri: image }]);
    assert.equal(agent.state, 'SLEEPING');
    assert.equal(agent.deployedCommit, C1);
    assert.equal(agent.artifact, image);
    assert.equal(agent.admission?.status, 'admitted');
    const stored = JSON.parse(readFileSync(join(regDir, 'donna.json'), 'utf8'));
    assert.equal(stored.deployedCommit, C1);
    const deployed = actions('donna').find((e) => e.action === 'AGENT_DEPLOYED');
    assert.ok(deployed, 'AGENT_DEPLOYED ledgered');
    assert.equal(deployed.commit, C1);
    assert.equal(JSON.stringify(actions('donna')).includes('secret'), false);
  });

  it('a failing admission build (tests_failed) refuses the new commit and keeps the running version', async () => {
    deploy.refuse = 'tests_failed';
    const res = await call('/api/v1/registry/agents/donna/deploy', 'POST', { commit: C2 });
    assert.equal(res.status, 202);
    const agent = await settled('donna');
    assert.equal(deploy.computes.length, 0, 'nothing registered for a refused commit');
    assert.equal(agent.admission?.status, 'refused');
    assert.equal(agent.admission?.reason, 'tests_failed');
    assert.equal(agent.admission?.commit, C2);
    assert.equal(agent.admission?.phase, 'PRE_BUILD');
    assert.equal(agent.deployedCommit, C1, 'the admitted commit is still the deployed one');
    assert.equal(agent.state, 'SLEEPING');
    assert.ok(actions('donna').some((e) => e.action === 'AGENT_ADMISSION_REFUSED:tests_failed' && e.commit === C2));
  });

  it('a repository without tests (no_tests) is refused with the reason and never deployed', async () => {
    deploy.refuse = 'no_tests';
    state.policies.set('headless', { routes: ['anthropic'] });
    const res = await call('/api/v1/registry/agents/headless/deploy', 'POST');
    assert.equal(res.status, 202);
    const agent = await settled('headless');
    assert.equal(agent.state, 'ERROR');
    assert.equal(agent.admission?.reason, 'no_tests');
    assert.equal(agent.deployedCommit, undefined);
    assert.equal(deploy.computes.length, 0);
    const got = await call('/api/v1/registry/agents/headless');
    assert.equal(got.body.admission.reason, 'no_tests');
    assert.ok(actions('headless').some((e) => e.action === 'AGENT_ADMISSION_REFUSED:no_tests'));
  });

  it('deploy refuses an invalid commit in the request', async () => {
    const res = await call('/api/v1/registry/agents/donna/deploy', 'POST', { commit: 'latest' });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_commit');
  });
});

describe('AWS admission build (CodeBuild)', () => {
  const failed = (phaseType: string, message: string): Build => ({
    buildStatus: 'FAILED',
    phases: [
      { phaseType: 'SUBMITTED', phaseStatus: 'SUCCEEDED' },
      { phaseType: 'INSTALL', phaseStatus: phaseType === 'INSTALL' ? 'FAILED' : 'SUCCEEDED', contexts: phaseType === 'INSTALL' ? [{ message }] : [] },
      ...(phaseType === 'INSTALL' ? [] : [{ phaseType, phaseStatus: 'FAILED' as const, contexts: [{ statusCode: 'COMMAND_EXECUTION_ERROR', message }] }]),
      { phaseType: 'COMPLETED' },
    ],
  });

  it('maps the buildspec exit codes and failed phase to refusal reasons', () => {
    const cases: Array<[string, string, AdmissionRefusal]> = [
      ['PRE_BUILD', 'Error while executing command: case "$KIND" in ... Reason: exit status 3', 'no_tests'],
      ['PRE_BUILD', 'Error while executing command: KNOWN=... Reason: exit status 6', 'hardcoded_secret'],
      ['PRE_BUILD', 'Error while executing command: case "$KIND" in ... Reason: exit status 4', 'tests_failed'],
      ['INSTALL', 'Error while executing command: git clone. Reason: exit status 5', 'source_unavailable'],
      ['BUILD', 'Error while executing command: docker build. Reason: exit status 1', 'build_failed'],
      ['POST_BUILD', 'Error while executing command: docker push. Reason: exit status 1', 'push_failed'],
    ];
    for (const [phase, message, reason] of cases) {
      const err = admissionFailure(failed(phase, message));
      assert.equal(err.reason, reason, message);
      assert.equal(err.phase, phase);
      assert.ok(err.message.includes(phase));
    }
  });

  it('starts the pinned build and returns the commit-tagged image, polling until it ends', async () => {
    process.env.FACTORY_ECR_REPO_URI = ECR;
    const sent: Array<{ name: string; input: any }> = [];
    let polls = 0;
    const client = {
      async send(cmd: { constructor: { name: string }; input: any }) {
        sent.push({ name: cmd.constructor.name, input: cmd.input });
        if (cmd.constructor.name === 'StartBuildCommand') return { build: { id: 'b-1' } };
        polls += 1;
        return { builds: [{ id: 'b-1', buildStatus: polls < 2 ? 'IN_PROGRESS' : 'SUCCEEDED' }] };
      },
    };
    const image = await buildAgentImage('donna', { repo: REPO, commit: C1 }, { client: client as any, pollMs: 1 });
    assert.equal(image, `${ECR}:donna-e3410b53beb5`);
    const env = Object.fromEntries(sent[0].input.environmentVariablesOverride.map((v: any) => [v.name, v.value]));
    assert.deepEqual(env, { AGENT_ID: 'donna', REPO_URL: REPO, GIT_COMMIT: C1, IMAGE_TAG: 'donna-e3410b53beb5' });
    assert.equal(sent[0].input.sourceLocationOverride, undefined);
    assert.equal(polls, 2);
  });

  it('surfaces a failed build as an AdmissionRefusedError', async () => {
    process.env.FACTORY_ECR_REPO_URI = ECR;
    const client = {
      async send(cmd: { constructor: { name: string } }) {
        if (cmd.constructor.name === 'StartBuildCommand') return { build: { id: 'b-2' } };
        return { builds: [failed('PRE_BUILD', 'Error while executing command: x. Reason: exit status 3')] };
      },
    };
    await assert.rejects(
      buildAgentImage('donna', { repo: REPO, commit: C1 }, { client: client as any, pollMs: 1 }),
      (err: unknown) => err instanceof AdmissionRefusedError && err.reason === 'no_tests' && err.phase === 'PRE_BUILD',
    );
  });
});

describe('E5-S9 (#1168): one action admits the Factory Manager with a default budget', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let dir: string;
  let state: FactoryState;
  const VIEWER = 'viewer-fm-admit-token';
  const OPERATOR = 'operator-fm-admit-token';
  const MODEL = 'model-one.example.com';

  const call = async (token: string | null = ADMIN) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/factory-manager/admit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: '{}',
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const ledgered = () => state.ledger.query().filter((e) => e.agentId === FACTORY_MANAGER_ID && e.action === 'FACTORY_MANAGER_ADMITTED');

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-fm-admit-'));
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'operator', token: OPERATOR, roles: ['operator'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      defaultModel: MODEL,
      sharedRuntime: { repo: 'https://github.com/example/agent-factory', commit: 'd'.repeat(40), image: 'registry.example.com/factory-agent-runtime:test' },
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  after(() => {
    cp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('d: a non-admin gets 403 and nothing is admitted', async () => {
    assert.equal((await call(OPERATOR)).status, 403);
    assert.equal((await call(VIEWER)).status, 403);
    assert.equal((await call(null)).status, 401);
    assert.equal(state.agents.has(FACTORY_MANAGER_ID), false);
  });

  it('c: with no healthy model route it returns 409 naming the readiness cause', async () => {
    const never = await call();
    assert.equal(never.status, 409);
    assert.equal(never.body.error, 'model_route_not_ready');
    assert.equal(never.body.cause, 'model_not_probed');
    recordModelProbe(state.policies, MODEL, { ok: false, code: 502 });
    const failed = await call();
    assert.equal(failed.status, 409);
    assert.equal(failed.body.cause, 'model_probe_failed');
    const saved = state.defaultModel;
    state.defaultModel = undefined;
    const none = await call();
    assert.equal(none.status, 409);
    assert.equal(none.body.cause, 'no_default_model');
    state.defaultModel = saved;
    assert.equal(state.agents.has(FACTORY_MANAGER_ID), false);
    assert.equal(ledgered().length, 0);
  });

  it('a: with a healthy model route an admin admits the Factory Manager with the default budget, and it is ledgered', async () => {
    recordModelProbe(state.policies, MODEL, { ok: true, code: 200 });
    const res = await call();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.agentId, FACTORY_MANAGER_ID);
    assert.equal(res.body.admitted, true);
    assert.equal(res.body.alreadyAdmitted, false);
    assert.deepEqual(res.body.budgetUsd, DEFAULT_FACTORY_MANAGER_BUDGET_USD);
    const agent = state.agents.get(FACTORY_MANAGER_ID)!;
    assert.equal(agent.state, 'PENDING_DEPLOY');
    assert.deepEqual(state.policies.get(FACTORY_MANAGER_ID).budgetUsd, DEFAULT_FACTORY_MANAGER_BUDGET_USD);
    assert.equal(ledgered().length, 1);
    assert.equal(ledgered()[0].actor, 'token:admin');
  });

  it('b: calling again gives the same result with no duplicate agent, budget change or ledger row', async () => {
    const before = JSON.stringify(state.policies.get(FACTORY_MANAGER_ID));
    const res = await call();
    assert.equal(res.status, 200);
    assert.equal(res.body.alreadyAdmitted, true);
    assert.equal(res.body.admitted, true);
    assert.deepEqual(res.body.budgetUsd, DEFAULT_FACTORY_MANAGER_BUDGET_USD);
    assert.equal([...state.agents.keys()].filter((k) => k === FACTORY_MANAGER_ID).length, 1);
    assert.equal(JSON.stringify(state.policies.get(FACTORY_MANAGER_ID)), before);
    assert.equal(ledgered().length, 1);
  });

  it('an admin-tuned budget survives a repeat call', async () => {
    state.policies.set(FACTORY_MANAGER_ID, { ...state.policies.get(FACTORY_MANAGER_ID), budgetUsd: { perDay: 9 } });
    const res = await call();
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.budgetUsd, { perDay: 9 });
  });

  it('a failure after the budget is set still leaves the ledger row, and a retry does not duplicate it', async () => {
    // Back to the state just after creation: the agent exists, held for a budget, with none set.
    state.agents.get(FACTORY_MANAGER_ID)!.state = 'PENDING_BUDGET';
    state.policies.archive([FACTORY_MANAGER_ID]);
    const rows = () => ledgered().length;
    const base = rows();
    // The configuration store fails when the admission records its version (recordConfig runs last).
    const configs = state.configs!;
    const realPut = configs.put.bind(configs);
    let rowsWhenStoreCalled = -1;
    (configs as unknown as { put: unknown }).put = async () => {
      rowsWhenStoreCalled = rows();
      throw new Error('config store down');
    };
    try {
      await call();
      assert.equal(rowsWhenStoreCalled, base + 1, 'the row is already written when the later step runs and fails');
      assert.equal(rows(), base + 1);
    } finally {
      (configs as unknown as { put: unknown }).put = realPut;
    }
    // A failure after the budget and ledger row, before the state was saved: the agent is still held for a budget.
    state.agents.get(FACTORY_MANAGER_ID)!.state = 'PENDING_BUDGET';
    const putCalls: number[] = [];
    (configs as unknown as { put: unknown }).put = async (...a: unknown[]) => {
      putCalls.push(1);
      return (realPut as (...x: unknown[]) => unknown)(...a);
    };
    let retry: { status: number; body: any };
    try {
      retry = await call();
    } finally {
      (configs as unknown as { put: unknown }).put = realPut;
    }
    assert.equal(retry.status, 200);
    assert.equal(retry.body.alreadyAdmitted, true);
    assert.equal(retry.body.state, 'PENDING_DEPLOY');
    assert.equal(state.agents.get(FACTORY_MANAGER_ID)!.state, 'PENDING_DEPLOY');
    assert.equal(JSON.parse(readFileSync(join(state.registryDir!, `${FACTORY_MANAGER_ID}.json`), 'utf8')).state, 'PENDING_DEPLOY', 'the registry was saved again');
    assert.equal(putCalls.length, 1, 'the configuration version was recorded again');
    assert.equal(rows(), base + 1, 'a retry after a partial failure adds no second row');
  });
});

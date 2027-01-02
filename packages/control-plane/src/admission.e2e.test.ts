import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Build } from '@aws-sdk/client-codebuild';
import { MemoryLedger, payloadHash } from '@beercanlabs/factory-ledger';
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
import { DEFAULT_SOUL, FACTORY_MANAGER_ID, PRE_OPTIONAL_CHANNEL_DEFAULT_SOUL, PREVIOUS_SOUL } from './factory-manager-admit.js';
import { admissionFailure, buildAgentImage, type BuildStage } from '@beercanlabs/factory-property-manager/aws/codebuild';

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

/** Stand-in for the bucket between build stages. */
const handoff = { bucket: 'handoff', folder: () => 'agents/one', readUrl: async (k: string) => `https://read.example/${k}`, writeOnceUrl: async (k: string) => `https://write.example/${k}`, put: async () => undefined };

/** A registry without the tag until the build has run (L4: a published tag is never built again). */
const DIGEST = `sha256:${'d'.repeat(64)}`;
function newTag() {
  let asked = 0;
  return {
    send: async (): Promise<any> => {
      if (asked++ === 0) throw Object.assign(new Error('no such tag'), { name: 'ImageNotFoundException' });
      return { imageDetails: [{ imageDigest: DIGEST }] };
    },
  };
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
      defaultModel: 'test-model',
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
    const cases: Array<[BuildStage, string, string, AdmissionRefusal]> = [
      ['fetch', 'PRE_BUILD', 'Error while executing command: case "$KIND" in ... Reason: exit status 3', 'no_tests'],
      ['fetch', 'PRE_BUILD', 'Error while executing command: KNOWN=... Reason: exit status 6', 'hardcoded_secret'],
      ['test', 'BUILD', 'Error while executing command: case "$KIND" in ... Reason: exit status 4', 'tests_failed'],
      ['fetch', 'INSTALL', 'Error while executing command: git clone. Reason: exit status 5', 'source_unavailable'],
      ['test', 'PRE_BUILD', 'Error while executing command: docker build. Reason: exit status 9', 'build_failed'],
      ['publish', 'POST_BUILD', 'Error while executing command: docker push. Reason: exit status 1', 'push_failed'],
    ];
    for (const [stage, phase, message, reason] of cases) {
      const err = admissionFailure(failed(phase, message), stage);
      assert.equal(err.reason, reason, message);
      assert.equal(err.phase, phase);
      assert.ok(err.message.includes(phase));
    }
  });

  it('starts the pinned build and returns the image by digest, polling until it ends', async () => {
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
    const image = await buildAgentImage('donna', { repo: REPO, commit: C1 }, { client: client as any, ecr: newTag(), handoff, pollMs: 1 });
    assert.equal(image, `${ECR}@${DIGEST}`);
    const env = Object.fromEntries(sent[0].input.environmentVariablesOverride.map((v: any) => [v.name, v.value]));
    assert.deepEqual(env, { AGENT_ID: 'donna', REPO_URL: REPO, GIT_COMMIT: C1, IMAGE_TAG: 'donna-e3410b53beb5', HANDOFF: 'agents/one' });
    for (const s of sent.filter((c) => c.name === 'StartBuildCommand')) assert.deepEqual(Object.keys(s.input).sort(), ['environmentVariablesOverride', 'projectName'], 'only variables are overridden');
    assert.deepEqual(sent.filter((c) => c.name === 'StartBuildCommand').map((c) => c.input.projectName), ['factory-agent-fetcher', 'factory-agent-builder', 'factory-agent-publisher']);
    assert.equal(polls, 4);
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
      buildAgentImage('donna', { repo: REPO, commit: C1 }, { client: client as any, ecr: newTag(), handoff, pollMs: 1 }),
      (err: unknown) => err instanceof AdmissionRefusedError && err.reason === 'no_tests' && err.phase === 'PRE_BUILD',
    );
  });
});

type FmFixture = { cp: http.Server; port: number; dir: string; state: FactoryState };

const FM_VIEWER = 'viewer-fm-admit-token';
const FM_OPERATOR = 'operator-fm-admit-token';
const FM_MODEL = 'model-one.example.com';

async function fmFixture(): Promise<FmFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'cp-fm-admit-'));
  const state = {
    agents: new Map(),
    registryDir: join(dir, 'registry'),
    ledger: new MemoryLedger(),
    auth: bearerAuth([
      { name: 'admin', token: ADMIN, roles: ['admin'] },
      { name: 'operator', token: FM_OPERATOR, roles: ['operator'] },
      { name: 'viewer', token: FM_VIEWER, roles: ['viewer'] },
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
    defaultModel: FM_MODEL,
    sharedRuntime: { repo: 'https://github.com/example/agent-factory', commit: 'd'.repeat(40), image: 'registry.example.com/factory-agent-runtime:test' },
  } as unknown as FactoryState;
  state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
  const cp = createFactoryServer(state);
  const port = await listen(cp);
  return { cp, port, dir, state };
}

async function fmCall(port: number, token: string | null = ADMIN) {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/factory-manager/admit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: '{}',
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const fmRows = (state: FactoryState) => state.ledger.query().filter((e) => e.agentId === FACTORY_MANAGER_ID && e.action === 'FACTORY_MANAGER_ADMITTED');
const fmDisk = (f: FmFixture) => JSON.parse(readFileSync(join(f.dir, 'registry', `${FACTORY_MANAGER_ID}.json`), 'utf8'));

describe('E5-S9 (#1168): one action admits the Factory Manager and sets no budget (X1207)', { concurrency: false }, () => {
  let f: FmFixture;
  let state: FactoryState;
  const call = (token: string | null = ADMIN) => fmCall(f.port, token);
  const ledgered = () => fmRows(state);

  before(async () => {
    f = await fmFixture();
    state = f.state;
  });

  after(() => {
    f.cp.close();
    rmSync(f.dir, { recursive: true, force: true });
  });

  it('d: a non-admin gets 403 and nothing is admitted', async () => {
    assert.equal((await call(FM_OPERATOR)).status, 403);
    assert.equal((await call(FM_VIEWER)).status, 403);
    assert.equal((await call(null)).status, 401);
    assert.equal(state.agents.has(FACTORY_MANAGER_ID), false);
  });

  it('c: with no healthy model route it returns 409 naming the readiness cause', async () => {
    const never = await call();
    assert.equal(never.status, 409);
    assert.equal(never.body.error, 'model_route_not_ready');
    assert.equal(never.body.cause, 'model_not_probed');
    recordModelProbe(state.policies, FM_MODEL, { ok: false, code: 502 });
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

  it('a: with a healthy model route an admin admits the Factory Manager, no budget is set and it is never held for budget (X1207), and it is ledgered', async () => {
    recordModelProbe(state.policies, FM_MODEL, { ok: true, code: 200 });
    const res = await call();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.agentId, FACTORY_MANAGER_ID);
    assert.equal(res.body.admitted, true);
    assert.equal(res.body.alreadyAdmitted, false);
    assert.deepEqual(res.body.budgetUsd, {});
    assert.equal(res.body.budgetApplies, false);
    const agent = state.agents.get(FACTORY_MANAGER_ID)!;
    assert.equal(agent.state, 'PENDING_DEPLOY');
    assert.equal(fmDisk(f).state, 'PENDING_DEPLOY');
    assert.equal(state.policies.has(FACTORY_MANAGER_ID) ? state.policies.get(FACTORY_MANAGER_ID).budgetUsd : undefined, undefined, 'no budget is set');
    assert.notEqual(state.agents.get(FACTORY_MANAGER_ID)!.state, 'PENDING_BUDGET');
    assert.equal(ledgered().length, 1);
    assert.equal(ledgered()[0].actor, 'token:admin');
  });

  it('b: calling again gives the same result with no duplicate agent, budget change or ledger row', async () => {
    const before = JSON.stringify(state.policies.get(FACTORY_MANAGER_ID));
    const res = await call();
    assert.equal(res.status, 200);
    assert.equal(res.body.alreadyAdmitted, true);
    assert.equal(res.body.admitted, true);
    assert.deepEqual(res.body.budgetUsd, {});
    assert.equal([...state.agents.keys()].filter((k) => k === FACTORY_MANAGER_ID).length, 1);
    assert.equal(JSON.stringify(state.policies.get(FACTORY_MANAGER_ID)), before);
    assert.equal(ledgered().length, 1);
  });
});

describe('E5-S9 (#1168): a retry after a partial failure heals the admission without a second ledger row', { concurrency: false }, () => {
  let f: FmFixture;
  before(async () => {
    f = await fmFixture();
    recordModelProbe(f.state.policies, FM_MODEL, { ok: true, code: 200 });
  });
  after(() => {
    f.cp.close();
    rmSync(f.dir, { recursive: true, force: true });
  });

  it('the registry save fails on the first call (it logs and does not throw): the disk stays behind, the retry saves it', async () => {
    const goodDir = f.state.registryDir;
    // A path under a regular file cannot be created, so the registry save fails the way a full or read-only disk does.
    writeFileSync(join(f.dir, 'blocked'), 'x');
    f.state.registryDir = join(f.dir, 'blocked', 'registry');
    const first = await fmCall(f.port);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(existsSync(join(goodDir!, `${FACTORY_MANAGER_ID}.json`)), false, 'nothing reached the real registry directory');
    assert.equal(fmRows(f.state).length, 1);

    f.state.registryDir = goodDir;
    const retry = await fmCall(f.port);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.alreadyAdmitted, true);
    assert.equal(fmDisk(f).state, 'PENDING_DEPLOY', 'the retry persisted the record');
    assert.equal(f.state.agents.get(FACTORY_MANAGER_ID)!.state, 'PENDING_DEPLOY');
    assert.equal(fmRows(f.state).length, 1, 'no second ledger row');
  });

  it('a legacy Factory Manager held for budget is released with no budget set; a repeat writes no second row', async () => {
    const g = await fmFixture();
    try {
      recordModelProbe(g.state.policies, FM_MODEL, { ok: true, code: 200 });
      g.state.agents.set(FACTORY_MANAGER_ID, { id: FACTORY_MANAGER_ID, name: 'Factory Manager', role: 'Factory Manager', state: 'PENDING_BUDGET', provider: 'cloud', artifact: 'registry.example.com/factory-agent-runtime:test', requires: [], ungated: [], gated: [], triggers: [], dir: '/x', memoryPrefix: FACTORY_MANAGER_ID, createdFrom: 'configuration' } as never);
      const first = await fmCall(g.port);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(g.state.agents.get(FACTORY_MANAGER_ID)!.state, 'PENDING_DEPLOY');
      assert.equal(g.state.policies.has(FACTORY_MANAGER_ID) ? g.state.policies.get(FACTORY_MANAGER_ID).budgetUsd : undefined, undefined);
      assert.equal(fmRows(g.state).length, 1);
      const repeat = await fmCall(g.port);
      assert.equal(repeat.body.alreadyAdmitted, true);
      assert.equal(fmRows(g.state).length, 1, 'a repeat writes no second row');
    } finally {
      g.cp.close();
      rmSync(g.dir, { recursive: true, force: true });
    }
  });

  it('the config store fails when the version is recorded: the retry records it again', async () => {
    const g = await fmFixture();
    try {
      recordModelProbe(g.state.policies, FM_MODEL, { ok: true, code: 200 });
      const configs = g.state.configs!;
      const realPut = configs.put.bind(configs);
      let calls = 0;
      // The first put is the creation's; every later one (the admission's version record) fails. recordConfig logs, never throws.
      (configs as unknown as { put: unknown }).put = async (...a: unknown[]) => {
        calls += 1;
        if (calls > 1) throw new Error('config store down');
        return (realPut as (...x: unknown[]) => unknown)(...a);
      };
      const first = await fmCall(g.port);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.ok(calls >= 2, 'the admission tried to record the version and failed');
      assert.ok(g.state.ledger.query().some((e) => e.agentId === FACTORY_MANAGER_ID && e.action === 'CONFIG_VERSION_FAILED'));
      assert.equal(fmRows(g.state).length, 1);

      const afterFirst = calls;
      (configs as unknown as { put: unknown }).put = async (...a: unknown[]) => {
        calls += 1;
        return (realPut as (...x: unknown[]) => unknown)(...a);
      };
      const retry = await fmCall(g.port);
      assert.equal(retry.status, 200, JSON.stringify(retry.body));
      assert.equal(retry.body.alreadyAdmitted, true);
      assert.ok(calls > afterFirst, 'the retry recorded the configuration version again');
      assert.equal(fmRows(g.state).length, 1, 'no second ledger row');
    } finally {
      g.cp.close();
      rmSync(g.dir, { recursive: true, force: true });
    }
  });
});

describe('E7-S1 (#1212): the Manager soul leads with the first-run path', { concurrency: false }, () => {
  const soulOf = (state: FactoryState): string | undefined => state.configs!.current(FACTORY_MANAGER_ID)?.agent?.soul;
  // Rewrites the stored soul the way an admin edit (or the first release) would leave it.
  const setSoul = async (state: FactoryState, soul: string): Promise<void> => {
    const cur = state.configs!.current(FACTORY_MANAGER_ID)!;
    await state.configs!.put({ ...cur, agent: { ...cur.agent, soul } } as never, { updatedBy: 'test', reason: 'set soul', replaces: ['agent'] });
  };
  const withFixture = async (fn: (g: FmFixture) => Promise<void>): Promise<void> => {
    const g = await fmFixture();
    try {
      recordModelProbe(g.state.policies, FM_MODEL, { ok: true, code: 200 });
      await fn(g);
    } finally {
      g.cp.close();
      rmSync(g.dir, { recursive: true, force: true });
    }
  };

  it('a newly admitted Manager runs with the first-run soul, steps in order', async () => {
    await withFixture(async (g) => {
      assert.equal((await fmCall(g.port)).status, 200);
      const soul = soulOf(g.state)!;
      assert.equal(soul, DEFAULT_SOUL);
      const steps = ['Add models', 'Give the Factory Manager a model', 'Add the Agent Builder', 'Set up channels', 'Link chat accounts', 'Hand off to the Agent Builder'];
      const at = steps.map((s) => soul.indexOf(s));
      assert.ok(at.every((i) => i >= 0), `every step is named: ${at}`);
      assert.deepEqual([...at].sort((a, b) => a - b), at, 'the steps appear in order');
      assert.match(soul, /approving comes only from owning an agent or being named/i);
      assert.match(soul, /Set up channels and link channel ids are optional/);
    });
  });

  it('a Manager admitted with no own policy keeps the default policy limits and gains only models and factory.setup', async () => {
    await withFixture(async (g) => {
      const fallback = { routes: ['anthropic'], models: ['example-model'], hosts: ['api.example.com'], tools: { anthropic: { allow: ['read_file'] } } };
      g.state.policies = new PolicyStore(undefined, fallback as never);
      recordModelProbe(g.state.policies, FM_MODEL, { ok: true, code: 200 });
      assert.equal(g.state.policies.has(FACTORY_MANAGER_ID), false);
      const res = await fmCall(g.port);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const own = g.state.policies.get(FACTORY_MANAGER_ID);
      assert.deepEqual(own.models, ['example-model']);
      assert.deepEqual(own.hosts, ['api.example.com']);
      assert.deepEqual(own.tools, { anthropic: { allow: ['read_file'] } });
      assert.deepEqual(own.routes, ['anthropic', 'models']);
      assert.deepEqual(own.delegatedOps, ['factory.setup']);
    });
  });

  it('re-admitting an already admitted Manager grants factory.setup and keeps its other delegations', async () => {
    await withFixture(async (g) => {
      assert.equal((await fmCall(g.port)).status, 200);
      const held = g.state.policies.get(FACTORY_MANAGER_ID);
      g.state.policies.set(FACTORY_MANAGER_ID, { ...held, delegatedOps: ['skills.build'] });
      const again = await fmCall(g.port);
      assert.equal(again.status, 200);
      assert.equal(again.body.alreadyAdmitted, true);
      assert.deepEqual([...(g.state.policies.get(FACTORY_MANAGER_ID).delegatedOps ?? [])].sort(), ['factory.setup', 'skills.build']);
      g.state.policies.set(FACTORY_MANAGER_ID, { ...held, delegatedOps: undefined });
      assert.equal((await fmCall(g.port)).status, 200);
      assert.deepEqual(g.state.policies.get(FACTORY_MANAGER_ID).delegatedOps, ['factory.setup']);
    });
  });

  it('the soul forbids leading with personal-assistant settings and a hand-off to a missing builder, and says to read status or ask', () => {
    assert.match(DEFAULT_SOUL, /Never lead with a private direct-message channel, privacy, schedules or any other personal-assistant setting/);
    assert.match(DEFAULT_SOUL, /Do not claim to hand someone to a builder that is not installed/);
    assert.match(DEFAULT_SOUL, /If a status tool is offered on the turn, read it/);
    assert.match(DEFAULT_SOUL, /ask the admin which ones are/);
    // The soul does not itself open with a personal-assistant lead-in.
    assert.doesNotMatch(DEFAULT_SOUL.split('\n').slice(0, 2).join('\n'), /direct-message|privacy|schedule/i);
  });

  it('the soul holds no hostname, account id or ARN', () => {
    assert.doesNotMatch(DEFAULT_SOUL, /arn:/i);
    assert.doesNotMatch(DEFAULT_SOUL, /\b\d{12}\b/);
    assert.doesNotMatch(DEFAULT_SOUL, /https?:\/\//i);
    assert.doesNotMatch(DEFAULT_SOUL, /\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|org|net|io|dev|local|internal|edu|aws)\b/i);
  });

  it('GAP-408: a Manager admitted with the #1316 soul keeps Chuck handoff and refreshes channel steps to optional', async () => {
    await withFixture(async (g) => {
      await fmCall(g.port);
      await setSoul(g.state, PRE_OPTIONAL_CHANNEL_DEFAULT_SOUL);
      const res = await fmCall(g.port);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const soul = soulOf(g.state)!;
      assert.equal(soul, DEFAULT_SOUL);
      assert.match(soul, /Set up channels and link channel ids are optional/);
      assert.match(soul, /hand budgets, budget approvers, and roles to Chuck Finley/);
    });
  });

  it('a Manager admitted with the old soul has it refreshed once, and the config version is recorded', async () => {
    await withFixture(async (g) => {
      await fmCall(g.port);
      await setSoul(g.state, PREVIOUS_SOUL);
      const before = g.state.configs!.current(FACTORY_MANAGER_ID)!.version;
      const res = await fmCall(g.port);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.alreadyAdmitted, true);
      assert.equal(soulOf(g.state), DEFAULT_SOUL);
      const after = g.state.configs!.current(FACTORY_MANAGER_ID)!.version;
      assert.equal(after, before + 1, 'one new config version');
      assert.ok(g.state.ledger.query().some((e) => e.agentId === FACTORY_MANAGER_ID && e.requestId === `config:${FACTORY_MANAGER_ID}:v${after}`), 'the version is ledgered');
    });
  });

  it('calling admit again is idempotent: no further version once the soul is current', async () => {
    await withFixture(async (g) => {
      await fmCall(g.port);
      await setSoul(g.state, PREVIOUS_SOUL);
      await fmCall(g.port);
      const v = g.state.configs!.current(FACTORY_MANAGER_ID)!.version;
      await fmCall(g.port);
      await fmCall(g.port);
      assert.equal(g.state.configs!.current(FACTORY_MANAGER_ID)!.version, v);
      assert.equal(soulOf(g.state), DEFAULT_SOUL);
      assert.equal(fmRows(g.state).length, 1);
    });
  });

  it('an admin-edited soul is left alone', async () => {
    await withFixture(async (g) => {
      await fmCall(g.port);
      const edited = `${PREVIOUS_SOUL} Also answer in French.`;
      await setSoul(g.state, edited);
      const v = g.state.configs!.current(FACTORY_MANAGER_ID)!.version;
      await fmCall(g.port);
      assert.equal(soulOf(g.state), edited);
      assert.equal(g.state.configs!.current(FACTORY_MANAGER_ID)!.version, v);
      await setSoul(g.state, 'Custom soul.');
      await fmCall(g.port);
      assert.equal(soulOf(g.state), 'Custom soul.');
    });
  });

  it('a previous default with trailing whitespace counts as admin-edited and is not refreshed', async () => {
    await withFixture(async (g) => {
      await fmCall(g.port);
      await setSoul(g.state, `${PREVIOUS_SOUL}\n`);
      const v = g.state.configs!.current(FACTORY_MANAGER_ID)!.version;
      await fmCall(g.port);
      assert.equal(soulOf(g.state), `${PREVIOUS_SOUL}\n`);
      assert.equal(g.state.configs!.current(FACTORY_MANAGER_ID)!.version, v);
    });
  });

  it('a Manager with no stored soul is left alone by the refresh', async () => {
    await withFixture(async (g) => {
      await fmCall(g.port);
      const cur = g.state.configs!.current(FACTORY_MANAGER_ID)!;
      const { soul: _s, ...rest } = cur.agent as Record<string, unknown>;
      await g.state.configs!.put({ ...cur, agent: rest } as never, { updatedBy: 'test', reason: 'remove soul', replaces: ['agent'] });
      const v = g.state.configs!.current(FACTORY_MANAGER_ID)!.version;
      const res = await fmCall(g.port);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(soulOf(g.state), undefined);
      assert.equal(g.state.configs!.current(FACTORY_MANAGER_ID)!.version, v);
    });
  });
});

describe('X1207 (#1207): a house-staff id is reserved; only the admit action creates it without a budget', { concurrency: false }, () => {
  it('an ordinary create or register naming a house-staff id is refused; any other agent is still held for budget', async () => {
    const f = await fmFixture();
    try {
      const create = (id: string) => fetch(`http://127.0.0.1:${f.port}/api/v1/agents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
        body: JSON.stringify({ id, name: id, role: id, soul: 'Do the job.', memory: { archetype: 'purpose-built' } }),
      });
      const taken = await create('skill-builder');
      assert.equal(taken.status, 409, await taken.clone().text());
      assert.equal(((await taken.json()) as { error: string }).error, 'reserved_house_staff_id');
      assert.equal(f.state.agents.has('skill-builder'), false);
      const reg = await fetch(`http://127.0.0.1:${f.port}/api/v1/registry/agents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
        body: JSON.stringify({ repo: 'https://github.com/example/SM-agent-builder', commit: 'a'.repeat(40), cartridge: { id: 'agent-builder', name: 'agent-builder', role: 'x' } }),
      });
      assert.equal(reg.status, 409, await reg.clone().text());
      assert.equal(((await reg.json()) as { error: string }).error, 'reserved_house_staff_id');
      assert.equal(f.state.agents.has('agent-builder'), false);
      const plain = await create('plain-agent');
      assert.ok(plain.status < 300, await plain.text());
      assert.equal(f.state.agents.get('plain-agent')!.state, 'PENDING_BUDGET');
    } finally {
      f.cp.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

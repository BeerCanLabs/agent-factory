import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cloudRunRuntime, parseJobMap, type CloudRunExecutionDesc } from './runtime-cloudrun.js';
import { admissionFailure, buildAgentImage, type GcpBuild } from './gcp/cloudbuild.js';
import { agentEnvironment, registerAgentJob, resolveGcpSecretId } from './gcp/cloudrun.js';
import { deleteAddonServiceAccount, deleteAgentServiceAccount, provisionAddonServiceAccount, provisionAgentServiceAccount } from './gcp/iam.js';
import { AdmissionRefusedError, SKILLS_MANIFEST_ENV, SKILLS_MANIFEST_PATH, type AdmissionRefusal } from './runtime.js';
import type { AgentRecord } from '@beercanlabs/factory-registrar';

const echo: AgentRecord = {
  id: 'echo-agent',
  name: 'Echo',
  role: 'echo',
  state: 'IDLE',
  provider: 'gcp',
  artifact: 'oci://x',
  requires: [],
  triggers: [{ type: 'http', path: '/wake' }],
  dir: '/tmp',
};

describe('parseJobMap', () => {
  it('parses id:job pairs', () => {
    assert.deepEqual(parseJobMap('echo-agent:factory-prod-agent-echo'), {
      'echo-agent': 'factory-prod-agent-echo',
    });
  });
});

describe('cloudRunRuntime', () => {
  function fake() {
    const runs: Array<{ jobName: string; containerName: string; env: Array<{ name: string; value: string }> }> = [];
    const cancelled: string[] = [];
    let execState: CloudRunExecutionDesc = {};
    const rt = cloudRunRuntime({
      projectId: 'bcl-factory',
      region: 'us-central1',
      jobMap: { 'echo-agent': 'factory-prod-agent-echo' },
      api: {
        async runJob(jobName, containerName, env) {
          runs.push({ jobName, containerName, env });
          return { executionName: `projects/bcl-factory/locations/us-central1/jobs/${jobName}/executions/exec-1` };
        },
        async cancelExecution(executionName) {
          cancelled.push(executionName);
        },
        async getExecution() {
          return execState;
        },
      },
    });
    return {
      rt,
      runs,
      cancelled,
      complete: (ok: boolean, message?: string) => {
        execState = {
          completionTime: '2026-10-15T00:00:00Z',
          succeededCount: ok ? 1 : 0,
          failedCount: ok ? 0 : 1,
          conditions: [
            {
              type: 'Completed',
              state: ok ? 'CONDITION_SUCCEEDED' : 'CONDITION_FAILED',
              message,
            },
          ],
        };
      },
    };
  }

  it('RT7 a waiting execution may outlast the job’s own limit; a run keeps it', async () => {
    const limits: Array<number | undefined> = [];
    const rt = cloudRunRuntime({ projectId: 'p', region: 'r', jobMap: { a: 'job-a' }, api: { runJob: async (_j, _c, _e, seconds) => (limits.push(seconds), { executionName: `e${limits.length}` }), cancelExecution: async () => undefined, getExecution: async () => null } });
    const a = { id: 'a' } as AgentRecord;
    await rt.start(a, {}, { runId: 'ready-1', runEnv: {}, ready: 'warm' });
    assert.equal(rt.running('a'), false);
    await rt.start(a, {}, { runId: 'r1', runEnv: {} });
    assert.deepEqual(limits, [12 * 3600, undefined]);
    assert.equal(rt.running('a'), true);
  });

  it('runJob carries run metadata but never secret values', async () => {
    const { rt, runs } = fake();
    const { handle } = await rt.start(
      echo,
      { ECHO_WEBHOOK_SECRET: 'super-secret-value' },
      { runId: 'run-1', runEnv: { FACTORY_RUN_ID: 'run-1', FACTORY_RUN_TOKEN: 'tok' } },
    );
    assert.equal(handle, 'projects/bcl-factory/locations/us-central1/jobs/factory-prod-agent-echo/executions/exec-1');
    const serialized = JSON.stringify(runs[0]);
    assert.ok(serialized.includes('FACTORY_RUN_ID'));
    assert.equal(serialized.includes('super-secret-value'), false);
    assert.equal(serialized.includes('ECHO_WEBHOOK_SECRET'), false);
  });

  it('runs an admitted deploy from factory-agent-<id>, not the static job map', async () => {
    const { rt, runs } = fake();
    await rt.start({ ...echo, deployedCommit: 'a'.repeat(40) }, {}, { runId: 'run-2', runEnv: {} });
    assert.equal(runs[0].jobName, 'factory-agent-echo-agent');
  });

  it('stops by durable handle and reports completion via getExecution', async () => {
    const { rt, cancelled, complete } = fake();
    const { handle } = await rt.start(echo, {}, { runId: 'run-3', runEnv: {} });
    assert.deepEqual(await rt.status!(handle!), { state: 'running' });
    complete(false, 'Container exited with code 4');
    const s = await rt.status!(handle!);
    assert.equal(s.state, 'stopped');
    if (s.state === 'stopped') {
      assert.equal(s.exitCode, 1);
      assert.equal(s.reason, 'Container exited with code 4');
    }
    await rt.stop(echo, 'projects/bcl-factory/locations/us-central1/jobs/x/executions/exec-9');
    assert.deepEqual(cancelled, ['projects/bcl-factory/locations/us-central1/jobs/x/executions/exec-9']);
  });
});

/** Stand-in for the bucket between build stages. */
const handoff = { bucket: 'handoff', folder: () => 'agents/one', readUrl: async (k: string) => `https://read.example/${k}`, writeOnceUrl: async (k: string) => `https://write.example/${k}`, put: async () => undefined };

describe('GCP Cloud Build admission (L3, L4, SK4, K1, S1)', () => {
  const C = 'e3410b53beb5bfb037ff1444e1778acd32c39530';
  const AR = 'us-central1-docker.pkg.dev/bcl-factory/factory-prod-agents/dynamic';

  afterEach(() => {
    delete process.env.FACTORY_GCP_PROJECT;
    delete process.env.FACTORY_ARTIFACT_REGISTRY;
    delete process.env.FACTORY_BUILDER_SA;
    delete process.env.FACTORY_SECRETS_GCP_PREFIX;
    delete process.env.FACTORY_GATEKEEPER_EGRESS_HELD_SECRETS;
  });

  it('maps step exit codes and step IDs to AdmissionRefusedError', () => {
    const cases: Array<[string, string, AdmissionRefusal, string]> = [
      ['test', 'step exited with non-zero status: 3', 'no_tests', 'PRE_BUILD'],
      ['test', 'step exited with non-zero status: 4', 'tests_failed', 'PRE_BUILD'],
      ['test', 'step exited with non-zero status: 6', 'hardcoded_secret', 'PRE_BUILD'],
      ['test', 'step exited with non-zero status: 7', 'archetype_required', 'PRE_BUILD'],
      ['clone', 'step exited with non-zero status: 5', 'source_unavailable', 'INSTALL'],
      ['build', 'step exited with non-zero status: 1', 'build_failed', 'BUILD'],
      ['push', 'step exited with non-zero status: 1', 'push_failed', 'POST_BUILD'],
    ];
    for (const [stepId, detail, reason, phase] of cases) {
      const b: GcpBuild = {
        status: 'FAILURE',
        steps: [{ id: stepId, status: 'FAILURE' }],
        failureInfo: { detail },
      };
      const err = admissionFailure(b);
      assert.equal(err.reason, reason, detail);
      assert.equal(err.phase, phase);
    }
  });

  it('starts the pinned Cloud Build as three stages and returns the image by digest', async () => {
    process.env.FACTORY_GCP_PROJECT = 'bcl-factory';
    process.env.FACTORY_ARTIFACT_REGISTRY = AR;
    process.env.FACTORY_BUILDER_SA = 'factory-prod-cb@bcl-factory.iam.gserviceaccount.com';
    const created: GcpBuild[] = [];
    let polls = 0;
    const client = {
      async createBuild(req: { projectId?: string; build?: GcpBuild }) {
        created.push(req.build!);
        return [{ metadata: { build: { id: `cb-${created.length}` } } }] as any;
      },
      async getBuild() {
        polls += 1;
        return [{ status: polls < 2 ? 'WORKING' : 'SUCCESS' }] as any;
      },
    };
    const DIGEST = `sha256:${'d'.repeat(64)}`;
    let asked = 0;
    const registry = {
      async request() {
        if (asked++ === 0) throw Object.assign(new Error('no such tag'), { code: 404 });
        return { data: { version: `projects/p/locations/l/repositories/r/packages/i/versions/${DIGEST}` } };
      },
    };
    const uri = await buildAgentImage(
      'donna',
      { repo: 'https://github.com/BeerCanLabs/donna-agent.git', commit: C },
      { client, registry, handoff, pollMs: 1 },
    );
    assert.equal(uri, `${AR}@${DIGEST}`);
    assert.deepEqual(created.map((b) => b.steps?.map((s) => s.id)), [['clone', 'scan', 'store'], ['source', 'build', 'upload', 'test'], ['image', 'seal', 'push']]);
    assert.equal(polls, 4);
  });

  it('registers Cloud Run Job with S1 secret filtering, prefix encoding, and gcs:// mind store', async () => {
    process.env.FACTORY_GCP_PROJECT = 'bcl-factory';
    process.env.FACTORY_GCP_REGION = 'us-central1';
    process.env.FACTORY_MIND_BUCKET = 'factory-prod-mind-bcl-factory';
    process.env.FACTORY_SECRETS_GCP_PREFIX = 'factory-prod-';
    process.env.FACTORY_GATEKEEPER_EGRESS_HELD_SECRETS = 'ANTHROPIC_API_KEY,NOTION_API_KEY';

    assert.equal(
      resolveGcpSecretId('connections/notion/token'),
      'factory-prod-connections---notion---token',
    );
    assert.deepEqual(
      agentEnvironment('factory-prod-mind-bcl-factory', 'donna', {
        [SKILLS_MANIFEST_ENV]: SKILLS_MANIFEST_PATH,
      }),
      [
        { name: 'FACTORY_MIND_BUCKET', value: 'factory-prod-mind-bcl-factory' },
        { name: 'MEMORY_STORE_URI', value: 'gcs://factory-prod-mind-bcl-factory' },
        { name: 'MEMORY_PREFIX', value: 'donna' },
        { name: 'MEMORY_DIR', value: '/tmp/mind' },
        { name: 'FACTORY_SKILLS_MANIFEST', value: '/opt/factory/skills.json' },
      ],
    );

    let capturedJob: any;
    const jobName = await registerAgentJob(
      'donna',
      `${AR}@sha256:${"d".repeat(64)}`,
      ['ANTHROPIC_API_KEY', 'DISCORD_BOT_TOKEN'],
      'factory-agent-donna@bcl-factory.iam.gserviceaccount.com',
      'donna',
      { [SKILLS_MANIFEST_ENV]: SKILLS_MANIFEST_PATH },
      {
        client: {
          async createJob(req: any) {
            capturedJob = req.job;
            return [{ promise: async () => {} }] as any;
          },
          async updateJob() {
            return [{ promise: async () => {} }] as any;
          },
        },
      },
    );
    assert.equal(jobName, 'factory-agent-donna');
    const envVars: Array<{ name: string; value?: string; valueSource?: any }> =
      capturedJob.template.template.containers[0].env;
    const names = envVars.map((e) => e.name);
    assert.ok(names.includes('DISCORD_BOT_TOKEN'));
    assert.equal(names.includes('ANTHROPIC_API_KEY'), false, 'gatekeeper-held secret must not be injected');
    const discordSecret = envVars.find((e) => e.name === 'DISCORD_BOT_TOKEN');
    assert.equal(discordSecret?.valueSource?.secretKeyRef?.secret, 'factory-prod-DISCORD_BOT_TOKEN');
  });

  it('provisions agent SA with idempotent GCS Managed Folder IAM binding and S1 secret filtering', async () => {
    process.env.FACTORY_GCP_PROJECT = 'bcl-factory';
    process.env.FACTORY_MIND_BUCKET = 'factory-prod-mind-bcl-factory';
    process.env.FACTORY_SECRETS_GCP_PREFIX = 'factory-prod-';
    process.env.FACTORY_GATEKEEPER_EGRESS_HELD_SECRETS = 'ANTHROPIC_API_KEY';

    const requests: Array<{ url: string; method: string; data?: any }> = [];
    const saEmail = await provisionAgentServiceAccount('donna', ['ANTHROPIC_API_KEY', 'DISCORD_BOT_TOKEN'], {
      client: {
        async request(req) {
          requests.push(req);
          if (req.url.endsWith('/managedFolders') && req.method === 'POST') {
            const err = new Error('exists') as Error & { code?: number };
            err.code = 409;
            throw err;
          }
          if (req.url.includes('/managedFolders/donna%2F/iam') && req.method === 'GET') {
            return {
              data: {
                bindings: [
                  {
                    role: 'roles/storage.objectAdmin',
                    members: ['serviceAccount:factory-agent-donna@bcl-factory.iam.gserviceaccount.com'],
                  },
                ],
              },
            };
          }
          if (req.url.includes(':getIamPolicy?')) {
            return { data: { bindings: [] } };
          }
          return { data: {} };
        },
      },
    });
    assert.equal(saEmail, 'factory-agent-donna@bcl-factory.iam.gserviceaccount.com');
    assert.ok(requests.some((r) => r.url.endsWith('/managedFolders') && r.method === 'POST' && (r.data as any)?.name === 'donna/'));
    const mfGet = requests.find((r) => r.url.includes('/managedFolders/donna%2F/iam') && r.method === 'GET');
    assert.ok(mfGet, 'reads managed folder IAM policy');
    assert.equal(requests.some((r) => r.url.includes('/managedFolders/donna%2F/iam') && r.method === 'PUT'), false, 'idempotent when already bound');
    const secretPost = requests.filter((r) => r.url.endsWith(':setIamPolicy'));
    assert.equal(secretPost.length, 1);
    assert.ok(secretPost[0].url.includes('secrets/factory-prod-DISCORD_BOT_TOKEN'));
  });

  /** Holds policies the way Google Cloud does: conditions need version 3 on both calls, and a stale etag is refused. */
  function policyServer(policies: Record<string, any>, beforeWrite?: (key: string) => void) {
    const refuse = (status: number, why: string) => Object.assign(new Error(why), { response: { status } });
    const conditional = (p: any) => (p.bindings ?? []).some((b: any) => b.condition);
    return {
      policies,
      async request({ url, method, data }: { url: string; method: string; data?: any }) {
        const u = new URL(url);
        const key = u.pathname.match(/\/managedFolders\/([^/]+)%2F\/iam$/)?.[1] ?? u.pathname.match(/\/b\/([^/]+)\/iam$/)?.[1] ?? u.pathname.match(/\/secrets\/([^:]+):/)?.[1];
        if (!key) return { data: {} };
        const now = (policies[key] ??= { version: 1, etag: 'e0', bindings: [] });
        if (method === 'GET') {
          const asked = u.searchParams.get(url.includes('secretmanager') ? 'options.requestedPolicyVersion' : 'optionsRequestedPolicyVersion');
          if (conditional(now) && asked !== '3') throw refuse(400, 'a policy with conditions must be read as version 3');
          return { data: structuredClone(now) };
        }
        beforeWrite?.(key);
        const next = data.policy ?? data;
        if (next.etag !== policies[key].etag) throw refuse(url.includes('secretmanager') ? 409 : 412, 'stale or missing etag');
        if ((conditional(next) || conditional(policies[key])) && next.version !== 3) throw refuse(400, 'conditions need version 3');
        policies[key] = { ...structuredClone(next), etag: `e${Number(policies[key].etag.slice(1)) + 1}` };
        return { data: policies[key] };
      },
    };
  }
  const accessor = 'roles/secretmanager.secretAccessor';
  const account = (id: string) => `serviceAccount:factory-agent-${id}@bcl-factory.iam.gserviceaccount.com`;
  function policyEnv() {
    Object.assign(process.env, { FACTORY_GCP_PROJECT: 'bcl-factory', FACTORY_MIND_BUCKET: 'mind', FACTORY_SECRETS_GCP_PREFIX: 'factory-prod-' });
  }

  const ownMemory = (id: string) => ({ role: 'roles/storage.objectAdmin', members: [account(id)] });

  it('§6.6 each agent is given its own memory folder, once, and the bucket\'s own policy is left alone', async () => {
    policyEnv();
    const admin = { role: 'roles/storage.admin', members: ['serviceAccount:cp@bcl-factory.iam.gserviceaccount.com'] };
    const client = policyServer({ mind: { version: 1, etag: 'e0', bindings: [admin] } });
    for (const id of ['donna', 'echo', 'donna']) await provisionAgentServiceAccount(id, [], { client });
    assert.deepEqual(Object.fromEntries(Object.entries(client.policies).map(([k, p]) => [k, p.bindings])), { mind: [admin], donna: [ownMemory('donna')], echo: [ownMemory('echo')] });
    await provisionAgentServiceAccount('vern', [], { client, memoryPrefix: 'office/vern' });
    assert.deepEqual(client.policies['office%2Fvern'].bindings, [ownMemory('vern')]);
  });

  it('§6.6 a policy changed by someone else is read again, never overwritten', async () => {
    policyEnv();
    let raced = false;
    const other = { role: 'roles/storage.objectViewer', members: ['user:auditor@example.com'], condition: { title: 'until-friday', expression: 'x' } };
    const client = policyServer({}, (key) => {
      if (raced) return;
      raced = true;
      client.policies[key] = { version: 3, etag: 'e7', bindings: [other] };
    });
    await provisionAgentServiceAccount('donna', [], { client });
    assert.deepEqual(client.policies.donna.bindings, [other, ownMemory('donna')]);
  });

  it('§6.6 removing an agent takes its grants and no one else\'s, from its folder and from the bucket', async () => {
    policyEnv();
    const old = (id: string) => ({ ...ownMemory(id), condition: { title: `own-mind-prefix-${id}`, expression: 'x' } });
    const client = policyServer({ mind: { version: 3, etag: 'e0', bindings: [old('donna'), old('echo')] }, donna: { version: 1, etag: 'e0', bindings: [ownMemory('donna')] } });
    assert.deepEqual(await deleteAgentServiceAccount('donna', { client }), ['factory-agent-donna@bcl-factory.iam.gserviceaccount.com']);
    assert.deepEqual([client.policies.mind.bindings, client.policies.donna.bindings], [[old('echo')], []]);
  });

  it('§6.6 a policy that never settles fails the deploy after a few tries', async () => {
    policyEnv();
    let writes = 0;
    const client = policyServer({}, (key) => { client.policies[key].etag = `e${100 + ++writes}`; });
    await assert.rejects(provisionAgentServiceAccount('donna', [], { client }), /etag/);
    assert.ok(writes > 1 && writes <= 10, `${writes} writes`);
  });

  it('S1 a secret grant keeps the secret\'s conditional bindings, and never joins one', async () => {
    policyEnv();
    const temporary = { role: accessor, members: ['user:a@example.com'], condition: { title: 'until-friday', expression: 'request.time < timestamp("2027-01-01T00:00:00Z")' } };
    const client = policyServer({ 'factory-prod-DISCORD_BOT_TOKEN': { version: 3, etag: 'e4', bindings: [temporary] } });
    for (const id of ['donna', 'echo', 'donna']) await provisionAgentServiceAccount(id, ['DISCORD_BOT_TOKEN'], { client });
    assert.deepEqual(client.policies['factory-prod-DISCORD_BOT_TOKEN'].bindings, [temporary, { role: accessor, members: [account('donna'), account('echo')] }]);
  });

  it('§6.6 every agent has an account of its own, and an id that fits keeps its name', async () => {
    policyEnv();
    const ids = ['donna', 'customer-support-east', 'customer-support-west', 'a-b', 'a_b', 'A-b', 'a-b-', 'customer-support'];
    const names = [];
    for (const id of ids) names.push((await provisionAgentServiceAccount(id, [], { client: policyServer({}) })).split('@')[0]);
    assert.equal(new Set(names).size, ids.length, names.join(' '));
    for (const n of names) assert.match(n, /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);
    assert.deepEqual([names[0], names[3], names[7]], ['factory-agent-donna', 'factory-agent-a-b', 'factory-agent-customer-support']);
    assert.ok(names.every((n, i) => [0, 3, 7].includes(i) || !n.startsWith('factory-agent-')), 'no id can spell another agent\'s derived name');
  });

  it('S1 creates the agent account in the agent identity project when there is one, and nothing else there', async () => {
    process.env.FACTORY_GCP_PROJECT = 'bcl-factory';
    process.env.FACTORY_GCP_AGENT_IDENTITY_PROJECT = 'bcl-agents';
    process.env.FACTORY_MIND_BUCKET = 'mind';
    try {
      const urls: string[] = [];
      const email = await provisionAgentServiceAccount('donna', ['DISCORD_BOT_TOKEN'], { client: { async request(r) { urls.push(r.url); return { data: {} }; } } });
      assert.equal(email, 'factory-agent-donna@bcl-agents.iam.gserviceaccount.com');
      assert.deepEqual(urls.filter((u) => u.includes('bcl-agents')), ['https://iam.googleapis.com/v1/projects/bcl-agents/serviceAccounts']);
      assert.ok(urls.some((u) => u.includes('projects/bcl-factory/secrets/')));
    } finally {
      delete process.env.FACTORY_GCP_AGENT_IDENTITY_PROJECT;
    }
  });

  it('AS4 an add-on\'s account may use its own folder of the add-on bucket and nothing else, and is no agent\'s account', async () => {
    policyEnv();
    process.env.FACTORY_GCP_AGENT_IDENTITY_PROJECT = 'bcl-agents';
    try {
      const client = policyServer({});
      const email = await provisionAddonServiceAccount('fleet', 'addons', { client });
      assert.equal(email, 'factory-addon-fleet@bcl-agents.iam.gserviceaccount.com');
      assert.deepEqual(client.policies, { 'addons%2Ffleet': { version: 3, etag: 'e1', bindings: [{ role: 'roles/storage.objectAdmin', members: [`serviceAccount:${email}`] }] } });
      const long = await provisionAddonServiceAccount('customer-support-desk', 'addons', { client });
      assert.match(long, /^factory-addonx-[0-9a-f]{15}@/);
      await deleteAddonServiceAccount('fleet', 'addons', { client });
      assert.deepEqual(client.policies['addons%2Ffleet'].bindings, []);
    } finally {
      delete process.env.FACTORY_GCP_AGENT_IDENTITY_PROJECT;
    }
  });

  it('BR1 an agent job on the agents subnet carries the tag its firewall rules target', async () => {
    Object.assign(process.env, { FACTORY_GCP_PROJECT: 'p', FACTORY_GCP_REGION: 'r', FACTORY_GCP_VPC_NETWORK: 'n', FACTORY_GCP_AGENTS_SUBNET: 's' });
    try {
      let job: any;
      await registerAgentJob('donna', `${AR}@sha256:${'d'.repeat(64)}`, [], 'sa', 'donna', {}, { client: { async createJob(r: any) { job = r.job; return [{ promise: async () => {} }] as any; }, async updateJob() { throw new Error('no'); } } });
      assert.deepEqual(job.template.template.vpcAccess.networkInterfaces, [{ network: 'n', subnetwork: 's', tags: ['factory-agent'] }]);
    } finally {
      for (const k of ['FACTORY_GCP_REGION', 'FACTORY_GCP_VPC_NETWORK', 'FACTORY_GCP_AGENTS_SUBNET']) delete process.env[k];
    }
  });
});

describe('RT6 a Cloud Run start refused for quota is tried again', () => {
  const agent = { id: 'a', provider: 'gcp' } as unknown as Parameters<ReturnType<typeof cloudRunRuntime>['start']>[0];
  const start = (answers: Array<string | Error>) => {
    let n = 0;
    const rt = cloudRunRuntime({
      projectId: 'p', region: 'r', jobMap: {}, startRetryWindowMs: 60, startRetryDelayMs: 10,
      api: {
        runJob: async () => {
          const a = answers[Math.min(n++, answers.length - 1)];
          if (a instanceof Error) throw a;
          return { executionName: a };
        },
        cancelExecution: async () => undefined,
        getExecution: async () => null,
      },
    });
    return { go: () => rt.start(agent, {}, { runId: 'x', runEnv: {} }), tries: () => n };
  };

  it('RT6 retries only an answer that says nothing was started, for a limited time', async () => {
    const quota = new Error('Cloud Run runJob(j) failed (429): quota');
    const ok = start([quota, quota, 'exec-1']);
    assert.equal((await ok.go()).handle, 'exec-1');
    assert.equal(ok.tries(), 3);
    await assert.rejects(start([quota]).go(), /429/);
    const unclear = start([new Error('Cloud Run runJob(j) failed (503): unavailable'), 'exec-2']);
    await assert.rejects(unclear.go(), /503/);
    assert.equal(unclear.tries(), 1, 'it may have started: a second try could start two');
  });
});

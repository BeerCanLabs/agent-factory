import { jobNameOf } from './cloudrun.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSkillsImage, readAgentBuild, type GcpBuild } from './cloudbuild.js';
import { deleteAgentJob, readAgentRunLogs, registerAgentJob } from './cloudrun.js';
import { deleteAgentServiceAccount, provisionAgentServiceAccount } from './iam.js';
import { gcpDeployProvider } from './deploy.js';

describe('GCP DeployProvider parity (TSK-561)', () => {
  it('exposes buildSkillsImage, provisionHelperCompute, purgeCompute, readRunLogs, and readBuild', () => {
    const dp = gcpDeployProvider();
    assert.equal(typeof dp.buildSkillsImage, 'function');
    assert.equal(typeof dp.provisionHelperCompute, 'function');
    assert.equal(typeof dp.purgeCompute, 'function');
    assert.equal(typeof dp.readRunLogs, 'function');
    assert.equal(typeof dp.readBuild, 'function');
  });

  it('L3 buildSkillsImage reads packages with the source account, pushes with the publisher, runs no submitted code, and reports progress', async () => {
    const saved = { ...process.env };
    process.env.FACTORY_GCP_PROJECT = 'acme-proj';
    process.env.FACTORY_GCP_REGION = 'us-central1';
    process.env.FACTORY_ARTIFACT_REGISTRY = 'us-central1-docker.pkg.dev/acme-proj/factory-prod-agents/dynamic';
    process.env.FACTORY_BUILDER_SA = 'factory-prod-cb@acme-proj.iam.gserviceaccount.com';
    try {
      await assert.rejects(
        () => buildSkillsImage('donna', { image: 'docker.io/library/node:22', commit: 'a'.repeat(40) }, [{ id: 's1', version: '1.0.0', packageHash: 'b'.repeat(64) }], { pollMs: 0 }),
        /base image must live in/,
      );

      const updates: string[] = [];
      const created: GcpBuild[] = [];
      const DIGEST = `sha256:${'e'.repeat(64)}`;
      let published = false;
      const registry = {
        async request() {
          if (!published) throw Object.assign(new Error('no such tag'), { code: 404 });
          return { data: { version: `projects/p/locations/l/repositories/r/packages/i/versions/${DIGEST}` } };
        },
      };
      const handoff = { bucket: 'handoff', folder: () => 'agents/one', readUrl: async () => '', writeOnceUrl: async () => '', put: async () => undefined };
      const client = {
        async createBuild(req: any) {
          created.push(req.build);
          published = created.length === 2;
          return [{ metadata: { build: { id: `bld-${created.length}` } } }] as any;
        },
        async getBuild() {
          return [{ id: 'bld-1', status: 'SUCCESS', steps: [{ id: 'push', status: 'SUCCESS' }] }] as any;
        },
      };
      const build = () => buildSkillsImage(
        'donna',
        { image: 'us-central1-docker.pkg.dev/acme-proj/factory-prod-platform/factory-agent-runtime@sha256:' + 'c'.repeat(64), commit: 'a'.repeat(40) },
        [{ id: 'action-scheduling', version: '1.0.0', packageHash: 'd'.repeat(64) }],
        { client, registry, handoff, pollMs: 0, packageStoreUri: 'gcs://cfg/skill-packages', onBuild: (b) => updates.push(`${b.buildId} ${b.status}`) },
      );
      const image = `us-central1-docker.pkg.dev/acme-proj/factory-prod-agents/dynamic@${DIGEST}`;
      assert.equal(await build(), image);
      assert.deepEqual(updates, ['bld-1 QUEUED', 'bld-1 SUCCESS', 'bld-2 QUEUED', 'bld-2 SUCCESS']);
      assert.deepEqual(created.map((b) => b.serviceAccount?.split('/').pop()), ['factory-prod-cb-source@acme-proj.iam.gserviceaccount.com', 'factory-prod-cb@acme-proj.iam.gserviceaccount.com']);
      assert.deepEqual(created.map((b) => b.steps?.map((s) => s.id)), [['skills', 'store'], ['image', 'seal', 'push']]);
      assert.ok(created[0].steps?.[0].env?.includes('PACKAGE_STORE_URI=gcs://cfg/skill-packages'));
      assert.match(created[1].steps?.[1].script ?? '', /docker build --network none/);
      assert.equal(await build(), image, 'L4: the tag is written once');
      assert.equal(created.length, 2);
    } finally {
      process.env = saved;
    }
  });

  it('registerAgentJob attaches factory-agent tag and deleteAgentJob ignores 404', async () => {
    const saved = { ...process.env };
    process.env.FACTORY_GCP_PROJECT = 'acme-proj';
    process.env.FACTORY_GCP_REGION = 'us-central1';
    process.env.FACTORY_GCP_VPC_NETWORK = 'projects/acme-proj/global/networks/v';
    process.env.FACTORY_GCP_AGENTS_SUBNET = 'projects/acme-proj/regions/us-central1/subnetworks/a';
    try {
      let captured: any;
      await registerAgentJob('donna', `us-central1-docker.pkg.dev/acme-proj/r/i@sha256:${'d'.repeat(64)}`, [], 'sa@acme', 'donna', {}, {
        client: {
          async createJob(req: any) {
            captured = req.job;
            return [{ promise: async () => undefined }] as any;
          },
          async updateJob() { throw new Error('unexpected'); },
        },
      });
      assert.deepEqual(captured.template.template.vpcAccess.networkInterfaces[0].tags, ['factory-agent']);

      const missing = await deleteAgentJob('donna', {
        client: { async deleteJob() { const e = new Error('not found') as any; e.code = 5; throw e; } },
      });
      assert.deepEqual(missing, []);
    } finally {
      process.env = saved;
    }
  });

  it('provisionAgentServiceAccount skips mind binding when memory is false and deleteAgentServiceAccount cleans up Managed Folder and legacy IAM', async () => {
    const saved = { ...process.env };
    process.env.FACTORY_GCP_PROJECT = 'acme-proj';
    process.env.FACTORY_MIND_BUCKET = 'mind-bkt';
    try {
      const calls: string[] = [];
      const client = {
        async request(opts: any) {
          calls.push(`${opts.method} ${opts.url}`);
          if (opts.url.includes('/iam?') && opts.method === 'GET') {
            return { data: { bindings: [{ role: 'roles/storage.objectAdmin', members: ['serviceAccount:factory-agent-juror@acme-proj.iam.gserviceaccount.com'] }] } };
          }
          return { data: {} };
        },
      };
      await provisionAgentServiceAccount('juror', [], { client, memory: false });
      assert.ok(!calls.some((c) => c.includes('/iam?') || c.endsWith('/iam') || c.includes('/managedFolders')));
      const deleted = await deleteAgentServiceAccount('juror', { client, memoryPrefix: 'juror' });
      assert.deepEqual(deleted, ['factory-agent-juror@acme-proj.iam.gserviceaccount.com']);
      assert.ok(calls.some((c) => c.startsWith('PUT ') && c.endsWith('/managedFolders/juror%2F/iam')));
      assert.ok(calls.some((c) => c.startsWith('PUT ') && c.endsWith('/b/mind-bkt/iam')));
      assert.ok(calls.some((c) => c.startsWith('DELETE ') && c.includes('serviceAccounts/')));
    } finally {
      process.env = saved;
    }
  });

  it('readAgentRunLogs and readAgentBuild read Cloud Logging entries', async () => {
    const saved = { ...process.env };
    process.env.FACTORY_GCP_PROJECT = 'acme-proj';
    try {
      const filters: string[] = [];
      const fakeFetch = (async (_url: string, init?: RequestInit) => {
        if (init?.body) filters.push((JSON.parse(String(init.body)) as { filter?: string }).filter ?? '');
        return {
          ok: true,
          json: async () => ({ entries: [{ timestamp: '2026-12-27T00:00:00Z', textPayload: 'hello' }] }),
        };
      }) as unknown as typeof fetch;
      const logs = await readAgentRunLogs('donna', 'projects/p/locations/r/jobs/factory-agent-donna/executions/exec-1', {
        limit: 10,
        fetch: fakeFetch,
        getAccessToken: async () => 'tok',
      });
      assert.deepEqual(logs.lines, [{ ts: '2026-12-27T00:00:00Z', message: 'hello' }]);
      assert.match(filters[0], /resource\.labels\.job_name="factory-agent-donna"/);

      process.env.FACTORY_CLOUDRUN_JOBS = 'echo-agent:factory-prod-ag-echo-agent,llm-summarizer:factory-prod-ag-llm-summarizer';
      await readAgentRunLogs('echo-agent', 'projects/p/locations/r/jobs/factory-prod-ag-echo-agent/executions/exec-2', {
        limit: 10,
        fetch: fakeFetch,
        getAccessToken: async () => 'tok',
      });
      assert.match(filters[1], /resource\.labels\.job_name="factory-prod-ag-echo-agent"/);

      const b = await readAgentBuild('donna', 'bld-1', {
        client: { async getBuild() { return [{ id: 'bld-1', status: 'SUCCESS' }] as any; } },
        fetch: fakeFetch,
        getAccessToken: async () => 'tok',
      });
      assert.equal(b.status, 'SUCCESS');
      assert.equal(b.lines[0].message, 'hello');
    } finally {
      process.env = saved;
    }
  });
});

describe('the Cloud Run job of a helper', () => {
  it('has a name Google Cloud takes, for every id, and an agent keeps the name it has', () => {
    assert.equal(jobNameOf('donna'), 'factory-agent-donna');
    assert.equal(jobNameOf('-ready-pool'), 'factory-agent--ready-pool');
    const ids = ['__helper_juror', '__helper_juror-1', '__helper_juror_1', 'a'.repeat(80), 'a_b', 'a-b'];
    for (const id of ids) assert.match(jobNameOf(id), /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/, id);
    assert.equal(new Set(ids.map(jobNameOf)).size, ids.length, 'no two share one');
  });
});

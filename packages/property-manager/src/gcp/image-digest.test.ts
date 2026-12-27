// DESIGN_AUTHORITY.md §6.8 L4 on Google Cloud: a rebuild returns the published image, and a job runs a digest.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentImage } from './cloudbuild.js';
import { registerAgentJob } from './cloudrun.js';
import { arTagDigest } from './image-digest.js';

/** Stand-in for the bucket between build stages. */
const handoff = { bucket: 'handoff', folder: () => 'agents/one', readUrl: async (k: string) => `https://read.example/${k}`, writeOnceUrl: async (k: string) => `https://write.example/${k}`, put: async () => undefined };

const AR = 'us-central1-docker.pkg.dev/example-project/factory-prod-agents/dynamic';
const C = 'e'.repeat(40);
const D = `sha256:${'7'.repeat(64)}`;

function registry(tags: Record<string, string>) {
  const urls: string[] = [];
  return {
    urls,
    async request({ url }: { url: string }) {
      urls.push(url);
      const tag = decodeURIComponent(url.split('/tags/')[1]);
      if (!tags[tag]) throw Object.assign(new Error('not found'), { code: 404 });
      return { data: { version: `projects/example-project/locations/us-central1/repositories/factory-prod-agents/packages/dynamic/versions/${tags[tag]}` } };
    },
  };
}

describe('L4 an agent image is published once and named by digest (Google Cloud)', () => {
  beforeEach(() => {
    process.env.FACTORY_GCP_PROJECT = 'example-project';
    process.env.FACTORY_GCP_REGION = 'us-central1';
    process.env.FACTORY_ARTIFACT_REGISTRY = AR;
    process.env.FACTORY_BUILDER_SA = 'factory-prod-cb@example-project.iam.gserviceaccount.com';
  });

  it('L4 reads the tag from Artifact Registry; only a missing tag is absent', async () => {
    const r = registry({ t: D });
    assert.equal(await arTagDigest(AR, 't', { client: r }), D);
    assert.equal(r.urls[0], 'https://artifactregistry.googleapis.com/v1/projects/example-project/locations/us-central1/repositories/factory-prod-agents/packages/dynamic/tags/t');
    assert.equal(await arTagDigest(AR, 'none', { client: r }), undefined);
    await assert.rejects(arTagDigest(AR, 't', { client: { request: async () => { throw Object.assign(new Error('forbidden'), { code: 403 }); } } }), /forbidden/);
  });

  it('L4 the same source again returns the published image without a build', async () => {
    const client = { async createBuild() { throw new Error('built again'); }, async getBuild() { throw new Error('built again'); } } as any;
    const uri = await buildAgentImage('ada', { repo: 'https://github.com/o/ada', commit: C }, { client, registry: registry({ 'ada-eeeeeeeeeeee': D }), pollMs: 0 });
    assert.equal(uri, `${AR}@${D}`);
  });

  it('L4 a build returns the digest the registry holds', async () => {
    const tags: Record<string, string> = {};
    const client = {
      async createBuild() { return [{ metadata: { build: { id: 'b' } } }]; },
      async getBuild() { tags['ada-eeeeeeeeeeee'] = D; return [{ status: 'SUCCESS' }]; },
    } as any;
    assert.equal(await buildAgentImage('ada', { repo: 'https://github.com/o/ada', commit: C }, { client, registry: registry(tags), handoff, pollMs: 0 }), `${AR}@${D}`);
  });

  it('L4 a job names a digest: a tag is resolved and an unpinned foreign image is refused', async () => {
    const jobs: any[] = [];
    const client = { async createJob(r: any) { jobs.push(r.job); return [{ promise: async () => undefined }]; }, async updateJob() { throw new Error('no'); } } as any;
    const register = (image: string) => registerAgentJob('ada', image, [], 'sa@example', 'ada', {}, { client, registry: registry({ t: D }) });
    await register(`${AR}:t`);
    assert.equal(jobs[0].template.template.containers[0].image, `${AR}@${D}`);
    await assert.rejects(register('docker.io/library/node:22'), /digest/);
  });
});

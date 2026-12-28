import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  cloudRunAddonHost,
  cloudRunAddonServiceBody,
  cloudRunAddonServiceName,
  gcpCloudRunAddonApi,
  type CloudRunAddonApi,
  type CloudRunAddonHostOptions,
  type CloudRunAddonServiceDesc,
} from './addon-host-cloudrun.js';

function fakeApi() {
  const services = new Map<string, { body: Record<string, unknown>; ready: boolean }>();
  const purged: Array<{ bucket: string; prefix: string }> = [];
  const api: CloudRunAddonApi = {
    async getService(name): Promise<CloudRunAddonServiceDesc | null> {
      const s = services.get(name);
      if (!s) return null;
      return {
        name,
        terminalCondition: { type: 'Ready', state: s.ready ? 'CONDITION_SUCCEEDED' : 'CONDITION_PENDING', message: s.ready ? 'ok' : 'starting' },
      };
    },
    async upsertService(name, body) {
      services.set(name, { body, ready: true });
    },
    async deleteService(name) {
      services.delete(name);
    },
    async purgePrefix(bucket, prefix) {
      purged.push({ bucket, prefix });
    },
  };
  return { api, services, purged };
}

const baseOpts = (api: CloudRunAddonApi): CloudRunAddonHostOptions => ({
  api,
  projectId: 'acme-proj',
  projectNumber: '123456',
  region: 'us-central1',
  servicePrefix: 'factory-prod',
  identities: { ensure: async (name) => `factory-addon-${name}@acme-agents.iam.gserviceaccount.com`, remove: async () => undefined },
  vpcNetwork: 'projects/acme-proj/global/networks/factory-prod-vpc',
  subnet: 'projects/acme-proj/regions/us-central1/subnetworks/factory-prod-services',
  dataBucket: 'factory-prod-addons-acme-proj',
  identityToken: async (audience) => `token-for-${audience}`,
});

describe('cloudRunAddonHost (§6.20 AS1–AS5)', () => {
  it('builds an internal-only Cloud Run v2 service with GCS mount and no reserved PORT env', () => {
    const { api } = fakeApi();
    const body = cloudRunAddonServiceBody(baseOpts(api), {
      name: 'fleet',
      image: 'us-central1-docker.pkg.dev/acme-proj/factory-prod-platform/portal@sha256:' + 'a'.repeat(64),
      port: 8080,
      env: { ADDON_NAME: 'fleet', PORT: '8080', PORTAL_FLEET_COMPANY: 'acme' },
    }, 'factory-addon-fleet@acme-agents.iam.gserviceaccount.com') as any;
    assert.equal(body.ingress, 'INGRESS_TRAFFIC_INTERNAL_ONLY');
    assert.equal(body.template.scaling.maxInstanceCount, 1);
    assert.equal(body.template.volumes[0].gcs.bucket, 'factory-prod-addons-acme-proj');
    const envNames = body.template.containers[0].env.map((e: any) => e.name);
    assert.ok(!envNames.includes('PORT'));
    assert.ok(envNames.includes('ADDON_DATA_DIR'));
    assert.equal(body.template.containers[0].ports[0].containerPort, 8080);
  });

  it('ensure, status, remove and purge manage the Cloud Run service and GCS prefix', async () => {
    const fake = fakeApi();
    const host = cloudRunAddonHost(baseOpts(fake.api));
    const svc = cloudRunAddonServiceName('factory-prod', 'fleet');
    const res = await host.ensure({
      name: 'fleet',
      image: 'us-central1-docker.pkg.dev/acme-proj/factory-prod-platform/portal@sha256:' + 'b'.repeat(64),
      port: 8080,
      env: { ADDON_NAME: 'fleet' },
    });
    assert.equal(res.address, `https://${svc}-123456.us-central1.run.app`);
    assert.equal((await host.status('fleet')).running, true);
    await host.remove('fleet');
    assert.equal((await host.status('fleet')).running, false);
    assert.equal(fake.purged.length, 0);
    await host.purge('fleet');
    assert.deepEqual(fake.purged, [{ bucket: 'factory-prod-addons-acme-proj', prefix: 'addons/fleet/' }]);
  });

  const spec = (name: string) => ({ name, image: `us-central1-docker.pkg.dev/acme-proj/p/${name}@sha256:${'a'.repeat(64)}`, port: 8080, env: {} });

  it('AS4: each add-on runs as an account of its own and mounts its own folder, where its data already is', async () => {
    const fake = fakeApi();
    const removed: string[] = [];
    const opts = baseOpts(fake.api);
    const host = cloudRunAddonHost({ ...opts, identities: { ...opts.identities, remove: async (name) => void removed.push(name) } });
    for (const name of ['fleet', 'desk']) await host.ensure(spec(name));
    const templates = ['fleet', 'desk'].map((n) => (fake.services.get(`factory-prod-addon-${n}`)!.body as any).template);
    assert.deepEqual(templates.map((t) => t.serviceAccount), ['factory-addon-fleet@acme-agents.iam.gserviceaccount.com', 'factory-addon-desk@acme-agents.iam.gserviceaccount.com']);
    assert.deepEqual(templates.map((t) => t.volumes[0].gcs.mountOptions), [['only-dir=addons/fleet'], ['only-dir=addons/desk']]);
    for (const t of templates) assert.equal(t.containers[0].env.find((e: any) => e.name === 'ADDON_DATA_DIR').value, t.containers[0].volumeMounts[0].mountPath);
    await host.remove('fleet');
    assert.deepEqual(removed, [], 'its data stays, and so does the account that may read it');
    await host.purge('fleet');
    assert.deepEqual(removed, ['fleet']);
  });

  it('AS4: all its traffic goes through the factory network, where its firewall tag allows no way out', () => {
    const { vpcAccess } = (cloudRunAddonServiceBody(baseOpts(fakeApi().api), spec('fleet'), 'sa') as any).template;
    assert.equal(vpcAccess.egress, 'ALL_TRAFFIC');
    assert.deepEqual(vpcAccess.networkInterfaces[0].tags, ['factory-addon']);
  });

  it('AS3: it is opened to no one, and a factory caller names itself for that one address', async () => {
    const host = cloudRunAddonHost(baseOpts(fakeApi().api));
    const { address } = await host.ensure(spec('fleet'));
    assert.deepEqual(await host.callHeaders!(`${address}/fleet/healthz`), { 'x-serverless-authorization': `Bearer token-for-${address}` });
    assert.equal('grantInvoker' in gcpCloudRunAddonApi({ projectId: 'p', region: 'r' }), false);
  });
});

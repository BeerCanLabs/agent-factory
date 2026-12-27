import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  cloudRunAddonHost,
  cloudRunAddonServiceBody,
  cloudRunAddonServiceName,
  type CloudRunAddonApi,
  type CloudRunAddonHostOptions,
  type CloudRunAddonServiceDesc,
} from './addon-host-cloudrun.js';

function fakeApi() {
  const services = new Map<string, { body: Record<string, unknown>; ready: boolean }>();
  const purged: Array<{ bucket: string; prefix: string }> = [];
  const invokers = new Map<string, string[]>();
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
    async grantInvoker(name, members) {
      invokers.set(name, members);
    },
    async deleteService(name) {
      services.delete(name);
    },
    async purgePrefix(bucket, prefix) {
      purged.push({ bucket, prefix });
    },
  };
  return { api, services, purged, invokers };
}

const baseOpts = (api: CloudRunAddonApi): CloudRunAddonHostOptions => ({
  api,
  projectId: 'acme-proj',
  projectNumber: '123456',
  region: 'us-central1',
  servicePrefix: 'factory-prod',
  serviceAccount: 'factory-prod-addon@acme-proj.iam.gserviceaccount.com',
  vpcNetwork: 'projects/acme-proj/global/networks/factory-prod-vpc',
  subnet: 'projects/acme-proj/regions/us-central1/subnetworks/factory-prod-services',
  dataBucket: 'factory-prod-addons-acme-proj',
  invokers: ['allUsers'],
});

describe('cloudRunAddonHost (§6.20 AS1–AS5)', () => {
  it('builds an internal-only Cloud Run v2 service with GCS mount and no reserved PORT env', () => {
    const { api } = fakeApi();
    const body = cloudRunAddonServiceBody(baseOpts(api), {
      name: 'fleet',
      image: 'us-central1-docker.pkg.dev/acme-proj/factory-prod-platform/portal@sha256:' + 'a'.repeat(64),
      port: 8080,
      env: { ADDON_NAME: 'fleet', PORT: '8080', PORTAL_FLEET_COMPANY: 'acme' },
    }) as any;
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
    assert.deepEqual(fake.invokers.get(svc), ['allUsers']);
    assert.equal((await host.status('fleet')).running, true);
    await host.remove('fleet');
    assert.equal((await host.status('fleet')).running, false);
    assert.equal(fake.purged.length, 0);
    await host.purge('fleet');
    assert.deepEqual(fake.purged, [{ bucket: 'factory-prod-addons-acme-proj', prefix: 'addons/fleet/' }]);
  });
});

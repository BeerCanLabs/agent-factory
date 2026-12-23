import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DockerApi } from './runtime-docker.js';
import { dockerAddonHost, addonContainerName } from './addon-host-docker.js';

function fakeDocker() {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const containers = new Map<string, { id: string; running: boolean; labels: Record<string, string>; body: any }>();
  const volumes = new Set<string>();
  const images = new Set<string>();
  const fail = { pull: false, remove: false };
  let n = 0;
  const api: DockerApi = async (method, path, body) => {
    calls.push({ method, path, body });
    let m = /^\/containers\/create\?name=(.+)$/.exec(path);
    if (m && method === 'POST') {
      if (!images.has((body as any).Image)) return { status: 404, body: { message: 'No such image' } };
      const id = `c${++n}`;
      containers.set(m[1], { id, running: false, labels: (body as any).Labels, body });
      return { status: 201, body: { Id: id } };
    }
    m = /^\/containers\/([^/]+)\/start$/.exec(path);
    if (m) {
      for (const c of containers.values()) if (c.id === m[1]) c.running = true;
      return { status: 204, body: {} };
    }
    m = /^\/containers\/([^/?]+)\/json$/.exec(path);
    if (m) {
      const c = containers.get(m[1]);
      return c ? { status: 200, body: { Id: c.id, State: { Running: c.running }, Config: { Labels: c.labels } } } : { status: 404, body: {} };
    }
    m = /^\/images\/create\?fromImage=([^&]+)&tag=(.+)$/.exec(path);
    if (m && method === 'POST') {
      if (fail.pull) return { status: 404, body: { message: 'manifest unknown' } };
      images.add(`${decodeURIComponent(m[1])}@${decodeURIComponent(m[2])}`);
      return { status: 200, body: {} };
    }
    m = /^\/containers\/([^/?]+)\?force=true$/.exec(path);
    if (m && method === 'DELETE') {
      if (fail.remove) return { status: 500, body: { message: 'busy' } };
      if (!containers.has(m[1])) return { status: 404, body: {} };
      containers.delete(m[1]);
      return { status: 204, body: {} };
    }
    if (path === '/volumes/create') {
      volumes.add((body as any).Name);
      return { status: 201, body: {} };
    }
    m = /^\/volumes\/(.+)$/.exec(path);
    if (m && method === 'DELETE') {
      volumes.delete(m[1]);
      return { status: 204, body: {} };
    }
    return { status: 500, body: { message: `unexpected ${method} ${path}` } };
  };
  return { api, calls, containers, volumes, images, fail };
}

const image = `example/portal@sha256:${'b'.repeat(64)}`;
const spec = { name: 'fleet', image, port: 8080, env: { ADDON_BASE_PATH: '/fleet', FACTORY_URL: 'http://control-plane:8080' } };

describe('§6.20 AS1, AS4 add-on host (Docker): its own hardened container and data, on the agent network', () => {
  it('ensure starts one hardened container on the agent network with its own data volume', async () => {
    const d = fakeDocker();
    const host = dockerAddonHost({ api: d.api, network: 'factory-agents' });
    const { address } = await host.ensure(spec);
    assert.equal(address, 'http://factory-addon-fleet:8080');
    const c = d.containers.get(addonContainerName('fleet'))!;
    assert.ok(c.running);
    const hc = c.body.HostConfig;
    assert.equal(hc.NetworkMode, 'factory-agents');
    assert.equal(hc.Privileged, false);
    assert.equal(hc.ReadonlyRootfs, true);
    assert.deepEqual(hc.CapDrop, ['ALL']);
    assert.deepEqual(hc.Mounts, [{ Type: 'volume', Source: 'factory-addon-fleet-data', Target: '/data' }]);
    assert.ok(c.body.Env.includes('ADDON_DATA_DIR=/data'));
    assert.ok(c.body.Env.includes('ADDON_BASE_PATH=/fleet'));
    assert.ok(d.volumes.has('factory-addon-fleet-data'));
  });

  it('ensure keeps a running container whose spec did not change, and replaces it when the image changes', async () => {
    const d = fakeDocker();
    const host = dockerAddonHost({ api: d.api, network: 'factory-agents' });
    await host.ensure(spec);
    const first = d.containers.get('factory-addon-fleet')!.id;
    await host.ensure(spec);
    assert.equal(d.containers.get('factory-addon-fleet')!.id, first);
    await host.ensure({ ...spec, image: `example/portal@sha256:${'c'.repeat(64)}` });
    const second = d.containers.get('factory-addon-fleet')!;
    assert.notEqual(second.id, first);
    assert.equal(second.body.Image, `example/portal@sha256:${'c'.repeat(64)}`);
    assert.ok(d.volumes.has('factory-addon-fleet-data'), 'the data volume survives an upgrade');
  });

  it('remove keeps the data; purge deletes it; status reports', async () => {
    const d = fakeDocker();
    const host = dockerAddonHost({ api: d.api, network: 'factory-agents' });
    await host.ensure(spec);
    assert.deepEqual(await host.status('fleet'), { running: true, address: 'http://factory-addon-fleet:8080' });
    await host.remove('fleet');
    assert.equal((await host.status('fleet')).running, false);
    assert.ok(d.volumes.has('factory-addon-fleet-data'));
    await host.purge('fleet');
    assert.ok(!d.volumes.has('factory-addon-fleet-data'));
  });

  it('pulls the image by its digest when the host does not have it, and fails when the pull does', async () => {
    const d = fakeDocker();
    const host = dockerAddonHost({ api: d.api, network: 'factory-addons' });
    await host.ensure(spec);
    const pull = d.calls.find((c) => c.path.startsWith('/images/create'));
    assert.equal(pull?.path, `/images/create?fromImage=example%2Fportal&tag=${encodeURIComponent(`sha256:${'b'.repeat(64)}`)}`);
    const again = fakeDocker();
    again.fail.pull = true;
    await assert.rejects(dockerAddonHost({ api: again.api, network: 'factory-addons' }).ensure(spec), /image pull 404/);
  });

  it('a container the Engine will not remove is an error, not a silent success', async () => {
    const d = fakeDocker();
    const host = dockerAddonHost({ api: d.api, network: 'factory-addons' });
    await host.ensure(spec);
    d.fail.remove = true;
    await assert.rejects(host.remove('fleet'), /container remove 500/);
    await assert.rejects(host.purge('fleet'), /container remove 500/);
    assert.ok(d.volumes.has('factory-addon-fleet-data'), 'the data is kept when the container could not be removed');
  });
});

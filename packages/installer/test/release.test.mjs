import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'fi-release-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');

const { generateKeyPair, signMinisign } = await import('@beercanlabs/factory-release-feed');
const { latestPublishedTag, fetchReleaseManifest, readUpgradeManifest, checkManifest, refuseDowngrade, applyReleaseManifest, ensureInstallRelease, RELEASES_API, releaseAssetUrl } = await import('../src/release.mjs');

const kp = generateKeyPair();
const json = (obj) => Buffer.from(JSON.stringify(obj));
const fakeFetch = (files) => async (url) => (files[url] ? { ok: true, status: 200, arrayBuffer: async () => files[url] } : { ok: false, status: 404 });

function signedManifest(manifest, key = kp.secretKey) {
  const body = json(manifest);
  return { body, sig: Buffer.from(signMinisign(body, key)) };
}

const rc = {
  version: '0.1.0-rc.7',
  module_url: 'https://example.test/landing-zone-aws-0.1.0-rc.7.tar.gz',
  module_sha256: 'c'.repeat(64),
  module_path: 'landing-zones/aws',
  images: {
    ...Object.fromEntries(['control_plane_image', 'gatekeeper_egress_image', 'gatekeeper_ingress_image', 'console_image'].map((k) => [k, `public.ecr.aws/example/${k}@sha256:${'a'.repeat(64)}`])),
    shared_runtime_image: 'public.ecr.aws/example/factory-agent-runtime:abc1234',
    shared_runtime_digest: `sha256:${'b'.repeat(64)}`,
    shared_runtime_commit: 'd'.repeat(40),
  },
};

test('latest published release includes a prerelease and skips drafts', async () => {
  const fetchImpl = fakeFetch({
    [RELEASES_API]: json([
      { tag_name: 'v0.1.0-rc.8', draft: true, prerelease: true },
      { tag_name: 'v0.1.0-rc.7', draft: false, prerelease: true },
      { tag_name: 'v0.1.0-rc.3', draft: false, prerelease: true },
    ]),
  });
  assert.equal(await latestPublishedTag({ fetchImpl }), 'v0.1.0-rc.7');
});

test('a signed release manifest is accepted and an unsigned or tampered one is refused', async () => {
  const tag = 'v0.1.0-rc.7';
  const { body, sig } = signedManifest(rc);
  const ok = fakeFetch({
    [releaseAssetUrl(tag, 'release-manifest.json')]: body,
    [releaseAssetUrl(tag, 'release-manifest.json.minisig')]: sig,
  });
  const got = await fetchReleaseManifest(tag, { fetchImpl: ok, keys: [kp.publicKey] });
  assert.equal(got.version, '0.1.0-rc.7');

  const other = generateKeyPair();
  const bad = signedManifest(rc, other.secretKey);
  await assert.rejects(fetchReleaseManifest(tag, {
    fetchImpl: fakeFetch({
      [releaseAssetUrl(tag, 'release-manifest.json')]: bad.body,
      [releaseAssetUrl(tag, 'release-manifest.json.minisig')]: bad.sig,
    }),
    keys: [kp.publicKey],
  }), /signature/);

  await assert.rejects(fetchReleaseManifest(tag, {
    fetchImpl: fakeFetch({
      [releaseAssetUrl(tag, 'release-manifest.json')]: Buffer.from('{"version":"tampered"}'),
      [releaseAssetUrl(tag, 'release-manifest.json.minisig')]: sig,
    }),
    keys: [kp.publicKey],
  }), /signature/);
});

test('an adopter install with no named release and no checkout takes the latest published signed release', async () => {
  const tag = 'v0.1.0-rc.7';
  const { body, sig } = signedManifest(rc);
  const rec = { cloud: 'aws', deployment_id: 'fresh' };
  const said = [];
  await ensureInstallRelease(rec, {
    fetchImpl: fakeFetch({
      [RELEASES_API]: json([{ tag_name: tag, draft: false, prerelease: true }]),
      [releaseAssetUrl(tag, 'release-manifest.json')]: body,
      [releaseAssetUrl(tag, 'release-manifest.json.minisig')]: sig,
    }),
    keys: [kp.publicKey],
    say: (l) => said.push(l),
    preferBundled: false,
  });
  assert.equal(rec.release.version, '0.1.0-rc.7');
  assert.equal(rec.release.module_url, rc.module_url);
  assert.equal(rec.images.control_plane_image, rc.images.control_plane_image);
  assert.match(said.join('\n'), /Using published factory release 0\.1\.0-rc\.7/);
});

test('applyReleaseManifest fills module pins and keeps images the record already named', () => {
  const rec = { cloud: 'aws', images: { control_plane_image: 'already-pinned' } };
  applyReleaseManifest(rec, rc);
  assert.equal(rec.release.module_url, rc.module_url);
  assert.equal(rec.images.control_plane_image, 'already-pinned');
});

test('a named module dir or an answers-file module_url skips release discovery', async () => {
  const rec = { cloud: 'aws', release: { module_url: 'https://example.test/custom.tgz' } };
  await ensureInstallRelease(rec, { fetchImpl: async () => { throw new Error('network'); } });
  assert.equal(rec.release.module_url, 'https://example.test/custom.tgz');
  const rec2 = { cloud: 'aws' };
  await ensureInstallRelease(rec2, { moduleDir: '/tmp/module', fetchImpl: async () => { throw new Error('network'); } });
  assert.equal(rec2.release, undefined);
});

const published = (tag, manifest) => {
  const { body, sig } = signedManifest(manifest);
  return { [releaseAssetUrl(tag, 'release-manifest.json')]: body, [releaseAssetUrl(tag, 'release-manifest.json.minisig')]: sig };
};

test('BR4 a correctly signed manifest of another version is refused: the version must be the one asked for', async () => {
  await assert.rejects(fetchReleaseManifest('v0.1.0-rc.9', { fetchImpl: fakeFetch(published('v0.1.0-rc.9', rc)), keys: [kp.publicKey] }), /asked for 0\.1\.0-rc\.9.*names 0\.1\.0-rc\.7/);
  const url = releaseAssetUrl('v0.1.0-rc.9', 'release-manifest.json');
  await assert.rejects(readUpgradeManifest(url, { fetchImpl: fakeFetch(published('v0.1.0-rc.9', rc)), keys: [kp.publicKey] }), /names 0\.1\.0-rc\.7/);
  assert.equal((await readUpgradeManifest(releaseAssetUrl('v0.1.0-rc.7', 'release-manifest.json'), { fetchImpl: fakeFetch(published('v0.1.0-rc.7', rc)), keys: [kp.publicKey] })).version, '0.1.0-rc.7');
});

test('BR4 an upgrade from a file needs its signature, and a build with no key trusts nothing', async () => {
  const f = join(home, 'm.json');
  const { body, sig } = signedManifest(rc);
  writeFileSync(f, body);
  await assert.rejects(readUpgradeManifest(f, { keys: [kp.publicKey] }), /signed/);
  writeFileSync(`${f}.minisig`, sig);
  assert.equal((await readUpgradeManifest(f, { keys: [kp.publicKey] })).version, '0.1.0-rc.7');
  await assert.rejects(readUpgradeManifest(f, { keys: [] }), /key/);
});

test('BR4 RT1 a manifest must name every platform image, and the module, by digest', () => {
  assert.deepEqual(checkManifest(rc), rc);
  const without = (k) => ({ ...rc, images: Object.fromEntries(Object.entries(rc.images).filter(([n]) => n !== k)) });
  for (const k of ['control_plane_image', 'console_image', 'shared_runtime_image', 'shared_runtime_digest']) assert.throws(() => checkManifest(without(k)), new RegExp(k), k);
  assert.throws(() => checkManifest({ ...rc, images: { ...rc.images, console_image: 'public.ecr.aws/example/factory-console:latest' } }), /console_image/);
  assert.throws(() => checkManifest({ ...rc, images: { ...rc.images, shared_runtime_digest: 'latest' } }), /shared_runtime_digest/);
  assert.throws(() => checkManifest({ ...rc, module_sha256: undefined }), /module_sha256/);
});

test('BR4 an older release is refused without the flag; the same or a newer one is not', () => {
  const at = (version) => ({ release: { version } });
  assert.throws(() => refuseDowngrade(at('0.2.0'), rc), /0\.1\.0-rc\.7 is older than 0\.2\.0.*--allow-downgrade/);
  assert.throws(() => refuseDowngrade(at('0.1.0'), rc), /older/, 'a pre-release is older than its release');
  refuseDowngrade(at('0.2.0'), rc, { allow: true });
  for (const v of ['0.1.0-rc.7', '0.1.0-rc.6', '0.0.9']) refuseDowngrade(at(v), rc);
  refuseDowngrade({}, rc);
});

test('BR4 the latest release found for a new install may not be older than this installer', async () => {
  const files = { [RELEASES_API]: json([{ tag_name: 'v0.1.0-rc.7' }]), ...published('v0.1.0-rc.7', rc) };
  const opts = { fetchImpl: fakeFetch(files), keys: [kp.publicKey], preferBundled: false };
  await assert.rejects(ensureInstallRelease({ cloud: 'aws' }, { ...opts, cliVersion: '0.3.0' }), /older than 0\.3\.0/);
  await ensureInstallRelease({ cloud: 'aws' }, { ...opts, cliVersion: '0.3.0', allowDowngrade: true });
  await ensureInstallRelease({ cloud: 'aws' }, { ...opts, cliVersion: '0.0.0' });
  const named = { cloud: 'aws', release: { version: '0.1.0-rc.7' } };
  await ensureInstallRelease(named, { ...opts, cliVersion: '0.3.0' });
  assert.equal(named.release.module_url, rc.module_url, 'a release named by the operator is their choice');
});

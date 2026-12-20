import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'fi-release-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');

const { generateKeyPair, signMinisign } = await import('@beercanlabs/factory-release-feed');
const { latestPublishedTag, fetchReleaseManifest, applyReleaseManifest, ensureInstallRelease, RELEASES_API, releaseAssetUrl } = await import('../src/release.mjs');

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
  module_sha256: 'abc',
  module_path: 'landing-zones/aws',
  images: { control_plane_image: 'public.ecr.aws/example/factory-control-plane@sha256:' + 'a'.repeat(64) },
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

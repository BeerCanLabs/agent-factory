import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, signMinisign, verifyMinisign, verifyArtifact, sha256Hex, selectUpdate, compareVersions, satisfies, validateFeed } from '../src/index.mjs';

const kp = generateKeyPair();
const other = generateKeyPair();

test('a good signature verifies and returns the trusted comment', () => {
  assert.equal(verifyMinisign('hello', signMinisign('hello', kp.secretKey, 'file:x'), kp.publicKey), 'file:x');
});

test('signature failures are rejected', () => {
  const sig = signMinisign('hello', kp.secretKey);
  assert.throws(() => verifyMinisign('hellO', sig, kp.publicKey), /verification failed/);
  assert.throws(() => verifyMinisign('hello', sig, other.publicKey), /unknown key/);
  const lines = sig.split('\n'); lines[2] = 'trusted comment: forged';
  assert.throws(() => verifyMinisign('hello', lines.join('\n'), kp.publicKey), /trusted comment/);
  assert.throws(() => verifyMinisign('hello', 'garbage', kp.publicKey), /untrusted comment/);
});

test('artifact verification checks sha256 then signature', () => {
  const buf = Buffer.from('artifact-bytes');
  const asset = { url: 'https://x', sha256: sha256Hex(buf), signature: signMinisign(buf, kp.secretKey) };
  verifyArtifact(buf, asset, kp.publicKey);
  assert.throws(() => verifyArtifact(Buffer.from('tampered'), asset, kp.publicKey), /sha256 mismatch/);
  assert.throws(() => verifyArtifact(buf, { ...asset, signature: signMinisign(buf, other.secretKey) }, kp.publicKey), /unknown key/);
});

test('versions, ranges and channel selection', () => {
  assert.equal(compareVersions('1.0.0-beta.2', '1.0.0'), -1);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.ok(satisfies('1.42.0', '>=1.40.0 <2.0.0'));
  const plat = { 'darwin-arm64': { url: 'https://x', sha256: 'a'.repeat(64), signature: 's' } };
  const feed = { schema: 1, releases: [
    { version: '0.2.0', channel: 'stable', platforms: plat },
    { version: '0.3.0-beta.1', channel: 'beta', platforms: plat },
    { version: '0.4.0', channel: 'stable', min_cli_version: '0.2.0', platforms: plat },
  ] };
  assert.deepEqual(validateFeed(feed), []);
  assert.equal(selectUpdate(feed, { current: '0.1.0', platform: 'darwin-arm64' }).version, '0.2.0');
  assert.equal(selectUpdate(feed, { current: '0.2.0', platform: 'darwin-arm64' }).version, '0.4.0');
  assert.equal(selectUpdate(feed, { current: '0.1.0', channel: 'beta', platform: 'darwin-arm64' }).version, '0.3.0-beta.1');
  assert.equal(selectUpdate(feed, { current: '0.1.0', platform: 'linux-x64' }), undefined);
  assert.ok(validateFeed({ schema: 1, releases: [{ version: '1.0.0', channel: 'stable', platforms: { 'darwin-arm64': { url: 'http://x', sha256: 'z', signature: '' } } }] }).length >= 3);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const home = mkdtempSync(join(tmpdir(), 'fu-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
const { installUpdate, rollback, paths } = await import('../src/update.mjs');
const { generateKeyPair, signMinisign, sha256Hex } = await import('@beercanlabs/factory-release-feed');

// ---- self-update -------------------------------------------------------------------------------------------------
const kp = generateKeyPair();
const pkg = (v) => {
  const d = mkdtempSync(join(tmpdir(), 'pkg-'));
  writeFileSync(join(d, 'VERSION'), v);
  return execFileSync('tar', ['-czf', '-', '-C', d, 'VERSION']);
};
const feedFor = (v, buf, sigKey = kp.secretKey) => ({ schema: 1, releases: [{ version: v, channel: 'stable', config_schema: 1, platforms: { 'linux-x64': { url: `https://dl.test/${v}.tgz`, sha256: sha256Hex(buf), signature: signMinisign(buf, sigKey) } } }] });
const fakeFetch = (files) => async (url) => (files[url] ? { ok: true, status: 200, arrayBuffer: async () => files[url] } : { ok: false, status: 404 });

test('update installs a verified package, switches current atomically, and rolls back', async () => {
  const env = { FACTORY_DATA_HOME: join(home, 'data') };
  const b1 = pkg('0.2.0'), b2 = pkg('0.3.0');
  const r1 = await installUpdate({ current: '0.1.0', env, platform: 'linux-x64', keys: [kp.publicKey], feed: feedFor('0.2.0', b1), fetchImpl: fakeFetch({ 'https://dl.test/0.2.0.tgz': b1 }) });
  assert.equal(r1.version, '0.2.0');
  const p = paths(env);
  assert.equal(readFileSync(join(p.current, 'VERSION'), 'utf8'), '0.2.0');
  await installUpdate({ current: '0.2.0', env, platform: 'linux-x64', keys: [kp.publicKey], feed: feedFor('0.3.0', b2), fetchImpl: fakeFetch({ 'https://dl.test/0.3.0.tgz': b2 }) });
  assert.equal(readFileSync(join(p.current, 'VERSION'), 'utf8'), '0.3.0');
  assert.equal(readFileSync(join(p.previous, 'VERSION'), 'utf8'), '0.2.0');
  rollback(env);
  assert.equal(readFileSync(join(p.current, 'VERSION'), 'utf8'), '0.2.0');
  assert.ok(!existsSync(join(home, 'config', 'backups')), 'same schema: config store untouched');
});

test('update refuses a package with a bad signature or a tampered body, and leaves current alone', async () => {
  const env = { FACTORY_DATA_HOME: join(home, 'data2') };
  const other = generateKeyPair();
  const b = pkg('0.5.0');
  await assert.rejects(installUpdate({ current: '0.1.0', env, platform: 'linux-x64', keys: [kp.publicKey], feed: feedFor('0.5.0', b, other.secretKey), fetchImpl: fakeFetch({ 'https://dl.test/0.5.0.tgz': b }) }), /unknown key/);
  await assert.rejects(installUpdate({ current: '0.1.0', env, platform: 'linux-x64', keys: [kp.publicKey], feed: feedFor('0.5.0', b), fetchImpl: fakeFetch({ 'https://dl.test/0.5.0.tgz': pkg('evil') }) }), /sha256 mismatch/);
  assert.ok(!existsSync(paths(env).current));
});

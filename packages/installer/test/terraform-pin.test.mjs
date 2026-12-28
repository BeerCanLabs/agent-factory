import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const home = mkdtempSync(join(tmpdir(), 'fi-tf-'));
process.env.FACTORY_INSTALLER_HOME = home;
const { ensureTerraform, PINNED_TERRAFORM, TERRAFORM_SHA256 } = await import('../src/terraform.mjs');

const zip = Buffer.from('a terraform zip');
const missing = (calls) => (cmd, args) => {
  calls.push([cmd, ...args]);
  if (/terraform$/.test(cmd)) throw new Error('not installed');
  return { code: 0, out: '' };
};

test('BR4 a downloaded terraform is checked against the installer, not against the site it came from', async () => {
  const asked = [];
  const calls = [];
  const fetchImpl = async (url) => { asked.push(url); return { ok: true, status: 200, arrayBuffer: async () => zip }; };
  await assert.rejects(ensureTerraform({ say() {}, fetchImpl, runImpl: missing(calls), platform: 'linux', arch: 'x64' }), /pinned sha256/);
  assert.deepEqual(asked, [`https://releases.hashicorp.com/terraform/${PINNED_TERRAFORM}/terraform_${PINNED_TERRAFORM}_linux_amd64.zip`]);
  assert.ok(!calls.some(([c]) => c === 'unzip'), 'nothing unverified is unpacked');
});

test('BR4 a matching download is unpacked; a platform with no pin is refused before any download', async () => {
  const calls = [];
  const good = { linux_amd64: createHash('sha256').update(zip).digest('hex') };
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => zip });
  await ensureTerraform({ say() {}, fetchImpl, runImpl: missing(calls), platform: 'linux', arch: 'x64', sha256: good, chmod() {} });
  assert.ok(calls.some(([c]) => c === 'unzip'));
  await assert.rejects(ensureTerraform({ say() {}, fetchImpl: async () => { throw new Error('downloaded'); }, runImpl: missing([]), platform: 'freebsd', arch: 'x64' }), /no pinned terraform/);
});

test('BR4 every platform the CLI ships for has a terraform checksum', () => {
  for (const p of ['darwin_arm64', 'darwin_amd64', 'linux_amd64', 'windows_amd64']) assert.match(TERRAFORM_SHA256[p] ?? '', /^[0-9a-f]{64}$/, p);
});

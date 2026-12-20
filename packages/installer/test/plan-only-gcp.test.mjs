import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const home = mkdtempSync(join(tmpdir(), 'fi-plan-only-gcp-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
const { fetchModule, bundledModuleDir, workDir } = await import('../src/terraform.mjs');
const { run } = await import('../src/index.mjs');
const sink = () => { const s = new PassThrough(); s.text = ''; s.on('data', (d) => (s.text += d)); return s; };

function fakeGcloud({ account = 'dale@example.test', adc = false } = {}) {
  const bin = mkdtempSync(join(tmpdir(), 'fake-gcloud-'));
  const log = join(bin, 'gcloud.log');
  writeFileSync(join(bin, 'gcloud'), `#!/bin/sh
echo "$@" >> "${log}"
case "$*" in
  *"auth list"*) echo ${account ? account : ''}; exit 0;;
  *"application-default print-access-token"*) exit ${adc ? 0 : 1};;
  *"auth login"*|*"application-default login"*) echo LOGIN_LAUNCHED; exit 0;;
esac
exit 0
`);
  chmodSync(join(bin, 'gcloud'), 0o755);
  return { bin, log };
}

const gcpAnswers = (id) => ({
  schema_version: 1,
  deployment_id: id,
  cloud: 'gcp',
  gcp: { project_id: 'acme-factory-01', region: 'us-central1' },
  network: { base_domain: 'acme.test', console_head: 'factory', egress_mode: 'dual_homed', ingress_cidrs: ['173.245.48.0/20'] },
  identity: { admin_emails: ['admin@acme.test'] },
  dns: { provider: 'manual' },
});

test('bundled GCP module is found next to the installer checkout', () => {
  const dir = bundledModuleDir('gcp');
  assert.ok(dir);
  assert.equal(existsSync(join(dir, 'main.tf')), true);
  assert.equal(existsSync(join(bundledModuleDir('aws'), 'main.tf')), true);
});

test('fetchModule uses the bundled landing-zone module when release.module_url is omitted', async () => {
  const rec = { deployment_id: 'bundled-gcp', cloud: 'gcp' };
  const dir = await fetchModule(rec);
  assert.equal(existsSync(join(dir, 'main.tf')), true);
  assert.equal(existsSync(join(dir, 'installer', 'provider.mjs')), true);
});

test('plan-only GCP with no module_url and missing ADC never launches login or reports release.module_url', async () => {
  const { bin, log } = fakeGcloud({ adc: false });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  try {
    const id = 'plan-only-missing-adc';
    const f = join(home, `${id}.json`);
    writeFileSync(f, JSON.stringify(gcpAnswers(id)));
    const out = sink();
    const code = await run(['install', '--answers', f, '--yes', '--plan-only', '--skip-first-admin'], {
      stdout: out,
      stdin: { isTTY: false },
    });
    assert.equal(code, 1);
    const gcloudLog = existsSync(log) ? readFileSync(log, 'utf8') : '';
    assert.doesNotMatch(gcloudLog, /auth login/);
    assert.doesNotMatch(gcloudLog, /application-default login/);
    assert.doesNotMatch(out.text, /release\.module_url is not set/);
    assert.doesNotMatch(out.text, /LOGIN_LAUNCHED/);
    assert.match(out.text, /Google sign-in is missing/);
    assert.match(out.text, /A real install will need/);
    assert.match(out.text, /Nothing was applied/);
    assert.equal(existsSync(join(workDir(id), 'module', 'main.tf')), true);
  } finally {
    process.env.PATH = savedPath;
  }
});

test('interactive plan-only GCP with missing ADC does not open gcloud login', async () => {
  const { bin, log } = fakeGcloud({ adc: false });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  try {
    const stdin = new PassThrough();
    stdin.isTTY = true;
    const answers = [
      'interactive-plan-adc', 'gcp', 'starter', 'no',
      'acme-factory-01',
      'us-central1',
      'example.org',
      'yes',
      'admin@example.org',
      'continue',
    ];
    const out = sink();
    out.on('data', (d) => { if (/: $/.test(String(d)) && answers.length) stdin.write(`${answers.shift()}\n`); });
    const code = await run(['install', '--plan-only', '--skip-first-admin'], {
      stdout: out,
      stdin,
      resolveNs: async () => ['ns1.example.net'],
    });
    assert.equal(code, 1);
    const gcloudLog = existsSync(log) ? readFileSync(log, 'utf8') : '';
    assert.doesNotMatch(gcloudLog, /(?:^|\n)auth login(?:\n|$)/);
    assert.doesNotMatch(gcloudLog, /application-default login/);
    assert.doesNotMatch(out.text, /release\.module_url is not set/);
    assert.match(out.text, /Google sign-in is missing/);
    assert.match(out.text, /Nothing was applied/);
  } finally {
    process.env.PATH = savedPath;
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const home = mkdtempSync(join(tmpdir(), 'fi-plan-only-gcp-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
const { fetchModule, bundledModuleDir, workDir, useLocalBackend } = await import('../src/terraform.mjs');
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

test('local backend override lets terraform plan a module that declares a GCS backend', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tf-local-backend-'));
  writeFileSync(join(dir, 'main.tf'), 'terraform {\n  backend "gcs" {}\n}\n');
  useLocalBackend(dir);
  const { spawnSync } = await import('node:child_process');
  const init = spawnSync('terraform', ['init', '-input=false', '-reconfigure'], { cwd: dir, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr || init.stdout);
  const plan = spawnSync('terraform', ['plan', '-input=false'], { cwd: dir, encoding: 'utf8' });
  assert.equal(plan.status, 0, plan.stderr || plan.stdout);
  assert.doesNotMatch(`${plan.stdout}\n${plan.stderr}`, /Backend initialization required/);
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

function fakePlanTools() {
  const bin = mkdtempSync(join(tmpdir(), 'fake-plan-tools-'));
  const log = join(bin, 'calls.log');
  writeFileSync(join(bin, 'gcloud'), `#!/bin/sh
echo "gcloud $*" >> "${log}"
case "$*" in
  *"auth list"*) echo dale@example.test; exit 0;;
  *"application-default print-access-token"*) echo tok; exit 0;;
  *"config get-value project"*|*"config get project"*) echo bcl-factory-gcp-test-1211; exit 0;;
  *"projects list"*) echo '[{"projectId":"bcl-factory-gcp-test-1211","name":"rehearsal"}]'; exit 0;;
  *"projects describe planonly-gcp"*) exit 1;;
  *"projects describe"*) exit 0;;
  *"storage buckets create"*|*"services enable"*|*"secrets create"*) echo MUTATION "$*" >> "${log}"; exit 0;;
esac
exit 0
`);
  writeFileSync(join(bin, 'terraform'), `#!/bin/sh
echo "terraform $*" >> "${log}"
if [ "$1" = "version" ]; then echo '{"terraform_version":"1.12.2"}'; exit 0; fi
for arg in "$@"; do
  case "$arg" in
    -chdir=*) cd "\${arg#-chdir=}" ;;
  esac
done
case " $* " in
  *" show "*) echo '{"resource_changes":[]}'; exit 0;;
  *" plan "*) echo 'Plan: 1 to add, 0 to change, 0 to destroy.'; echo 'To perform exactly these actions, run the following command to apply:'; echo '    terraform apply "gcp.tfplan"'; exit 0;;
esac
exit 0
`);
  writeFileSync(join(bin, 'crane'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(bin, 'gcloud'), 0o755);
  chmodSync(join(bin, 'terraform'), 0o755);
  chmodSync(join(bin, 'crane'), 0o755);
  return { bin, log };
}

test('plan-only GCP does not create a remote state bucket or enable APIs', async () => {
  const { bin, log } = fakePlanTools();
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  try {
    const id = 'plan-only-local-state';
    const f = join(home, `${id}.json`);
    writeFileSync(f, JSON.stringify(gcpAnswers(id)));
    const out = sink();
    const code = await run(['install', '--answers', f, '--yes', '--plan-only', '--skip-first-admin'], {
      stdout: out,
      stdin: { isTTY: false },
    });
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
    assert.equal(code, 0, out.text + calls);
    assert.doesNotMatch(calls, /storage buckets create/);
    assert.doesNotMatch(calls, /services enable/);
    assert.doesNotMatch(calls, /secrets create/);
    assert.match(calls, /terraform .*init /);
    assert.doesNotMatch(calls, /backend-config=bucket=/);
    assert.equal(existsSync(join(workDir(id), 'module', 'backend_override.tf')), true);
    assert.doesNotMatch(out.text, /terraform apply/);
    assert.doesNotMatch(out.text, /InsecureRequestWarning/);
    assert.match(out.text, /plan only: nothing applied/);
  } finally {
    process.env.PATH = savedPath;
  }
});

test('plan-only skip-project path finishes a local plan without the placeholder project', async () => {
  const { bin, log } = fakePlanTools();
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  try {
    const stdin = new PassThrough();
    stdin.isTTY = true;
    const answers = [
      'plan-skip-project', 'gcp', 'starter',
      '', '',
      '__skip__',
      'us-central1',
      'example.org',
      '',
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
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
    assert.equal(code, 0, out.text + calls);
    assert.doesNotMatch(out.text, /planonly-gcp not found/);
    assert.doesNotMatch(out.text, /Backend initialization required/);
    assert.doesNotMatch(out.text, /terraform .*plan .*failed/);
    assert.match(out.text, /plan only: nothing applied/);
    const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'plan-skip-project.json'), 'utf8'));
    assert.equal(rec.gcp.project_id, 'bcl-factory-gcp-test-1211');
    assert.equal(existsSync(join(workDir('plan-skip-project'), 'module', 'backend_override.tf')), true);
  } finally {
    process.env.PATH = savedPath;
  }
});

test('plan-only real-project path finishes a local plan', async () => {
  const { bin, log } = fakePlanTools();
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  try {
    const id = 'plan-real-project';
    const f = join(home, `${id}.json`);
    writeFileSync(f, JSON.stringify({ ...gcpAnswers(id), gcp: { project_id: 'bcl-factory-gcp-test-1211', region: 'us-central1' } }));
    const out = sink();
    const code = await run(['install', '--answers', f, '--yes', '--plan-only', '--skip-first-admin'], {
      stdout: out,
      stdin: { isTTY: false },
    });
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
    assert.equal(code, 0, out.text + calls);
    assert.doesNotMatch(calls, /backend-config=bucket=/);
    assert.doesNotMatch(calls, /storage buckets create/);
    assert.doesNotMatch(out.text, /Backend initialization required/);
    assert.doesNotMatch(out.text, /terraform apply/);
    assert.match(out.text, /plan only: nothing applied/);
    assert.equal(existsSync(join(workDir(id), 'module', 'backend_override.tf')), true);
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

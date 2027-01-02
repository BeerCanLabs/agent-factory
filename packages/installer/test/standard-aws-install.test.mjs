// A Standard AWS install with the default Cloudflare WAF path must write settings Terraform 1.10.5 accepts,
// keep a new installation's name as the environment, and survive an ACM describe that has no names yet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, chmodSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';

const home = mkdtempSync(join(tmpdir(), 'fi-std-aws-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
const REAL_PATH = process.env.PATH;

const { toTfvars, certificateDnsNames, certificateCoversHost, saveRecord, loadRecord } = await import('../src/config.mjs');
const { awsTierTfvars } = await import('../src/tiers.mjs');
const { run } = await import('../src/index.mjs');
const { PINNED_TERRAFORM } = await import('../src/terraform.mjs');

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const sink = () => { const s = new PassThrough(); s.text = ''; s.on('data', (d) => (s.text += d)); return s; };

const standardCloudflare = (extra = {}) => ({
  schema_version: 1,
  deployment_id: 'rehearsal',
  cloud: 'aws',
  tier: 'standard',
  waf_provider: 'cloudflare',
  cloudflare_free_edge: true,
  environment: extra.environment,
  aws: { account_id: '123456789012', region: 'us-east-1', profile: 'acme' },
  network: {
    base_domain: 'rehearsal.example',
    console_head: 'factory',
    egress_mode: 'dual_homed',
    auth_hostname: 'auth.rehearsal.example',
    api_hostname: 'api.rehearsal.example',
    console_hostname: 'factory.rehearsal.example',
    ingress_sources: { mode: 'cloudflare', cidrs: ['173.245.48.0/20'] },
    ...(extra.network || {}),
  },
  identity: { admin_emails: ['admin@acme.test'], certificate_arn: 'arn:aws:acm:us-east-1:123456789012:certificate/x' },
  dns: { provider: 'manual' },
  secrets: { CLOUDFLARE_TUNNEL_TOKEN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:factory/rehearsal/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf' },
  ...extra,
});

async function pinnedTerraform() {
  const dir = join(home, 'tf-1.10.5');
  const bin = join(dir, 'terraform');
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true });
  const os = process.platform === 'win32' ? 'windows' : process.platform;
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const name = `terraform_${PINNED_TERRAFORM}_${os}_${arch}.zip`;
  const base = `https://releases.hashicorp.com/terraform/${PINNED_TERRAFORM}`;
  const [zip, sums] = await Promise.all([fetch(`${base}/${name}`), fetch(`${base}/terraform_${PINNED_TERRAFORM}_SHA256SUMS`)]);
  if (!zip.ok || !sums.ok) throw new Error('could not download terraform 1.10.5');
  const buf = Buffer.from(await zip.arrayBuffer());
  const want = (await sums.text()).split('\n').find((l) => l.endsWith(`  ${name}`))?.split(' ')[0];
  if (createHash('sha256').update(buf).digest('hex') !== want) throw new Error('terraform 1.10.5 download failed its SHA256SUMS check');
  const z = join(dir, name);
  writeFileSync(z, buf);
  const unzip = spawnSync('unzip', ['-o', '-q', z, 'terraform', '-d', dir], { encoding: 'utf8', env: { ...process.env, PATH: REAL_PATH } });
  if (unzip.status !== 0) throw new Error(`unzip terraform failed: ${unzip.stderr}`);
  chmodSync(bin, 0o755);
  return bin;
}

function terraformPlan(tf, vars) {
  const dir = mkdtempSync(join(tmpdir(), 'fi-aws-mod-'));
  cpSync(join(root, 'landing-zones', 'aws'), dir, {
    recursive: true,
    filter: (p) => !p.includes(`${'/'}.terraform`) && !p.includes(`${'/'}tests`) && !p.endsWith('.tfstate') && !p.endsWith('.tftest.hcl'),
  });
  writeFileSync(join(dir, 'backend_override.tf'), 'terraform {\n  backend "local" {}\n}\n');
  writeFileSync(join(dir, 'deployment.auto.tfvars.json'), JSON.stringify(vars, null, 2));
  const env = {
    ...process.env,
    PATH: REAL_PATH,
    AWS_ACCESS_KEY_ID: 'testing',
    AWS_SECRET_ACCESS_KEY: 'testing',
    AWS_REGION: 'us-east-1',
    AWS_EC2_METADATA_DISABLED: 'true',
  };
  const init = spawnSync(tf, ['init', '-input=false', '-reconfigure'], { cwd: dir, encoding: 'utf8', env });
  if (init.status !== 0) throw new Error(`terraform init failed:\n${init.stdout}\n${init.stderr}`);
  const plan = spawnSync(tf, ['plan', '-input=false', '-refresh=false', '-lock=false', '-no-color'], { cwd: dir, encoding: 'utf8', env });
  rmSync(dir, { recursive: true, force: true });
  return plan;
}

test('an incomplete ACM certificate description does not throw startsWith', () => {
  assert.deepEqual(certificateDnsNames(undefined), []);
  assert.deepEqual(certificateDnsNames({}), []);
  assert.deepEqual(certificateDnsNames({ SubjectAlternativeNames: [null, undefined, ''] }), []);
  assert.equal(certificateCoversHost({}, 'auth.rehearsal.example'), false);
  assert.equal(certificateCoversHost({ DomainName: undefined }, 'auth.rehearsal.example'), false);
  assert.equal(certificateCoversHost({ DomainName: 'auth.rehearsal.example' }, 'auth.rehearsal.example'), true);
  assert.equal(certificateCoversHost({ SubjectAlternativeNames: ['*.rehearsal.example'] }, 'auth.rehearsal.example'), true);
});

test('Standard AWS Cloudflare tfvars keep via-gatekeeper, endpoints off, and a non-empty tunnel host list', () => {
  const rec = standardCloudflare({ environment: 'rehearsal' });
  const v = toTfvars(rec, { planOnly: true });
  assert.equal(v.environment, 'rehearsal');
  assert.equal(v.vpc_endpoints_mode, 'minimal');
  assert.equal(v.control_plane_outbound_via_gatekeeper, true);
  assert.equal(v.control_plane_outbound_https_proxy, undefined);
  assert.ok(v.control_plane_tunnel_hosts.length > 0);
  assert.ok(v.control_plane_tunnel_hosts.every((h) => /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(h)));
  const tier = awsTierTfvars(rec, { planOnly: true });
  assert.deepEqual(tier.control_plane_tunnel_hosts, v.control_plane_tunnel_hosts);
});

test('Terraform 1.10.5 accepts the Standard AWS Cloudflare settings the installer writes', async () => {
  const tf = await pinnedTerraform();
  const version = JSON.parse(spawnSync(tf, ['version', '-json'], { encoding: 'utf8', env: { ...process.env, PATH: REAL_PATH } }).stdout).terraform_version;
  assert.equal(version, '1.10.5');
  const rec = standardCloudflare({ environment: 'rehearsal' });
  const good = toTfvars(rec, { planOnly: true });
  const ok = terraformPlan(tf, good);
  const okText = `${ok.stdout}\n${ok.stderr}`;
  assert.doesNotMatch(okText, /control_plane_outbound_via_gatekeeper needs island placement/);
  assert.doesNotMatch(okText, /Invalid value for variable/);

  const broken = { ...good, control_plane_tunnel_hosts: [] };
  const bad = terraformPlan(tf, broken);
  const badText = `${bad.stdout}\n${bad.stderr}`;
  assert.notEqual(bad.status, 0, 'empty control_plane_tunnel_hosts must fail Terraform 1.10.5 planning');
  assert.match(badText, /control_plane_outbound_via_gatekeeper needs island placement/);
});

test('a new answers install named rehearsal uses environment rehearsal, not prod', async () => {
  const f = join(home, 'rehearsal.json');
  writeFileSync(f, JSON.stringify({
    schema_version: 1,
    deployment_id: 'rehearsal',
    cloud: 'aws',
    tier: 'standard',
    waf_provider: 'cloudflare',
    cloudflare_free_edge: true,
    aws: { account_id: '123456789012', region: 'us-east-1', profile: 'acme' },
    network: { base_domain: 'rehearsal.example', console_head: 'factory', egress_mode: 'dual_homed' },
    identity: { admin_emails: ['admin@acme.test'], certificate_arn: 'arn:aws:acm:us-east-1:123456789012:certificate/x' },
    dns: { provider: 'manual' },
    secrets: { CLOUDFLARE_TUNNEL_TOKEN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:factory/rehearsal/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf' },
  }));
  process.env.PATH = '/nonexistent';
  try {
    await assert.rejects(run(['install', '--answers', f, '--yes', '--skip-first-admin'], { stdout: sink(), stdin: { isTTY: false } }), /aws: not installed|Cloudflare/);
  } finally {
    process.env.PATH = REAL_PATH;
  }
  const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'rehearsal.json'), 'utf8'));
  assert.equal(rec.deployment_id, 'rehearsal');
  assert.equal(rec.environment, 'rehearsal');
});

test('a saved record that already uses environment prod keeps prod on re-install', async () => {
  const rec = standardCloudflare({ environment: 'prod', deployment_id: 'kept-prod' });
  saveRecord(rec);
  const f = join(home, 'kept-prod-answers.json');
  writeFileSync(f, JSON.stringify({ ...loadRecord('kept-prod'), environment: 'prod' }));
  process.env.PATH = '/nonexistent';
  try {
    await assert.rejects(run(['install', '--answers', f, '--yes', '--skip-first-admin', '--deployment', 'kept-prod'], { stdout: sink(), stdin: { isTTY: false } }), /aws: not installed|Cloudflare/);
  } finally {
    process.env.PATH = REAL_PATH;
  }
  assert.equal(loadRecord('kept-prod').environment, 'prod');
});

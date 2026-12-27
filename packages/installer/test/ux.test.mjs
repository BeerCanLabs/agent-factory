import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const home = mkdtempSync(join(tmpdir(), 'fi-ux-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
process.env.PATH = '/nonexistent';
const { overrideChoices, formatCostScreen, tierWho } = await import('../src/tiers.mjs');
const { validate } = await import('../src/config.mjs');
const { run } = await import('../src/index.mjs');
const sink = () => { const s = new PassThrough(); s.text = ''; s.on('data', (d) => (s.text += d)); return s; };

function drive(answers) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const out = sink();
  out.on('data', (d) => { if (/: $/.test(String(d)) && answers.length) stdin.write(`${answers.shift()}\n`); });
  return { stdin, out };
}

const gcpNs = async () => ['ns-cloud-a1.googledomains.com'];

test('GCP customize menu never offers AWS-only knobs', () => {
  const gcp = overrideChoices('gcp').map((o) => o.value);
  assert.equal(gcp.includes('az_count'), false);
  assert.equal(gcp.includes('vpc_endpoints_mode'), false);
  assert.ok(gcp.includes('waf'));
  assert.ok(gcp.includes('egress_mode'));
  const aws = overrideChoices('aws').map((o) => o.value);
  assert.ok(aws.includes('az_count'));
  assert.ok(aws.includes('vpc_endpoints_mode'));
});

test('GCP tier copy never talks about AWS zones', () => {
  assert.doesNotMatch(tierWho('gcp', 'standard'), /AWS/);
  assert.match(tierWho('aws', 'standard'), /Two zones on AWS/);
  assert.match(tierWho('gcp', 'standard'), /Cloud Load Balancing/);
});

test('interactive GCP plan-only with Cloudflare does not require dns.managed_zone', async () => {
  const answers = [
    'gcp-plan', 'gcp', 'starter', 'yes', 'cloudflare',
    'planonly-gcp',
    'us-central1',
    'example.org',
    '',
    'yes',
    'admin@example.org',
    'continue',
  ];
  const { stdin, out } = drive(answers);
  const code = await run(['install', '--plan-only', '--skip-first-admin'], { stdout: out, stdin, resolveNs: gcpNs });
  assert.equal(code, 1);
  assert.doesNotMatch(out.text, /dns\.managed_zone/);
  assert.doesNotMatch(out.text, /release\.module_url is not set/);
  assert.match(out.text, /Google sign-in is missing/);
  assert.match(out.text, /one\.dash\.cloudflare\.com/);
  const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'gcp-plan.json'), 'utf8'));
  assert.equal(rec.cloud, 'gcp');
  assert.equal(rec.waf_provider, 'cloudflare');
  assert.notEqual(rec.dns.provider, 'clouddns');
  assert.deepEqual(validate(rec), []);
});

test('interactive GCP Cloud DNS install collects a managed zone instead of crashing', async () => {
  const answers = [
    'gcp-dns', 'gcp', 'starter', 'no',
    'acme-factory-01',
    'us-central1',
    'example.org',
    'yes',
    'acme-zone',
    'admin@example.org',
    'continue',
  ];
  const { stdin, out } = drive(answers);
  await assert.rejects(
    run(['install', '--skip-first-admin'], { stdout: out, stdin, resolveNs: gcpNs }),
    /gcloud: not installed/,
  );
  assert.doesNotMatch(out.text, /deployment record invalid/);
  const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'gcp-dns.json'), 'utf8'));
  assert.equal(rec.dns.provider, 'clouddns');
  assert.equal(rec.dns.managed_zone, 'acme-zone');
  assert.deepEqual(validate(rec), []);
});

test('non-TTY --answers stays backward compatible when tier is omitted', async () => {
  const f = join(home, 'legacy.json');
  writeFileSync(f, JSON.stringify({
    schema_version: 1, deployment_id: 'legacy-prod', cloud: 'aws',
    aws: { account_id: '123456789012', region: 'us-east-1', profile: 'acme' },
    network: { base_domain: 'acme.test', console_head: 'garrison', egress_mode: 'dual_homed', ingress_cidrs: ['173.245.48.0/20'] },
    identity: { admin_emails: ['admin@acme.test'], certificate_arn: 'arn:aws:acm:us-east-1:123456789012:certificate/x' },
    dns: { provider: 'manual' },
  }));
  const out = sink();
  await assert.rejects(run(['install', '--answers', f, '--yes'], { stdout: out, stdin: { isTTY: false } }), /aws: not installed/);
  const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'legacy-prod.json'), 'utf8'));
  assert.equal(rec.schema_version, 1);
  assert.equal('tier' in rec, false);
  assert.equal(rec.network.console_head, 'garrison');
  assert.equal(rec.network.console_hostname, 'garrison.acme.test');
});

test('cost screen prints the disclaimer once and hides resolved knobs by default', () => {
  const screen = formatCostScreen({ cloud: 'gcp', tier: 'starter', cloudflare_free_edge: true });
  assert.equal(screen.split('low-traffic monthly infrastructure estimates, not quotes').length - 1, 1);
  assert.doesNotMatch(screen, /Resolved knobs:/);
  assert.match(screen, /\$133\.58/);
});

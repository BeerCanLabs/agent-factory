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
  assert.equal(gcp.includes('waf'), false, 'Cloud Armor is always on');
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

test('an interactive Google Cloud install asks for no WAF and no tunnel, and a record that names one is refused before anything runs', async () => {
  const f = join(home, 'gcp-cf.json');
  for (const [extra, why] of [[{ waf_provider: 'cloudflare' }, /no Cloudflare tunnel/], [{ tier: 'starter' }, /no Starter tier/]]) {
    writeFileSync(f, JSON.stringify({ schema_version: 1, deployment_id: 'gcp-cf', cloud: 'gcp', tier: 'standard', ...extra }));
    const { stdin, out } = drive([]);
    await assert.rejects(run(['install', '--answers', f, '--plan-only', '--skip-first-admin'], { stdout: out, stdin, resolveNs: gcpNs }), why);
  }
});

test('interactive GCP Cloud DNS install collects a managed zone instead of crashing', async () => {
  const answers = [
    'gcp-dns', 'gcp', 'standard',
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
  const screen = formatCostScreen({ cloud: 'gcp', tier: 'standard' });
  assert.equal(screen.split('low-traffic monthly infrastructure estimates, not quotes').length - 1, 1);
  assert.doesNotMatch(screen, /Resolved knobs:/);
  assert.match(screen, /\$159\.83/);
});

test('the endpoint choice offers only values the tier settings know, with the current one among them', () => {
  const src = readFileSync(new URL('../src/index.mjs', import.meta.url), 'utf8');
  const menu = src.slice(src.indexOf("prompt.select('Private interface endpoints'")).split('], ')[0];
  assert.deepEqual([...menu.matchAll(/value: '([^']+)'/g)].map((m) => m[1]), ['minimal', 'all']);
});

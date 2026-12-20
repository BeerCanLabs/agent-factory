import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const home = mkdtempSync(join(tmpdir(), 'fi-waf-defaults-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
process.env.PATH = '/nonexistent';
const { run } = await import('../src/index.mjs');
const { defaultWafProvider } = await import('../src/tiers.mjs');
const sink = () => { const s = new PassThrough(); s.text = ''; s.on('data', (d) => (s.text += d)); return s; };

function drive(answers) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const out = sink();
  out.on('data', (d) => { if (/: $/.test(String(d)) && answers.length) stdin.write(`${answers.shift()}\n`); });
  return { stdin, out };
}

const awsAnswers = (extra = {}) => ({
  schema_version: 1,
  cloud: 'aws',
  aws: { account_id: '123456789012', region: 'us-east-1', profile: 'acme' },
  network: { base_domain: 'acme.test', console_head: 'factory', egress_mode: 'dual_homed', ingress_cidrs: ['173.245.48.0/20'] },
  identity: { admin_emails: ['admin@acme.test'], certificate_arn: 'arn:aws:acm:us-east-1:123456789012:certificate/x' },
  dns: { provider: 'manual' },
  ...extra,
});

async function interactivePlan(answers) {
  const { stdin, out } = drive(answers);
  await assert.rejects(
    run(['install', '--plan-only', '--skip-first-admin'], { stdout: out, stdin }),
    /not installed|dns/i,
  );
  return out;
}

function saved(id) {
  return JSON.parse(readFileSync(join(home, 'config', 'deployments', `${id}.json`), 'utf8'));
}

test('interactive Starter defaults Enable WAF to yes and the provider to cloudflare', async () => {
  const out = await interactivePlan([
    'waf-starter-default', 'aws', 'starter',
    '', '',
    '123456789012', 'us-east-1', 'acme',
    'example.org',
    '',
    'yes',
    'admin@example.org',
    '',
    'continue',
  ]);
  assert.match(out.text, /Enable WAF\? \(yes\/no\) \[yes\]/);
  assert.match(out.text, /WAF provider \[cloudflare\]/);
  const rec = saved('waf-starter-default');
  assert.equal(rec.tier, 'starter');
  assert.equal(rec.waf_provider, 'cloudflare');
  assert.equal(rec.cloudflare_free_edge, true);
});

test('interactive Standard and Enterprise default the WAF provider to cloudflare', async () => {
  for (const tier of ['standard', 'enterprise']) {
    const id = `waf-${tier}-default`;
    const answers = [
      id, 'aws', tier,
      '', '',
    ];
    if (tier === 'enterprise') answers.push('');
    answers.push(
      '123456789012', 'us-east-1', 'acme',
      'example.org',
      '',
      'yes',
      'admin@example.org',
      '',
      'continue',
    );
    const out = await interactivePlan(answers);
    assert.match(out.text, /Enable WAF\? \(yes\/no\) \[yes\]/, tier);
    assert.match(out.text, /WAF provider \[cloudflare\]/, tier);
    assert.doesNotMatch(out.text, /WAF provider \[cloud_native\]/, tier);
    const rec = saved(id);
    assert.equal(rec.tier, tier);
    assert.equal(rec.waf_provider, 'cloudflare');
    assert.equal(rec.cloudflare_free_edge, true);
  }
});

test('interactive WAF stays optional: Starter can still choose No or Cloud Native', async () => {
  const off = await interactivePlan([
    'waf-starter-off', 'aws', 'starter',
    'no',
    '123456789012', 'us-east-1', 'acme',
    'example.org',
    'yes',
    'admin@example.org',
    '',
    'continue',
  ]);
  assert.match(off.text, /Enable WAF/);
  const offRec = saved('waf-starter-off');
  assert.equal(offRec.waf_provider, 'none');
  assert.equal(offRec.cloudflare_free_edge, false);

  await interactivePlan([
    'waf-starter-native', 'aws', 'starter',
    'yes', 'cloud_native',
    '123456789012', 'us-east-1', 'acme',
    'example.org',
    'yes',
    'admin@example.org',
    '',
    'continue',
  ]);
  const nativeRec = saved('waf-starter-native');
  assert.equal(nativeRec.waf_provider, 'cloud_native');
  assert.equal(nativeRec.cloudflare_free_edge, false);
});

test('customize Enable WAF keeps the current selection as its default', async () => {
  const out = await interactivePlan([
    'waf-customize-off', 'aws', 'starter',
    'no',
    '123456789012', 'us-east-1', 'acme',
    'example.org',
    'yes',
    'admin@example.org',
    '',
    'customize',
    'waf',
    '',
    'done',
    'continue',
  ]);
  const prompts = [...out.text.matchAll(/Enable WAF\? \(yes\/no\) \[(yes|no)\]/g)].map((m) => m[1]);
  assert.deepEqual(prompts, ['yes', 'no']);
  const rec = saved('waf-customize-off');
  assert.equal(rec.waf_provider, 'none');
  assert.equal(rec.cloudflare_free_edge, false);
});

test('omitted --answers waf_provider and cloudflare_free_edge keep today\'s preset defaults', async () => {
  const expected = {
    starter: 'none',
    standard: 'cloud_native',
    enterprise: 'cloud_native',
  };
  for (const [tier, provider] of Object.entries(expected)) {
    assert.equal(defaultWafProvider('aws', tier), provider);
    const id = `answers-${tier}-preset`;
    const f = join(home, `${id}.json`);
    writeFileSync(f, JSON.stringify(awsAnswers({ deployment_id: id, tier })));
    await assert.rejects(run(['install', '--answers', f, '--yes'], { stdout: sink(), stdin: { isTTY: false } }), /aws: not installed/);
    const rec = saved(id);
    assert.equal(rec.schema_version, 1);
    assert.equal(rec.tier, tier);
    assert.equal(rec.waf_provider, provider);
    assert.equal(rec.cloudflare_free_edge, false);
  }
});

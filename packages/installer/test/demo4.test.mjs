import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const home = mkdtempSync(join(tmpdir(), 'fi-demo4-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
process.env.PATH = '/nonexistent';
const { run } = await import('../src/index.mjs');
const sink = () => { const s = new PassThrough(); s.text = ''; s.on('data', (d) => (s.text += d)); return s; };

function drive(answers) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const out = sink();
  out.on('data', (d) => { if (/: $/.test(String(d)) && answers.length) stdin.write(`${answers.shift()}\n`); });
  return { stdin, out };
}

test('Demo 4: interactive install asks tier and Cloudflare edge, takes the tunnel token, shows cost, override, confirm', async () => {
  const answers = [
    'demo4-prod', 'aws',
    'starter',
    'yes',
    'cloudflare',
    '123456789012', 'us-east-1', 'acme',
    'example.org',
    'demo-tunnel-token-not-real',
    'yes',
    'admin@example.org',
    'arn:aws:acm:us-east-1:123456789012:certificate/y',
    'customize',
    'az_count', '2',
    'done',
    'continue',
  ];
  const { stdin, out } = drive(answers);
  await assert.rejects(run(['install', '--skip-first-admin'], { stdout: out, stdin }), /not installed|dns/i);
  assert.match(out.text, /Name for this installation/);
  assert.match(out.text, /Install tier/);
  assert.match(out.text, /Starter — ~/);
  assert.doesNotMatch(out.text, /keep today's landing-zone defaults/);
  assert.match(out.text, /Enable WAF/);
  assert.match(out.text, /WAF provider/);
  assert.match(out.text, /Cloudflare Free Edge \(Tunnel \+ basic WAF · \$0\/mo\)/);
  assert.match(out.text, /https:\/\/one\.dash\.cloudflare\.com\//);
  assert.match(out.text, /Cloudflare Tunnel token/);
  assert.match(out.text, /Use these default addresses/);
  assert.doesNotMatch(out.text, /Console head:/);
  assert.doesNotMatch(out.text, /Ingress mode:/);
  assert.match(out.text, /low-traffic monthly infrastructure estimates, not quotes/);
  assert.match(out.text, /\$115\.49/);
  assert.doesNotMatch(out.text, /Resolved knobs:/);
  assert.match(out.text, /Continue/);
  const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'demo4-prod.json'), 'utf8'));
  assert.equal(rec.tier, 'starter');
  assert.equal(rec.waf_provider, 'cloudflare');
  assert.equal(rec.cloudflare_free_edge, true);
  assert.equal(rec.tier_overrides.az_count, 2);
  assert.equal(rec.network.console_head, 'factory');
  assert.equal(rec.network.ingress_sources.mode, 'cloudflare');
  assert.equal(JSON.stringify(rec).includes('demo-tunnel-token-not-real'), false);
});

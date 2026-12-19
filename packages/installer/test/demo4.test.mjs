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

test('Demo 4: interactive install asks tier and Cloudflare edge, takes the tunnel token, shows cost, override, confirm', async () => {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const answers = [
    'demo4-prod', 'aws',
    'starter',
    'yes',
    'cloudflare',
    '123456789012', 'us-east-1', 'acme',
    'example.org',
    'demo-tunnel-token-not-real',
    'factory',
    '', '', '', 'yes',
    'cidrs', '173.245.48.0/20',
    'admin@example.org',
    'arn:aws:acm:us-east-1:123456789012:certificate/y',
    'az_count', '2',
    '',
    'yes',
  ];
  const out = sink();
  out.on('data', (d) => { if (/: $/.test(String(d)) && answers.length) stdin.write(`${answers.shift()}\n`); });
  await assert.rejects(run(['install', '--skip-first-admin'], { stdout: out, stdin }), /not installed|dns/i);
  assert.match(out.text, /Install tier/);
  assert.match(out.text, /t-shirt-size preset/);
  assert.match(out.text, /Enable WAF/);
  assert.match(out.text, /WAF provider/);
  assert.match(out.text, /Cloudflare Free Edge \(Tunnel \+ basic WAF · \$0\/mo\)/);
  assert.match(out.text, /Cloudflare Tunnel token/);
  assert.match(out.text, /low-traffic monthly infrastructure estimates, not quotes/);
  assert.match(out.text, /\$77\.28/);
  assert.match(out.text, /az_count = 2/);
  const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'demo4-prod.json'), 'utf8'));
  assert.equal(rec.tier, 'starter');
  assert.equal(rec.waf_provider, 'cloudflare');
  assert.equal(rec.cloudflare_free_edge, true);
  assert.equal(rec.tier_overrides.az_count, 2);
  assert.equal(JSON.stringify(rec).includes('demo-tunnel-token-not-real'), false);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const home = mkdtempSync(join(tmpdir(), 'fi-flow-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
process.env.PATH = '/nonexistent'; // no aws/terraform: the flow must save the record, then stop at "connect"
const { run } = await import('../src/index.mjs');
const sink = () => { const s = new PassThrough(); s.text = ''; s.on('data', (d) => (s.text += d)); return s; };
const base = {
  schema_version: 1, deployment_id: 'acme-prod', cloud: 'aws',
  aws: { account_id: '123456789012', region: 'us-east-1', profile: 'acme' },
  network: { base_domain: 'acme.test', console_head: 'factory', egress_mode: 'dual_homed', ingress_cidrs: ['173.245.48.0/20'] },
  identity: { admin_emails: ['admin@acme.test'], certificate_arn: 'arn:aws:acm:us-east-1:123456789012:certificate/x', idps: [{ id: 'google', clientId: 'c.apps.googleusercontent.com', clientSecretRef: 'GOOGLE_LOGIN_CLIENT_SECRET' }] },
  dns: { provider: 'manual' },
};

test('answers-file mode: proposed endpoints, renames honored, record saved 0600 before touching the cloud', async () => {
  const f = join(home, 'a.json');
  writeFileSync(f, JSON.stringify({ ...base, network: { ...base.network, api_hostname: 'factoryapi.acme.test' } }));
  const out = sink();
  await assert.rejects(run(['install', '--answers', f, '--yes'], { stdout: out, stdin: { isTTY: false } }), /aws: not installed/);
  const p = join(home, 'config', 'deployments', 'acme-prod.json');
  const rec = JSON.parse(readFileSync(p, 'utf8'));
  assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.deepEqual([rec.network.auth_hostname, rec.network.api_hostname, rec.network.console_hostname], ['auth.acme.test', 'factoryapi.acme.test', 'factory.acme.test']);
  assert.match(out.text, /sign-in\s+auth\.acme\.test/);
});

test('answers-file mode refuses an endpoint outside any controlled zone', async () => {
  const f = join(home, 'b.json');
  writeFileSync(f, JSON.stringify({ ...base, deployment_id: 'bad-prod', network: { ...base.network, api_hostname: 'api.elsewhere.net' } }));
  await assert.rejects(run(['install', '--answers', f, '--yes'], { stdout: sink(), stdin: { isTTY: false } }), /outside acme\.test/);
});

test('interactive prompts: base domain -> proposals -> rename -> confirm', async () => {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const answers = ['tty-prod', 'aws', 'starter', 'no', '123456789012', 'us-east-1', 'acme', 'example.org', 'customize', 'auth.example.org', 'factoryapi.example.org', 'factory.example.org', 'admin@example.org', 'arn:aws:acm:us-east-1:123456789012:certificate/y', 'continue'];
  const out = sink();
  // Answer each prompt when it is printed (a timer raced the prompts on a slow runner and dropped a line).
  out.on('data', (d) => { if (/: $/.test(String(d)) && answers.length) stdin.write(`${answers.shift()}\n`); });
  await assert.rejects(run(['install', '--skip-first-admin'], { stdout: out, stdin }), /not installed|dns/i);
  const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'tty-prod.json'), 'utf8'));
  assert.deepEqual([rec.network.auth_hostname, rec.network.api_hostname, rec.network.console_hostname], ['auth.example.org', 'factoryapi.example.org', 'factory.example.org']);
  assert.equal(rec.network.console_head, 'factory');
  assert.doesNotMatch(out.text, /Console head:/);
});

test('gap 1: a non-interactive plan-only run with no certificate ARN goes on (the request-cert path) instead of stopping', async () => {
  const f = join(home, 'nocert.json');
  writeFileSync(f, JSON.stringify({ ...base, deployment_id: 'nocert-prod', identity: { admin_emails: ['admin@acme.test'], idps: [{ id: 'google', clientId: 'c' }] } }));
  // No aws on PATH: getting as far as "connect" proves collect() no longer demands the ARN.
  await assert.rejects(run(['install', '--answers', f, '--yes', '--plan-only'], { stdout: sink(), stdin: { isTTY: false } }), /aws: not installed/);
  const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'nocert-prod.json'), 'utf8'));
  assert.equal(rec.identity.certificate_arn, undefined);
});

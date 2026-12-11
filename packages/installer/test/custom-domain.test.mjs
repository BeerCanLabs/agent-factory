// An adopter on its own domain (agents.int.example.org) with every hostname renamed: the installer plans with those
// names and nothing from any other deployment shows up. Example domains only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const home = mkdtempSync(join(tmpdir(), 'fi-custom-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
process.env.PATH = '/nonexistent'; // no aws/terraform: the flow saves the record, then stops at "connect"
const { run } = await import('../src/index.mjs');
const { validate, toTfvars, certificateNames } = await import('../src/config.mjs');
const { proposeEndpoints, renameEndpoints, validateEndpoints } = await import('../src/endpoints.mjs');
const sink = () => { const s = new PassThrough(); s.text = ''; s.on('data', (d) => (s.text += d)); return s; };

const BASE = 'agents.int.example.org';
const RENAMED = { api: `mcp.${BASE}`, auth: `login.${BASE}`, console: `studio.${BASE}` };
const answers = (extra = {}) => ({
  schema_version: 1, deployment_id: 'corp-int', cloud: 'aws',
  aws: { account_id: '123456789012', region: 'us-east-1', profile: 'corp' },
  network: { base_domain: BASE, console_head: 'factory', egress_mode: 'dual_homed', ingress_cidrs: ['173.245.48.0/20'], api_hostname: RENAMED.api, auth_hostname: RENAMED.auth, console_hostname: RENAMED.console, ...extra },
  identity: { admin_emails: ['admin@example.org'], certificate_arn: 'arn:aws:acm:us-east-1:123456789012:certificate/x', idps: [{ id: 'entra', clientId: 'c', clientSecretRef: 'ENTRA_LOGIN_CLIENT_SECRET' }] },
  dns: { provider: 'manual' },
});

test('proposals and renames for a nested domain validate, with no hostname outside the base', () => {
  const proposed = proposeEndpoints(BASE);
  assert.deepEqual(proposed, { api: `api.${BASE}`, auth: `auth.${BASE}`, console: `factory.${BASE}` });
  const renamed = renameEndpoints(proposed, RENAMED);
  assert.deepEqual(renamed, RENAMED);
  assert.deepEqual(validateEndpoints(renamed, { base: BASE }), []);
});

test('answers-file plan with renamed hostnames: the record keeps them and the Terraform variables use them', async () => {
  const f = join(home, 'a.json');
  writeFileSync(f, JSON.stringify(answers()));
  const out = sink();
  await assert.rejects(run(['install', '--answers', f, '--yes', '--plan-only'], { stdout: out, stdin: { isTTY: false } }), /aws: not installed/);
  const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'corp-int.json'), 'utf8'));
  assert.deepEqual([rec.network.auth_hostname, rec.network.api_hostname, rec.network.console_hostname], [RENAMED.auth, RENAMED.api, RENAMED.console]);
  assert.deepEqual(validate(rec), []);
  const v = toTfvars(rec, { planOnly: true });
  assert.equal(v.auth_hostname, RENAMED.auth);
  assert.equal(v.api_hostname, RENAMED.api);
  assert.deepEqual(v.extra_public_hostnames, [RENAMED.console], 'the console host joins the front door');
  assert.equal(v.factory_public_base_url, `https://${RENAMED.api}`);
  assert.equal(v.factory_login_base_url, `https://${RENAMED.auth}`);
  assert.deepEqual(v.factory_login_allowed_origins, [`https://${RENAMED.auth}`, `https://${RENAMED.console}`]);
  assert.deepEqual(certificateNames(rec), [RENAMED.auth, RENAMED.api, RENAMED.console]);
  assert.match(out.text, new RegExp(`sign-in\\s+${RENAMED.auth.replace(/\./g, '\\.')}`));
  // Nothing from any other deployment: the whole plan input and screen are this adopter's names.
  const everything = JSON.stringify({ rec, v }) + out.text;
  assert.doesNotMatch(everything, /dalesackrider|beercanlabs\.(com|ai)/i);
  for (const host of everything.match(/[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|org|net|ai|io|dev)\b/gi) || []) {
    assert.match(host, /(^|\.)(example\.org|googleusercontent\.com|amazonaws\.com)$/, `unexpected host ${host}`);
  }
});

test('a hostname in another zone the DNS provider controls is accepted; one in no zone is refused', async () => {
  const ok = join(home, 'ok.json');
  writeFileSync(ok, JSON.stringify({ ...answers(), deployment_id: 'corp-zone', dns: { provider: 'manual', zones: ['int.example.net'] }, network: { ...answers().network, api_hostname: 'mcp.int.example.net' } }));
  await assert.rejects(run(['install', '--answers', ok, '--yes', '--plan-only'], { stdout: sink(), stdin: { isTTY: false } }), /aws: not installed/);
  const bad = join(home, 'bad.json');
  writeFileSync(bad, JSON.stringify({ ...answers(), deployment_id: 'corp-bad', network: { ...answers().network, api_hostname: 'mcp.elsewhere.test' } }));
  await assert.rejects(run(['install', '--answers', bad, '--yes', '--plan-only'], { stdout: sink(), stdin: { isTTY: false } }), new RegExp(`outside ${BASE.replace(/\./g, '\\.')}`));
});

test('per-deployment settings (CORS denials, GCP billing project) ride in the record as tfvars, with nothing built in', () => {
  const none = toTfvars({ ...answers(), network: answers().network }, { planOnly: true });
  assert.equal('cors_denied_origins' in none || 'gcp_billing_project' in none, false);
  const r = { ...answers(), tfvars: { cors_denied_origins: ['https://old.example.org'], gcp_billing_project: 'acme-billing-1' } };
  assert.deepEqual(validate(r), []);
  const v = toTfvars(r, { planOnly: true });
  assert.deepEqual(v.cors_denied_origins, ['https://old.example.org']);
  assert.equal(v.gcp_billing_project, 'acme-billing-1');
});

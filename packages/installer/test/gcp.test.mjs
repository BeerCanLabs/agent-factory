import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';

const home = mkdtempSync(join(tmpdir(), 'fi-gcp-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
const savedPath = process.env.PATH;
const { toProviderConfig, desiredFromOutput, verifyGcp, loadProvider, gcpTerraform, GCP_MODULE_PATH } = await import('../src/gcp.mjs');
const { validate } = await import('../src/config.mjs');
const moduleDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', GCP_MODULE_PATH);
const sink = () => { const s = new PassThrough(); s.text = ''; s.on('data', (d) => (s.text += d)); return s; };
const digest = (n) => `ghcr.io/beercanlabs/${n}@sha256:${'a'.repeat(64)}`;

const rec = () => ({
  schema_version: 1, deployment_id: 'acme-gcp', cloud: 'gcp', environment: 'prod',
  gcp: { project_id: 'acme-factory-01', region: 'us-east1' },
  network: { base_domain: 'acme.test', console_head: 'garrison', egress_mode: 'dual_homed', ingress_cidrs: ['173.245.48.0/20'],
    auth_hostname: 'login.acme.test', api_hostname: 'factoryapi.acme.test', console_hostname: 'garrison.acme.test' },
  identity: { admin_emails: ['admin@acme.test'] },
  dns: { provider: 'cloudflare' },
  images: { control_plane_image: digest('cp'), gatekeeper_ingress_image: digest('gi'), gatekeeper_egress_image: digest('ge') },
  secrets: { discord_bot_token: 'sm://factory-prod-DISCORD_BOT_TOKEN' },
});

test('GCP record validates with the same rules as AWS, minus the ACM certificate, and refuses secret values', () => {
  assert.deepEqual(validate(rec()), []);
  assert.ok(validate({ ...rec(), secrets: { discord_bot_token: 'abc123' } }).some((e) => /Secret Manager reference/.test(e)));
  assert.ok(validate({ ...rec(), gcp: { project_id: 'X' } }).some((e) => /gcp\.project_id/.test(e)));
  assert.ok(validate({ ...rec(), dns: { provider: 'clouddns' } }).some((e) => /managed_zone/.test(e)));
  assert.ok(validate({ ...rec(), network: { ...rec().network, egress_mode: 'none' } }).some((e) => /acknowledge_no_egress/.test(e)));
});

const RUNTIME = { shared_runtime_image: 'ghcr.io/beercanlabs/factory-agent-runtime:abc1234', shared_runtime_digest: `sha256:${'b'.repeat(64)}`, shared_runtime_commit: 'c'.repeat(40), shared_runtime_repo: 'https://github.com/example/factory' };

test('RT1: the shared runtime the release names is deployed from the factory\'s own registry, by its signed digest', async () => {
  const p = await loadProvider(moduleDir);
  const cfg = toProviderConfig({ ...rec(), images: { ...rec().images, ...RUNTIME } });
  assert.deepEqual(p.validate(cfg), []);
  const vars = p.toTfvars(cfg);
  assert.equal(vars.shared_runtime_image, `us-east1-docker.pkg.dev/acme-factory-01/factory-prod-platform/factory-agent-runtime@${RUNTIME.shared_runtime_digest}`);
  assert.deepEqual([vars.shared_runtime_commit, vars.shared_runtime_repo], [RUNTIME.shared_runtime_commit, RUNTIME.shared_runtime_repo]);
  assert.deepEqual(p.mirrorPlan(cfg).at(-1), { name: 'factory-agent-runtime', source: `ghcr.io/beercanlabs/factory-agent-runtime@${RUNTIME.shared_runtime_digest}`, digest: RUNTIME.shared_runtime_digest });
  // A release that does not say which runtime it was signed with, or built from, is refused.
  for (const key of ['shared_runtime_digest', 'shared_runtime_commit']) {
    const images = { ...rec().images, ...RUNTIME };
    delete images[key];
    assert.ok(p.validate(toProviderConfig({ ...rec(), images })).some((e) => e.includes(key)), key);
  }
  assert.equal(p.toTfvars(toProviderConfig(rec())).shared_runtime_image, '', 'a record without one still installs');
});

test('the shared record maps onto the GCP provider with renamed endpoints intact, and the shipped provider accepts it', async () => {
  const cfg = toProviderConfig(rec());
  assert.deepEqual(cfg.hostnames, { auth: 'login.acme.test', api: 'factoryapi.acme.test', console: 'garrison.acme.test', extra: [] });
  assert.equal(cfg.dns.provider, 'external');
  // No external IdP in the record: neither OIDC value is set (one without the other stops the control plane).
  assert.deepEqual(cfg.oidc, { issuer: '', audience: '' });
  assert.equal(cfg.release.images.control_plane, digest('cp'));
  const p = await loadProvider(moduleDir);
  assert.deepEqual(p.validate(cfg), []);
  const v = p.toTfvars(cfg);
  assert.equal(v.api_hostname, 'factoryapi.acme.test');
  assert.equal(v.enable_console, true);
  assert.equal(v.egress_mode, 'dual_homed');
  assert.equal(toProviderConfig({ ...rec(), dns: { provider: 'clouddns', managed_zone: 'acme' } }).dns.provider, 'cloud_dns');
});

test('plan guard: the provider refuses a plan that deletes or replaces a stateful resource', async () => {
  const p = await loadProvider(moduleDir);
  const plan = { resource_changes: [
    { address: 'google_storage_bucket.state', type: 'google_storage_bucket', change: { actions: ['delete', 'create'] } },
    { address: 'google_compute_instance.gatekeeper_egress', type: 'google_compute_instance', change: { actions: ['delete', 'create'] } },
  ] };
  assert.deepEqual(p.statefulDestroys(plan), ['google_storage_bucket.state (delete+create)']);
});

test('DNS records from the module: Cloudflare proxies the A records, never the certificate CNAMEs', () => {
  const d = desiredFromOutput([
    { name: 'login.acme.test', type: 'A', value: '34.1.2.3' },
    { name: '_acme-challenge.login.acme.test.', type: 'CNAME', value: 'abc.authorize.certificatemanager.goog.' },
  ], 'cloudflare');
  assert.deepEqual(d, [
    { name: 'login.acme.test', type: 'A', content: '34.1.2.3', proxied: true },
    { name: '_acme-challenge.login.acme.test', type: 'CNAME', content: 'abc.authorize.certificatemanager.goog', proxied: false },
  ]);
  assert.equal(desiredFromOutput([{ name: 'a.acme.test', type: 'A', value: '1.1.1.1' }], 'route53')[0].proxied, undefined);
});

test('status checks flag an external IP off the edge NIC, a public Cloud Run service, and a non-404 default', () => {
  const ok = { 'compute instances list': [{ name: 'factory-prod-gw', networkInterfaces: [{ name: 'nic0', network: 'x/factory-prod-edge', accessConfigs: [{}] }, { name: 'nic1', network: 'x/factory-prod-vpc' }] }],
    'run services list': [{ metadata: { name: 'cp', annotations: { 'run.googleapis.com/ingress': 'internal-and-cloud-load-balancing' } } }],
    'compute url-maps list': [{ name: 'factory-prod-front-door-urlmap', defaultRouteAction: { faultInjectionPolicy: { abort: { httpStatus: 404 } } } }] };
  assert.ok(verifyGcp(rec(), { gcloud: (a) => ok[a.slice(0, 3).join(' ')] }).every((r) => r.ok));
  const bad = { ...ok, 'compute instances list': [{ name: 'debug', networkInterfaces: [{ name: 'nic0', network: 'x/vpc', accessConfigs: [{}] }] }],
    'run services list': [{ metadata: { name: 'cp', annotations: { 'run.googleapis.com/ingress': 'all' } } }],
    'compute url-maps list': [{ name: 'factory-prod-front-door-urlmap', defaultService: 'x' }] };
  assert.deepEqual(verifyGcp(rec(), { gcloud: (a) => bad[a.slice(0, 3).join(' ')] }).map((r) => r.ok), [false, false, false]);
});

test('install --answers for GCP saves the record 0600 with renamed endpoints before touching the cloud, and asks for no ACM ARN', async () => {
  process.env.PATH = '/nonexistent';
  try {
    const { run } = await import('../src/index.mjs');
    const f = join(home, 'g.json');
    const r = rec();
    delete r.network.auth_hostname; delete r.network.console_hostname;
    writeFileSync(f, JSON.stringify(r));
    const out = sink();
    await assert.rejects(run(['install', '--answers', f, '--yes'], { stdout: out, stdin: { isTTY: false } }), /gcloud: not installed/);
    const p = join(home, 'config', 'deployments', 'acme-gcp.json');
    const saved = JSON.parse(readFileSync(p, 'utf8'));
    assert.equal(statSync(p).mode & 0o777, 0o600);
    assert.deepEqual([saved.network.auth_hostname, saved.network.api_hostname, saved.network.console_hostname], ['auth.acme.test', 'factoryapi.acme.test', 'garrison.acme.test']);
    assert.equal(saved.release.module_path, 'landing-zones/gcp');
    assert.equal(saved.identity.certificate_arn, undefined);
  } finally { process.env.PATH = savedPath; }
});

test('a fresh GCP plan-only record with no release images gets past provider validation', async () => {
  const fresh = rec();
  delete fresh.images;
  const p = await loadProvider(moduleDir);
  assert.ok(p.validate(toProviderConfig(fresh)).some((e) => /release\.images\.control_plane must be pinned by digest/.test(e)));
  const cfg = toProviderConfig(fresh, { planOnly: true });
  assert.deepEqual(p.validate(cfg), []);
  assert.match(cfg.release.images.control_plane, /@sha256:[0-9a-f]{64}$/);
  assert.match(cfg.release.images.gatekeeper_ingress, /@sha256:[0-9a-f]{64}$/);
  assert.match(cfg.release.images.gatekeeper_egress, /@sha256:[0-9a-f]{64}$/);
  assert.equal(fresh.images, undefined);
});

test('toProviderConfig reads only the current image keys (control_plane_image, …)', () => {
  const cfg = toProviderConfig(rec());
  assert.equal(cfg.release.images.control_plane, digest('cp'));
  const leftover = toProviderConfig({ ...rec(), images: { control_plane: digest('old-key'), control_plane_image: digest('cp') } });
  assert.equal(leftover.release.images.control_plane, digest('cp'));
  const missing = toProviderConfig({ ...rec(), images: { control_plane: digest('old-key') } });
  assert.equal(missing.release.images.control_plane, undefined);
});

function stubProvider(body) {
  const dir = mkdtempSync(join(tmpdir(), 'prov-'));
  mkdirSync(join(dir, 'installer'));
  writeFileSync(join(dir, 'installer', 'provider.mjs'), body);
  return dir;
}

test('gcpTerraform refuses a non-array apply result rather than treating it as no records', async () => {
  const r = rec();
  const planDir = stubProvider(`export function validate() { return []; } export function preflight() {} export function terraform() { return undefined; }`);
  assert.deepEqual(await gcpTerraform(r, planDir, { action: 'plan' }), []);
  const badDir = stubProvider(`export function validate() { return []; } export function preflight() {} export function terraform() { return 'not-an-array'; }`);
  await assert.rejects(gcpTerraform(r, badDir, { action: 'apply', yes: true }), /did not return the dns_records list/);
  const okDir = stubProvider(`export function validate() { return []; } export function preflight() {} export function terraform() { return [{ name: 'a.example.com', type: 'A', value: '1.1.1.1' }]; }`);
  assert.equal((await gcpTerraform(r, okDir, { action: 'apply', yes: true })).length, 1);
});

test('factory plan on a GCP record does not leave plan-only set for a later command in the same process', async () => {
  process.env.PATH = '/nonexistent';
  try {
    const { run } = await import('../src/index.mjs');
    mkdirSync(join(home, 'config', 'deployments'), { recursive: true });
    writeFileSync(join(home, 'config', 'deployments', 'acme-gcp.json'), JSON.stringify(rec()));
    const planOut = sink();
    assert.equal(await run(['plan', '--deployment', 'acme-gcp', '--yes'], { stdout: planOut, stdin: { isTTY: false } }), 1);
    assert.match(planOut.text, /Google sign-in is missing/);
    assert.doesNotMatch(planOut.text, /release\.module_url is not set/);
    // A subsequent install in this process must still be willing to apply (it will fail at gcloud, not "plan only").
    const out = sink();
    await assert.rejects(run(['install', '--deployment', 'acme-gcp', '--yes'], { stdout: out, stdin: { isTTY: false } }), /gcloud: not installed/);
    assert.doesNotMatch(out.text, /plan only: nothing applied/);
  } finally { process.env.PATH = savedPath; }
});

test('a headless host can stand in GOOGLE_OAUTH_ACCESS_TOKEN for ADC (no ADC needed)', async () => {
  const { mkdtempSync: mk, writeFileSync: wf, chmodSync: ch } = await import('node:fs');
  const bin = mk(join(tmpdir(), 'fake-gcloud-'));
  // fake gcloud: an active account, and no application-default credentials
  wf(join(bin, 'gcloud'), '#!/bin/sh\ncase "$*" in *"auth list"*) echo op@example.test;; *application-default*) exit 1;; esac\n');
  ch(join(bin, 'gcloud'), 0o755);
  const { gcloudConnected } = await import('../src/gcp.mjs');
  const saved = { path: process.env.PATH, tok: process.env.GOOGLE_OAUTH_ACCESS_TOKEN };
  process.env.PATH = `${bin}:${saved.path}`;
  try {
    delete process.env.GOOGLE_OAUTH_ACCESS_TOKEN;
    assert.deepEqual(gcloudConnected(), { account: 'op@example.test', adc: false, via: 'adc' });
    process.env.GOOGLE_OAUTH_ACCESS_TOKEN = 'not-a-real-token';
    assert.deepEqual(gcloudConnected(), { account: 'op@example.test', adc: true, via: 'access-token' });
  } finally {
    process.env.PATH = saved.path;
    if (saved.tok === undefined) delete process.env.GOOGLE_OAUTH_ACCESS_TOKEN; else process.env.GOOGLE_OAUTH_ACCESS_TOKEN = saved.tok;
  }
});

test('external OIDC needs both issuer and audience; one alone is refused before anything is applied', async () => {
  const p = await loadProvider(moduleDir);
  const withIdp = (identity) => toProviderConfig({ ...rec(), identity: { ...rec().identity, ...identity } });
  assert.deepEqual(p.validate(withIdp({ oidc_issuer: 'https://idp.acme.test', oidc_audience: 'factory' })), []);
  assert.ok(p.validate(withIdp({ oidc_issuer: 'https://idp.acme.test' })).some((e) => /go together/.test(e)));
  const v = p.toTfvars(toProviderConfig(rec()));
  assert.equal(v.oidc_issuer, '');
  assert.equal(v.oidc_audience, '');
});

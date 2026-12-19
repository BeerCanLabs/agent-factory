import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const home = mkdtempSync(join(tmpdir(), 'fi-ing-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
process.env.PATH = '/nonexistent'; // stop at "connect" after the record is saved
const { run } = await import('../src/index.mjs');
const { validate, toTfvars } = await import('../src/config.mjs');
const { CLOUDFLARE_V4_PINNED, cloudflareRanges, defaultIngressMode, normalizeIngress, validateIngress } = await import('../src/ingress.mjs');
const { toProviderConfig } = await import('../src/gcp.mjs');

const sink = () => { const s = new PassThrough(); s.text = ''; s.on('data', (d) => (s.text += d)); return s; };
const cfNs = async () => ['ada.ns.cloudflare.com'];
const otherNs = async () => ['ns-1.awsdns-01.org'];
const okFetch = (body) => async () => ({ ok: true, status: 200, text: async () => body });
const record = (id, network, dns) => ({
  schema_version: 1, deployment_id: id, cloud: 'aws',
  aws: { account_id: '123456789012', region: 'us-east-1', profile: 'acme' },
  network: { base_domain: 'acme.test', console_head: 'factory', egress_mode: 'dual_homed', ...network },
  identity: { admin_emails: ['admin@acme.test'], certificate_arn: 'arn:aws:acm:us-east-1:123456789012:certificate/x', idps: [{ id: 'google', clientId: 'c.apps.googleusercontent.com', clientSecretRef: 'GOOGLE_LOGIN_CLIENT_SECRET' }] },
  ...(dns ? { dns } : {}),
});
async function install(rec, opts = {}, args = ['--yes']) {
  const f = join(home, `${rec.deployment_id}.answers.json`);
  writeFileSync(f, JSON.stringify(rec));
  const out = sink();
  await assert.rejects(run(['install', '--answers', f, ...args], { stdout: out, stdin: { isTTY: false }, ...opts }), /aws: not installed/);
  return { out: out.text, saved: JSON.parse(readFileSync(join(home, 'config', 'deployments', `${rec.deployment_id}.json`), 'utf8')) };
}

test('defaults: cloudflare when DNS is Cloudflare, open otherwise', () => {
  assert.equal(defaultIngressMode('cloudflare'), 'cloudflare');
  for (const p of ['route53', 'clouddns', 'manual', 'unknown', undefined]) assert.equal(defaultIngressMode(p), 'open');
});

test('validation: each mode, /0 refused outside open, open takes no list', () => {
  assert.deepEqual(validateIngress({ mode: 'cloudflare', cidrs: CLOUDFLARE_V4_PINNED }), []);
  assert.deepEqual(validateIngress({ mode: 'cidrs', cidrs: ['10.0.0.0/8'] }), []);
  assert.deepEqual(validateIngress({ mode: 'open', cidrs: [] }), []);
  assert.match(validateIngress({ mode: 'open', cidrs: ['10.0.0.0/8'] }).join(), /empty when mode is open/);
  assert.match(validateIngress({ mode: 'cidrs', cidrs: ['0.0.0.0/0'] }).join(), /never \/0/);
  assert.match(validateIngress({ mode: 'cloudflare', cidrs: [] }).join(), /at least one/);
  assert.match(validateIngress({ mode: 'cidrs', cidrs: ['999.1.1.1/8'] }).join(), /IPv4 CIDRs/);
  assert.match(validateIngress({ mode: 'anywhere', cidrs: [] }).join(), /must be one of/);
  assert.match(validateIngress(undefined).join(), /required/);
});

test('a record that predates ingress_sources keeps its list as mode cidrs', () => {
  assert.deepEqual(normalizeIngress({ ingress_cidrs: ['10.0.0.0/8'] }), { mode: 'cidrs', cidrs: ['10.0.0.0/8'] });
  const tf = toTfvars(record('legacy', { auth_hostname: 'auth.acme.test', api_hostname: 'api.acme.test', ingress_cidrs: ['10.0.0.0/8'] }));
  assert.equal(tf.ingress_mode, 'cidrs');
  assert.deepEqual(tf.ingress_cidrs, ['10.0.0.0/8']);
});

test('landing-zone variables: cloudflare passes the pinned list, open passes an empty one', () => {
  const net = { auth_hostname: 'auth.acme.test', api_hostname: 'api.acme.test' };
  const cf = record('a', { ...net, ingress_sources: { mode: 'cloudflare', cidrs: CLOUDFLARE_V4_PINNED } });
  assert.deepEqual(validate(cf).filter((e) => /ingress/.test(e)), []);
  const t = toTfvars(cf);
  assert.equal(t.ingress_mode, 'cloudflare');
  assert.equal(t.ingress_cidrs.length, 15);
  const open = record('b', { ...net, ingress_sources: { mode: 'open', cidrs: [] } });
  assert.deepEqual(validate(open).filter((e) => /ingress/.test(e)), []);
  assert.equal(toTfvars(open).ingress_mode, 'open');
  assert.deepEqual(toTfvars(open).ingress_cidrs, []);
});

test('the GCP provider config carries the same choice', () => {
  const net = { base_domain: 'acme.test', auth_hostname: 'auth.acme.test', api_hostname: 'api.acme.test' };
  const open = toProviderConfig({ ...record('g', { ...net, ingress_sources: { mode: 'open', cidrs: [] } }), cloud: 'gcp', gcp: { project_id: 'acme-factory-1' } });
  assert.equal(open.ingress_mode, 'open');
  assert.deepEqual(open.ingress_cidrs, []);
  const cf = toProviderConfig({ ...record('g2', { ...net, ingress_sources: { mode: 'cloudflare', cidrs: ['173.245.48.0/20'] } }), cloud: 'gcp', gcp: { project_id: 'acme-factory-1' } });
  assert.equal(cf.ingress_mode, 'cloudflare');
  assert.deepEqual(cf.ingress_cidrs, ['173.245.48.0/20']);
});

test('cloudflare ranges: the live list when valid, the pinned list when unreachable or malformed', async () => {
  const live = await cloudflareRanges(okFetch('173.245.48.0/20\n103.21.244.0/22\n103.22.200.0/22\n103.31.4.0/22\n141.101.64.0/18\n'));
  assert.equal(live.cidrs.length, 5);
  assert.equal(live.source, 'cloudflare.com');
  const down = await cloudflareRanges(async () => { throw new Error('offline'); });
  assert.deepEqual(down.cidrs, CLOUDFLARE_V4_PINNED);
  assert.match(down.source, /pinned.*offline/);
  const junk = await cloudflareRanges(okFetch('<html>0.0.0.0/0</html>'));
  assert.deepEqual(junk.cidrs, CLOUDFLARE_V4_PINNED);
});

test('answers mode: no setting defaults to cloudflare on a Cloudflare zone and pins the ranges', async () => {
  const { saved, out } = await install(record('d-cf', { auth_hostname: 'auth.acme.test', api_hostname: 'api.acme.test' }), { resolveNs: cfNs, fetchImpl: okFetch('1.1.1.0/24\n1.0.0.0/24\n2.2.2.0/24\n3.3.3.0/24\n4.4.4.0/24\n') });
  assert.equal(saved.network.ingress_sources.mode, 'cloudflare');
  assert.equal(saved.network.ingress_sources.cidrs.length, 5);
  assert.match(out, /mode cloudflare \(default for DNS provider cloudflare/);
});

test('answers mode: no setting defaults to open elsewhere, with a warning', async () => {
  const { saved, out } = await install(record('d-open', { auth_hostname: 'auth.acme.test', api_hostname: 'api.acme.test' }), { resolveNs: otherNs });
  assert.deepEqual(saved.network.ingress_sources, { mode: 'open', cidrs: [] });
  assert.match(out, /ingress: OPEN/);
});

test('answers mode: an explicit choice is kept, and a pinned Cloudflare list is not refetched unless asked', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return { ok: true, status: 200, text: async () => '9.9.9.0/24\n8.8.8.0/24\n7.7.7.0/24\n6.6.6.0/24\n5.5.5.0/24\n' }; };
  const pinned = { mode: 'cloudflare', cidrs: ['173.245.48.0/20'] };
  const net = { auth_hostname: 'auth.acme.test', api_hostname: 'api.acme.test', ingress_sources: pinned };
  const a = await install(record('e-pin', net, { provider: 'route53' }), { fetchImpl });
  assert.deepEqual(a.saved.network.ingress_sources, pinned);
  assert.equal(calls, 0);
  const b = await install(record('e-pin', net, { provider: 'route53' }), { fetchImpl }, ['--yes', '--refresh-ingress']);
  assert.equal(b.saved.network.ingress_sources.cidrs.length, 5);
  assert.equal(calls, 1);
});

test('answers mode: an explicit cidrs choice with /0 is refused', async () => {
  const f = join(home, 'bad.json');
  writeFileSync(f, JSON.stringify(record('bad-ing', { auth_hostname: 'auth.acme.test', api_hostname: 'api.acme.test', ingress_sources: { mode: 'cidrs', cidrs: ['0.0.0.0/0'] } }, { provider: 'manual' })));
  await assert.rejects(run(['install', '--answers', f, '--yes'], { stdout: sink(), stdin: { isTTY: false } }), /never \/0/);
});

test('interactive: the prompt shows the tradeoff and Enter takes the default for the DNS provider', async () => {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const answers = ['tty-ing', 'aws', 'none', '123456789012', 'us-east-1', 'acme', 'example.org', 'factory', '', '', '', 'yes', 'dual_homed', '', 'admin@example.org', 'arn:aws:acm:us-east-1:123456789012:certificate/y'];
  const out = sink();
  // Answer each prompt when it is printed (a timer raced the prompts on a slow runner and dropped a line).
  out.on('data', (d) => { if (/: $/.test(String(d)) && answers.length) stdin.write(`${answers.shift()}\n`); });
  await assert.rejects(run(['install', '--skip-first-admin'], { stdout: out, stdin, resolveNs: cfNs, fetchImpl: okFetch('1.1.1.0/24\n1.0.0.0/24\n2.2.2.0/24\n3.3.3.0/24\n4.4.4.0/24\n') }), /not installed|dns/i);
  assert.match(out.text, /bypass Cloudflare's WAF/);
  assert.match(out.text, /open {8}any source/);
  const rec = JSON.parse(readFileSync(join(home, 'config', 'deployments', 'tty-ing.json'), 'utf8'));
  assert.equal(rec.network.ingress_sources.mode, 'cloudflare');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.FACTORY_INSTALLER_HOME = join(mkdtempSync(join(tmpdir(), 'fi-fa-')), 'config');
const fa = await import('../src/first-admin.mjs');
const { validate, toTfvars } = await import('../src/config.mjs');
const { toProviderConfig } = await import('../src/gcp.mjs');

const NOW = Date.parse('2026-12-08T05:00:00Z');
const record = (identity = {}) => ({
  schema_version: 1, deployment_id: 'acme-prod', cloud: 'aws',
  aws: { account_id: '123456789012', region: 'us-east-1', profile: 'acme' },
  network: { base_domain: 'acme.test', egress_mode: 'dual_homed', auth_hostname: 'auth.acme.test', api_hostname: 'api.acme.test', ingress_sources: { mode: 'open', cidrs: [] } },
  identity: { admin_emails: ['admin@acme.test'], certificate_arn: 'arn:aws:acm:us-east-1:123456789012:certificate/x', ...identity },
});
const res = (status, body) => ({ status, json: async () => body });

test('the digest is the SHA-256 of the token (shared vector with the control plane) and the expiry is a short UTC window', () => {
  assert.equal(fa.sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const a = fa.mintBootstrapToken({ now: NOW });
  const b = fa.mintBootstrapToken({ now: NOW });
  assert.match(a.token, /^bt_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a.token, b.token);
  assert.equal(a.sha256, fa.sha256Hex(a.token));
  assert.equal(a.expiresAt, '2026-12-08T06:00:00.000Z');
  assert.match(a.expiresAt, /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$/, 'what the Terraform variable validation accepts');
});

test('the record holds only the digest and expiry, never the token, and it validates', () => {
  const rec = record();
  const m = fa.mintBootstrapToken({ now: NOW });
  fa.recordMinted(rec, m);
  assert.ok(!JSON.stringify(rec).includes(m.token));
  assert.deepEqual(validate(rec), []);
  assert.equal(fa.firstAdminState(rec, NOW), 'pending');
  assert.equal(fa.firstAdminState(rec, NOW + 61 * 60_000), 'expired');
  const bad = record({ first_admin: { state: 'pending', token: 'literal', digest_sha256: m.sha256, expires_at: m.expiresAt } });
  assert.ok(validate(bad).some((e) => /must not hold a token/.test(e)));
  assert.ok(validate(record({ first_admin: { state: 'pending' } })).some((e) => /needs digest_sha256/.test(e)));
});

test('terraform gets the digest and expiry only while the token may still be accepted', () => {
  const rec = record();
  assert.equal(toTfvars(rec).bootstrap_token_sha256, undefined);
  const m = fa.mintBootstrapToken({ now: Date.now() });
  fa.recordMinted(rec, m);
  const v = toTfvars(rec);
  assert.equal(v.bootstrap_token_sha256, m.sha256);
  assert.equal(v.bootstrap_token_expires_at, m.expiresAt);
  assert.ok(!JSON.stringify(v).includes(m.token));
  const gcp = toProviderConfig({ ...rec, cloud: 'gcp', gcp: { project_id: 'acme-prod-1' } });
  assert.equal(gcp.bootstrap_token_sha256, m.sha256);
  fa.recordDone(rec, { outcome: 'created', now: NOW });
  assert.equal(toTfvars(rec).bootstrap_token_sha256, undefined, 'removed from the deployment once an admin exists');
  const expired = record();
  fa.recordMinted(expired, { sha256: m.sha256, expiresAt: '2020-01-01T00:00:00.000Z' });
  assert.equal(toTfvars(expired).bootstrap_token_sha256, undefined);
});

test('needsBootstrap: yes for a new install, no once done or with --skip-first-admin or no admin email', () => {
  const rec = record();
  assert.equal(fa.needsBootstrap(rec), true);
  assert.equal(fa.needsBootstrap(rec, { skip: true }), false);
  assert.equal(fa.needsBootstrap(record({ admin_emails: [] })), false);
  fa.recordMinted(rec, fa.mintBootstrapToken({ now: NOW }));
  assert.equal(fa.needsBootstrap(rec), true, 'a pending token whose plaintext is gone is minted again');
  fa.recordDone(rec, { outcome: 'created' });
  assert.equal(fa.needsBootstrap(rec), false);
});

test('bootstrap success posts the token once to the api host and returns the outcome', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return res(200, { adminId: 'user:1', providers: ['google'], setupComplete: true, idpApplied: true }); };
  const r = await fa.bootstrapFirstAdmin({ apiUrl: 'https://api.acme.test', token: 'bt_x', email: 'admin@acme.test', idps: [{ id: 'google', clientId: 'c' }], fetchImpl });
  assert.deepEqual(r, { outcome: 'created', adminId: 'user:1', providers: ['google'], setupComplete: true, idpApplied: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.acme.test/api/v1/setup/bootstrap');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { token: 'bt_x', email: 'admin@acme.test', idps: [{ id: 'google', clientId: 'c' }] });
});

test('bootstrap waits for the control plane (network error, 404, 503) and then succeeds', async () => {
  const seq = [() => { throw Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } }); }, () => res(404, { error: 'not_found' }), () => res(503, {}), () => res(200, { adminId: 'u' })];
  let i = 0, slept = 0;
  const r = await fa.bootstrapFirstAdmin({ apiUrl: 'https://api.acme.test', token: 't', email: 'a@b.co', fetchImpl: async () => seq[i++](), sleep: async () => { slept++; }, delayMs: 1 });
  assert.equal(r.outcome, 'created');
  assert.equal(slept, 3);
});

test('replay and closed: an admin that already exists or a used token is reported, not an error', async () => {
  const f = (status, error) => async () => res(status, { error });
  assert.equal((await fa.bootstrapFirstAdmin({ apiUrl: 'https://api.acme.test', token: 't', email: 'a@b.co', fetchImpl: f(409, 'bootstrap_closed') })).outcome, 'admin-exists');
  assert.equal((await fa.bootstrapFirstAdmin({ apiUrl: 'https://api.acme.test', token: 't', email: 'a@b.co', fetchImpl: f(409, 'bootstrap_token_used') })).outcome, 'token-used');
});

test('expiry, a wrong token and a locked route are errors that tell the adopter to re-run install, and never print the token', async () => {
  const token = 'bt_SECRETVALUE';
  const run = (status, error) => fa.bootstrapFirstAdmin({ apiUrl: 'https://api.acme.test', token, email: 'a@b.co', fetchImpl: async () => res(status, { error }) });
  await assert.rejects(run(410, 'bootstrap_token_expired'), (e) => /expired/.test(e.message) && /factory install/.test(e.message) && !e.message.includes(token));
  await assert.rejects(run(403, 'invalid_bootstrap_token'), (e) => /refused/.test(e.message) && !e.message.includes(token));
  await assert.rejects(run(429, 'bootstrap_locked'), (e) => /locked/.test(e.message) && !e.message.includes(token));
  await assert.rejects(run(400, 'invalid_request'), /HTTP 400/);
});

test('giving up after the attempts says so, and the endpoint must be https (loopback excepted)', async () => {
  await assert.rejects(fa.bootstrapFirstAdmin({ apiUrl: 'https://api.acme.test', token: 't', email: 'a@b.co', fetchImpl: async () => res(503, {}), sleep: async () => {}, attempts: 3, delayMs: 1 }), /did not answer.*HTTP 503/);
  await assert.rejects(fa.bootstrapFirstAdmin({ apiUrl: 'http://api.acme.test', token: 't', email: 'a@b.co', fetchImpl: async () => res(200, {}) }), /https/);
  assert.equal((await fa.bootstrapFirstAdmin({ apiUrl: 'http://127.0.0.1:8088', token: 't', email: 'a@b.co', fetchImpl: async () => res(200, {}) })).outcome, 'created');
});

test('factory status shows endpoints, whether they answer, egress mode and the admin identity', async () => {
  const rec = record();
  fa.recordMinted(rec, fa.mintBootstrapToken({ now: NOW }));
  const fetchImpl = async (url) => ({ status: url.includes('api.acme.test') ? 401 : 200 });
  const pending = await fa.statusLines(rec, { fetchImpl, now: NOW });
  const by = Object.fromEntries(pending.map((l) => [l.name, l]));
  assert.ok(by['api https://api.acme.test'].ok && /sign-in required/.test(by['api https://api.acme.test'].detail));
  assert.ok(by['auth https://auth.acme.test'].ok);
  assert.equal(by['egress mode'].detail, 'dual_homed');
  assert.match(by['first admin'].detail, /admin@acme\.test — token issued, not used yet/);
  fa.recordDone(rec, { outcome: 'created', now: NOW });
  assert.match((await fa.statusLines(rec, { fetchImpl })).find((l) => l.name === 'first admin').detail, /created through the one-time bootstrap token/);
  const down = await fa.statusLines(rec, { fetchImpl: async () => { throw Object.assign(new Error('x'), { cause: { code: 'ENOTFOUND' } }); } });
  assert.equal(down.find((l) => l.name.startsWith('api ')).ok, false);
});

test('#931: a bootstrap needs identity.idps, or an explicit identity.idps_later', () => {
  assert.match(fa.idpProblem(record()), /identity\.idps is empty/);
  assert.equal(fa.idpProblem(record({ idps: [{ id: 'google', clientId: 'c' }] })), undefined);
  assert.equal(fa.idpProblem(record({ idps_later: true })), undefined);
  assert.match(fa.idpProblem(record({ idps: [], idps_later: false })), /identity\.idps is empty/);
});

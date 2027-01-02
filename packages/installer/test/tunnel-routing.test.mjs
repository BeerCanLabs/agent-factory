import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  configureTunnelRouting,
  rememberTunnelId,
  takeCloudflareSecretsFromAnswers,
  tunnelAccountIdFromToken,
  tunnelEditTokenMissingError,
  tunnelIngressConfig,
  tunnelOriginService,
  verifyTunnelEditToken,
} from '../src/cloudflare-edge.mjs';

const tunnelId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const accountId = '0123456789abcdef0123456789abcdef';
const token = Buffer.from(JSON.stringify({ a: accountId, t: tunnelId, s: 'not-a-real-secret' })).toString('base64');

const rec = () => ({
  cloud: 'aws',
  images: { console_image: 'example.invalid/console@sha256:' + 'a'.repeat(64) },
  network: {
    console_hostname: 'factory.example.com',
    auth_hostname: 'auth.example.com',
    api_hostname: 'api.example.com',
  },
});

test('tunnel origin is the console Cloud Map name, not a task private IP', () => {
  assert.equal(tunnelOriginService(rec()), 'http://console.factory.internal:3000');
  assert.equal(tunnelOriginService({ images: { console_image: '' } }), 'http://control-plane.factory.internal:8088');
  const config = tunnelIngressConfig(rec(), 'factory.example.com');
  assert.deepEqual(config.ingress.map((r) => r.hostname).filter(Boolean), ['factory.example.com', 'auth.example.com', 'api.example.com']);
  assert.ok(config.ingress.every((r) => !r.service || r.service === 'http://console.factory.internal:3000' || r.service === 'http_status:404'));
  assert.equal(config.ingress.at(-1).service, 'http_status:404');
  assert.equal(JSON.stringify(config).includes('10.'), false);
});

test('tunnel token yields the account id without exposing the secret', () => {
  const r = rec();
  assert.equal(tunnelAccountIdFromToken(token), accountId);
  rememberTunnelId(r, token);
  assert.equal(r.network.cloudflare_tunnel_id, tunnelId);
  assert.equal(r.network.cloudflare_tunnel_account_id, accountId);
  assert.equal(JSON.stringify(r).includes('not-a-real-secret'), false);
});

test('installer writes tunnel routes for factory, auth, and api to the stable console origin', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts.method, body: JSON.parse(opts.body), auth: opts.headers.authorization });
    return { ok: true, json: async () => ({ success: true, result: {} }) };
  };
  const r = rec();
  rememberTunnelId(r, token);
  const out = await configureTunnelRouting(r, { token, apiToken: 'cf-api-token', fetchImpl, consoleHost: 'factory.example.com' });
  assert.equal(out.planned, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PUT');
  assert.match(calls[0].url, new RegExp(`/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations$`));
  assert.equal(calls[0].auth, 'Bearer cf-api-token');
  assert.deepEqual(calls[0].body.config.ingress[0], { hostname: 'factory.example.com', service: 'http://console.factory.internal:3000' });
  assert.equal(JSON.stringify(calls[0]).includes('not-a-real-secret'), false);
});

test('plan-only tunnel routing does not call the Cloudflare API', async () => {
  let called = false;
  const out = await configureTunnelRouting(rec(), { apply: false, fetchImpl: async () => { called = true; } });
  assert.equal(out.planned, true);
  assert.equal(called, false);
});

test('a missing tunnel-edit token is refused before any Cloudflare write', async () => {
  let called = false;
  await assert.rejects(
    verifyTunnelEditToken({ accountId, tunnelId, apiToken: '', fetchImpl: async () => { called = true; } }),
    /CLOUDFLARE_API_TOKEN or FACTORY_DNS_TOKEN with Account.Cloudflare Tunnel Edit/,
  );
  assert.equal(called, false);
  assert.match(tunnelEditTokenMissingError().message, /Account.Cloudflare Tunnel Edit/);
});

test('a DNS-edit-only token is refused because it cannot read or edit the tunnel', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push(opts.method);
    return { ok: false, status: 403, json: async () => ({ success: false, errors: [{ message: 'Authentication error' }] }) };
  };
  await assert.rejects(
    verifyTunnelEditToken({ accountId, tunnelId, apiToken: 'dns-edit-only-token', fetchImpl }),
    /cannot edit this tunnel \(needs Account.Cloudflare Tunnel Edit\)/,
  );
  assert.deepEqual(calls, ['GET']);
});

test('a tunnel read-only token is refused because writing the configuration back fails', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push(opts.method);
    if (opts.method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ success: true, result: { config: { ingress: [{ service: 'http_status:404' }] } } }) };
    }
    return { ok: false, status: 403, json: async () => ({ success: false, errors: [{ message: 'Unauthorized to edit tunnel' }] }) };
  };
  await assert.rejects(
    verifyTunnelEditToken({ accountId, tunnelId, apiToken: 'tunnel-read-token', fetchImpl }),
    /cannot edit this tunnel/,
  );
  assert.deepEqual(calls, ['GET', 'PUT']);
});

test('a token with Tunnel Edit is accepted without printing the token', async () => {
  const calls = [];
  const apiToken = 'tunnel-edit-token-value';
  const fetchImpl = async (url, opts) => {
    calls.push({ method: opts.method, auth: opts.headers.authorization, body: opts.body });
    if (opts.method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ success: true, result: { config: { ingress: [{ service: 'http_status:404' }] } } }) };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, result: {} }) };
  };
  assert.equal(await verifyTunnelEditToken({ accountId, tunnelId, apiToken, fetchImpl }), true);
  assert.deepEqual(calls.map((c) => c.method), ['GET', 'PUT']);
  assert.equal(calls[0].auth, `Bearer ${apiToken}`);
});

test('answers may carry a tunnel API token, but the saved record never keeps the token value', () => {
  const r = rec();
  r.cloudflare_api_token = 'cf-api-token-not-a-real-secret';
  const pending = takeCloudflareSecretsFromAnswers(r);
  assert.equal(pending.apiToken, 'cf-api-token-not-a-real-secret');
  assert.equal(r.cloudflare_api_token, undefined);
  assert.equal(JSON.stringify(r).includes('cf-api-token-not-a-real-secret'), false);
});

test('install and upgrade require a verified tunnel-edit token before apply', () => {
  const src = readFileSync(new URL('../src/index.mjs', import.meta.url), 'utf8');
  const prepare = src.slice(src.indexOf('async function prepare'), src.indexOf('function tunnelEnabled'));
  const tokenAt = prepare.indexOf('await ensureTunnelApiToken(rec, { apply: mirror })');
  const planAt = prepare.indexOf('await plan(');
  assert.ok(tokenAt > 0, 'prepare must collect and verify the tunnel-edit token');
  assert.ok(planAt > tokenAt, 'tunnel-edit token must be verified before terraform plan');
  const deploy = src.slice(src.indexOf('async function deploy'), src.indexOf('function mintFirstAdminToken'));
  assert.ok(deploy.indexOf('await prepare(') < deploy.indexOf('await apply('), 'prepare (token check) runs before apply');
  assert.match(src, /if \(!interactive\) \{\s*if \(lastVerifyError\) throw lastVerifyError;\s*throw tunnelEditTokenMissingError\(\);/);
  assert.match(src, /plan-only writes nothing/);
});

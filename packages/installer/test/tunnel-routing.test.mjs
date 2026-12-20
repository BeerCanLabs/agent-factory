import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  configureTunnelRouting,
  rememberTunnelId,
  tunnelAccountIdFromToken,
  tunnelIngressConfig,
  tunnelOriginService,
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

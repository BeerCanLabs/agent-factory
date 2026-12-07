import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { forwardIngressHook, ingressHookTarget } from './ingress-hooks.js';

test('only the named hook paths map to gatekeeper-ingress', () => {
  assert.equal(ingressHookTarget('/api/v1/hooks/slack/donna'), '/api/v1/slack/events/donna');
  assert.equal(ingressHookTarget('/api/v1/hooks/github-issues/cody'), '/api/v1/github/issues/cody');
  for (const p of ['/api/v1/hooks/github', '/api/v1/hooks/slack/../x', '/api/v1/slack/events/donna', '/api/v1/hooks/slack/']) assert.equal(ingressHookTarget(p), undefined, p);
});

test('a hook is forwarded with its raw body and signature headers', async () => {
  let seen: { url?: string; body?: string; sig?: string } = {};
  const ingress = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => { seen = { url: req.url, body: b, sig: req.headers['x-slack-signature'] as string }; res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'); });
  }).listen(0);
  const front = http.createServer(async (req, res) => {
    if (!(await forwardIngressHook(`http://127.0.0.1:${(ingress.address() as AddressInfo).port}`, req, res))) res.writeHead(404).end();
  }).listen(0);
  const base = `http://127.0.0.1:${(front.address() as AddressInfo).port}`;
  const r = await fetch(`${base}/api/v1/hooks/slack/donna`, { method: 'POST', headers: { 'x-slack-signature': 'v0=abc', 'content-type': 'application/json' }, body: '{"a":1}' });
  assert.equal(r.status, 200);
  assert.deepEqual(seen, { url: '/api/v1/slack/events/donna', body: '{"a":1}', sig: 'v0=abc' });
  assert.equal((await fetch(`${base}/api/v1/other`, { method: 'POST' })).status, 404);
  front.close(); ingress.close();
});

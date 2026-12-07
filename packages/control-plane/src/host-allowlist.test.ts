import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostAllowlist } from './host-allowlist.js';

test('empty allowlist accepts every host', () => {
  assert.equal(hostAllowlist('')('anything.example'), true);
  assert.equal(hostAllowlist(undefined)(undefined), true);
});

test('named hosts, internal names, IPs and localhost pass; unknown hosts do not', () => {
  const ok = hostAllowlist('auth.example.com, api.example.com');
  for (const h of ['auth.example.com', 'API.example.com:443', 'api.example.com.', 'control-plane.factory.internal:8088', '10.42.0.5:8088', '[::1]:8088', 'localhost:8088'])
    assert.equal(ok(h), true, h);
  for (const h of ['evil.example.com', 'example.com', '', undefined]) assert.equal(ok(h), false, String(h));
});

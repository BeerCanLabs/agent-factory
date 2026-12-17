import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { controlFetchError } from './control-fetch-error.js';

describe('controlFetchError', () => {
  it('names the host that could not be resolved', () => {
    const err = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const out = controlFetchError('http://control-plane.example.internal:8080', err);
    assert.match(out.message, /cannot resolve the control plane host control-plane\.example\.internal/);
    assert.match(out.message, /ENOTFOUND/);
  });

  it('names the host for other connection failures', () => {
    const err = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const out = controlFetchError('http://control-plane.example.internal', err);
    assert.match(out.message, /control-plane\.example\.internal/);
    assert.match(out.message, /ECONNREFUSED/);
  });
});

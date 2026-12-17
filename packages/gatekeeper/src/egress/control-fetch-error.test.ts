import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { controlFetch, controlFetchError } from './control-fetch-error.js';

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

describe('controlFetch', () => {
  it('returns the response when the call succeeds', async () => {
    const res = new Response('{}');
    const out = await controlFetch('http://control-plane.example.internal', 'http://control-plane.example.internal/x', {}, async () => res);
    assert.equal(out, res);
  });

  it('throws the named error when the host cannot be resolved', async () => {
    const failing = async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    };
    await assert.rejects(
      controlFetch('http://control-plane.example.internal', 'http://control-plane.example.internal/api/v1/runs/r/models', {}, failing as unknown as typeof fetch),
      /cannot resolve the control plane host control-plane\.example\.internal \(ENOTFOUND\)/,
    );
  });
});

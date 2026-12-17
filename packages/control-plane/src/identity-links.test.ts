// E6-S2: the ownership check behind the self-service identity routes. A link belongs to a person when its stored actor
// and the caller normalise to the same principal; nothing the caller sends takes part.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { linkBelongsTo } from './identity-links.js';
import type { FactoryState } from './app.js';

const state = {} as unknown as FactoryState;

describe('linkBelongsTo (E6-S2)', () => {
  it('is true for the same actor, whatever the case', () => {
    assert.equal(linkBelongsTo(state, { actor: 'user:alice@example.com' }, 'user:alice@example.com'), true);
    assert.equal(linkBelongsTo(state, { actor: 'user:alice@example.com' }, 'USER:Alice@Example.com'), true);
  });

  it('treats a legacy cloudflare or oidc actor as the same person as the user principal', () => {
    assert.equal(linkBelongsTo(state, { actor: 'cloudflare:alice@example.com' }, 'user:alice@example.com'), true);
    assert.equal(linkBelongsTo(state, { actor: 'oidc:alice@example.com' }, 'cloudflare:alice@example.com'), true);
  });

  it('is false for another person, including one whose name only contains the caller', () => {
    assert.equal(linkBelongsTo(state, { actor: 'user:bob@example.com' }, 'user:alice@example.com'), false);
    assert.equal(linkBelongsTo(state, { actor: 'user:malice@example.com' }, 'user:alice@example.com'), false);
    assert.equal(linkBelongsTo(state, { actor: 'token:admin' }, 'token:operator'), false);
  });

  it('is false when the stored actor cannot be parsed against a real caller', () => {
    assert.equal(linkBelongsTo(state, { actor: 'not a principal' }, 'user:alice@example.com'), false);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { IdentityLinkStore, buzzNpub, canonicalExternalId, looksLikeNsec, normalizeBuzzPubkey } from './index.js';

// NIP-19 test vector (nips/19.md): this pubkey and its npub.
const HEX = '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e';
const NPUB = 'npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg';

describe('buzz pubkey normalization', () => {
  it('npub and hex (any case) canonicalize to one lowercase hex', () => {
    assert.equal(normalizeBuzzPubkey(NPUB), HEX);
    assert.equal(normalizeBuzzPubkey(HEX), HEX);
    assert.equal(normalizeBuzzPubkey(HEX.toUpperCase()), HEX);
    assert.equal(normalizeBuzzPubkey(`  ${NPUB} `), HEX);
    assert.equal(buzzNpub(HEX), NPUB);
  });
  it('rejects bad checksum, wrong prefix, wrong length, mixed case, nsec and non-strings', () => {
    assert.equal(normalizeBuzzPubkey(NPUB.slice(0, -1) + 'q'), undefined);
    assert.equal(normalizeBuzzPubkey(NPUB.replace('npub1', 'nsec1')), undefined);
    assert.equal(normalizeBuzzPubkey(HEX.slice(2)), undefined);
    assert.equal(normalizeBuzzPubkey(NPUB.slice(0, 20) + NPUB.slice(20).toUpperCase()), undefined);
    assert.equal(normalizeBuzzPubkey('npub1'), undefined);
    assert.equal(normalizeBuzzPubkey(42), undefined);
    assert.equal(looksLikeNsec('nsec1abc'), true);
    assert.equal(looksLikeNsec(NPUB), false);
  });
  it('other providers keep their ids as given', () => {
    assert.equal(canonicalExternalId('discord', 'AbC.1'), 'AbC.1');
    assert.equal(canonicalExternalId('buzz', NPUB), HEX);
  });
});

describe('buzz identity links in the store', () => {
  it('npub and hex are one link; lookup by either resolves the same principal (hosted or self-held alike)', () => {
    const store = new IdentityLinkStore();
    const { link } = store.link('buzz', NPUB, 'user:alice', 'admin');
    assert.equal(link.id, HEX);
    assert.equal(store.resolve('buzz', HEX), 'user:alice');
    assert.equal(store.resolve('buzz', NPUB), 'user:alice');
    // relinking by the other form is the same key, not a duplicate
    store.link('buzz', HEX.toUpperCase(), 'user:alice', 'admin');
    assert.equal(store.list().length, 1);
    assert.ok(store.unlink('buzz', NPUB));
    assert.equal(store.resolve('buzz', HEX), undefined);
  });
});

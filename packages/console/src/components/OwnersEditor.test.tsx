import React from 'react';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { OwnersList, ownersForSave, ownersFromStored } from './OwnersEditor.js';
import { PRINCIPAL_PLACEHOLDER } from '../api/principal.js';

describe('OwnersEditor', () => {
  it('a stored cloudflare:a@example.com owner renders as user:a@example.com', () => {
    const stored = ['cloudflare:a@example.com', 'oidc:b@example.com'];
    const html = renderToStaticMarkup(<OwnersList owners={ownersFromStored(stored)} canEdit={true} />);
    assert.match(html, />user:a@example\.com</);
    assert.match(html, />user:b@example\.com</);
    assert.doesNotMatch(html, /cloudflare:|oidc:/);
    // rendering the stored list directly is also canonical
    assert.doesNotMatch(renderToStaticMarkup(<OwnersList owners={stored} canEdit={false} />), /cloudflare:|oidc:/);
  });

  it('save writes the canonical form, once per person', () => {
    assert.deepEqual(ownersForSave(['cloudflare:a@example.com', 'user:a@example.com', 'B@Example.com']), ['user:a@example.com', 'user:b@example.com']);
  });

  it('the owner input placeholder never names cloudflare:', () => {
    assert.doesNotMatch(PRINCIPAL_PLACEHOLDER, /cloudflare:/);
  });
});

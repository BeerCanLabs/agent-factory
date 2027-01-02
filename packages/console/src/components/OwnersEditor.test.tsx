import React from 'react';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { OwnersList, ownerFromInput, ownerLabel, ownersForSave, ownersFromStored } from './OwnersEditor.js';
import { PRINCIPAL_PLACEHOLDER } from '../api/principal.js';

describe('OwnersEditor', () => {
  it('a stored cloudflare:a@example.com owner renders as the person, a@example.com (GAP-438: no id prefix)', () => {
    const stored = ['cloudflare:a@example.com', 'oidc:b@example.com'];
    const html = renderToStaticMarkup(<OwnersList owners={ownersFromStored(stored)} canEdit={true} />);
    assert.match(html, />a@example\.com</);
    assert.match(html, />b@example\.com</);
    assert.doesNotMatch(html, /user:/);
    assert.doesNotMatch(html, /cloudflare:|oidc:/);
    // rendering the stored list directly is also canonical
    assert.doesNotMatch(renderToStaticMarkup(<OwnersList owners={stored} canEdit={false} />), /cloudflare:|oidc:/);
  });

  it('save writes the canonical form, once per person', () => {
    assert.deepEqual(ownersForSave(['cloudflare:a@example.com', 'user:a@example.com', 'B@Example.com']), ['user:a@example.com', 'user:b@example.com']);
  });

  it('saving with one owner added sends untouched owners as stored and the new one canonical', () => {
    const stored = ['cloudflare:a@example.com', 'oidc:Subject-1'];
    const shown = ownersFromStored(stored);
    const payload = ownersForSave([...shown, 'user:b@example.com'], stored);
    assert.ok(payload.includes('cloudflare:a@example.com'));
    assert.ok(payload.includes('oidc:Subject-1'));
    assert.ok(payload.includes('user:b@example.com'));
    assert.ok(!payload.includes('user:a@example.com'));
    assert.equal(payload.length, 3);
  });

  it('the owner input placeholder never names cloudflare:', () => {
    assert.doesNotMatch(PRINCIPAL_PLACEHOLDER, /cloudflare:/);
  });
  it('GAP-438: a typed user name or email is a person; the label drops the user: prefix', () => {
    assert.equal(ownerFromInput('sam'), 'user:sam');
    assert.equal(ownerFromInput('Sam@Example.com'), 'user:sam@example.com');
    assert.equal(ownerFromInput('service:ci'), 'service:ci');
    assert.equal(ownerLabel('user:sam'), 'sam');
    assert.equal(ownerLabel('service:ci'), 'service:ci');
  });
});

// #654: Identities & Access renders a github link and an unknown provider, and an error boundary keeps the screen up.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IDENTITY_PROVIDERS } from '../api/types.js';
import { IdentitiesErrorBoundary, providerInfo } from './IdentitiesView.js';

it('github is a console provider with its own label and badge', () => {
  assert.ok((IDENTITY_PROVIDERS as readonly string[]).includes('github'));
  assert.equal(providerInfo('github').label, 'GitHub');
});

it('an unknown provider gets a labeled fallback and never throws', () => {
  assert.equal(providerInfo('gitlab').label, 'gitlab');
  assert.equal(providerInfo('constructor').label, 'constructor');
});

it('a list holding github and an unknown provider maps every row to a label', () => {
  const rows = [{ provider: 'github' }, { provider: 'gitlab' }, { provider: 'discord' }];
  assert.deepEqual(rows.map((r) => providerInfo(r.provider).label), ['GitHub', 'gitlab', 'Discord']);
});

it('the error boundary renders its children, and a message once a child has thrown', () => {
  assert.equal(renderToStaticMarkup(<IdentitiesErrorBoundary><p>rows</p></IdentitiesErrorBoundary>), '<p>rows</p>');
  assert.equal(IdentitiesErrorBoundary.getDerivedStateFromError(new Error('bad row')).error.message, 'bad row');
  const boundary = new IdentitiesErrorBoundary({ children: null });
  boundary.state = { error: new Error('bad row') };
  const html = renderToStaticMarkup(boundary.render() as ReactElement);
  assert.match(html, /could not render/);
  assert.match(html, /bad row/);
});

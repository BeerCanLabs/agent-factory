// #654: Identities & Access renders a github link and an unknown provider, and an error boundary keeps the screen up.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IDENTITY_PROVIDERS, type IdentityLink, type IdentityProvider } from '../api/types.js';
import { IdentitiesErrorBoundary, IdentitiesView, providerInfo } from './IdentitiesView.js';

function link(over: Omit<Partial<IdentityLink>, 'provider'> & { provider: IdentityProvider | string; id: string }): IdentityLink {
  const { provider, ...rest } = over;
  return {
    actor: `cloudflare:${over.id}@example.com`,
    linkedBy: 'cloudflare:admin@example.com',
    linkedAt: '2026-11-28T00:00:00.000Z',
    ...rest,
    provider: provider as IdentityProvider,
  };
}

it('github is a console provider with its own label and badge', () => {
  assert.ok((IDENTITY_PROVIDERS as readonly string[]).includes('github'));
  assert.equal(providerInfo('github').label, 'GitHub');
});

it('an unknown provider gets a labeled fallback and never throws', () => {
  assert.equal(providerInfo('gitlab').label, 'gitlab');
  assert.equal(providerInfo('constructor').label, 'constructor');
});

it('IdentitiesView renders a list containing github and unknown providers without crashing', () => {
  const rows: IdentityLink[] = [
    link({ provider: 'github', id: 'octocat', name: 'Octo Cat', roles: ['operator'] }),
    link({ provider: 'gitlab', id: 'gl-user', name: 'GitLab User' }),
    link({ provider: 'constructor', id: 'proto-user' }),
    link({ provider: 'discord', id: '987654321098765432', roles: ['admin'] }),
  ];

  const html = renderToStaticMarkup(<IdentitiesView initialLinks={rows} />);

  // Full table and every row rendered
  assert.match(html, /<table\b/);
  assert.match(html, /<tbody\b/);
  assert.match(html, />GitHub</);
  assert.match(html, />octocat</);
  assert.match(html, />Octo Cat</);
  assert.match(html, />gitlab</);
  assert.match(html, />gl-user</);
  assert.match(html, />constructor</);
  assert.match(html, />proto-user</);
  assert.match(html, />Discord</);
  assert.match(html, />987654321098765432</);

  // Active Surfaces metric and caption include GitHub alongside the other surfaces
  assert.match(html, /Active Surfaces/);
  assert.match(html, new RegExp(`2\\s*/\\s*${IDENTITY_PROVIDERS.length}`));
  const expectedCaption = IDENTITY_PROVIDERS.map((p) => providerInfo(p).label).join(', ');
  assert.ok(html.includes(expectedCaption), `expected Active Surfaces caption "${expectedCaption}" in rendered markup`);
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

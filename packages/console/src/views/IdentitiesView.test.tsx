// #654: Identities & Access renders a github link and an unknown provider, and an error boundary keeps the screen up.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IDENTITY_PROVIDERS, type IdentityLink, type IdentityProvider } from '../api/types.js';
import { PRINCIPAL_HELP, PRINCIPAL_PLACEHOLDER } from '../api/principal.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import { actorForSave, buildLinkPayload, IdentitiesErrorBoundary, IdentitiesView, parseBuzzPubkey, providerInfo } from './IdentitiesView.js';

const render = (ui: ReactElement, admin = true) =>
  renderToStaticMarkup(
    <AuthContext.Provider value={{ user: { roles: admin ? ['admin'] : ['viewer'] } as never, activeRole: admin ? 'admin' : 'viewer', setActiveRole: () => {}, isLoading: false, hasRole: () => admin, actAs: null, setActAs: () => {} }}>
      {ui}
    </AuthContext.Provider>,
  );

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

  const html = render(<IdentitiesView initialLinks={rows} />);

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
  assert.match(html, /could not be shown/);
  assert.match(html, /bad row/);
});

// GAP-304 / TSK-386: Buzz identities are Nostr pubkeys, hosted or self-held.
const BUZZ_HEX = '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e';
const BUZZ_NPUB = 'npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg';

it('buzz is a provider and npub/hex input validates to one canonical hex', () => {
  assert.ok((IDENTITY_PROVIDERS as readonly string[]).includes('buzz'));
  assert.equal(providerInfo('buzz').label, 'Buzz (Nostr)');
  for (const good of [BUZZ_NPUB, ` ${BUZZ_HEX.toUpperCase()} `, BUZZ_HEX]) {
    const r = parseBuzzPubkey(good);
    assert.ok(r.ok && r.hex === BUZZ_HEX && r.npub === BUZZ_NPUB);
  }
  for (const bad of [BUZZ_NPUB.slice(0, -1) + 'q', BUZZ_HEX.slice(1), 'npub1', '', 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5']) {
    assert.equal(parseBuzzPubkey(bad).ok, false, bad);
  }
  const nsec = parseBuzzPubkey('nsec1abc');
  assert.ok(!nsec.ok && /never enter/i.test(nsec.error));
});

it('a stored cloudflare: or oidc: link renders as user:<email>', () => {
  const rows: IdentityLink[] = [
    link({ provider: 'discord', id: '1', actor: 'cloudflare:a@example.com' }),
    link({ provider: 'slack', id: '2', actor: 'oidc:b@example.com' }),
    link({ provider: 'github', id: '3', actor: 'user:c@example.com' }),
  ];
  const html = render(<IdentitiesView initialLinks={rows} />);
  assert.match(html, />user:a@example\.com</);
  assert.match(html, />user:b@example\.com</);
  assert.match(html, />user:c@example\.com</);
  assert.doesNotMatch(html, /cloudflare:a@example\.com/);
  assert.doesNotMatch(html, /oidc:b@example\.com/);
});

it('saving a link sends user:<email> for a bare e-mail or a user: input, and rejects forms the factory does not accept', () => {
  for (const typed of ['a@example.com', 'user:a@example.com', ' A@Example.com ', 'cloudflare:a@example.com']) {
    assert.deepEqual(actorForSave(typed), { actor: 'user:a@example.com' }, typed);
  }
  for (const typed of ['group:ops', 'domain:example.com', 'nonsense', '']) {
    assert.ok('error' in actorForSave(typed), typed);
  }
  const msg = (actorForSave('group:ops') as { error: string }).error;
  assert.doesNotMatch(msg, /group:|domain:|cloudflare:/i);
});

it('the input help text names only forms the factory accepts and never cloudflare:', () => {
  assert.doesNotMatch(PRINCIPAL_HELP, /cloudflare:|group:|domain:/i);
  assert.doesNotMatch(PRINCIPAL_PLACEHOLDER, /cloudflare:/i);
  assert.match(PRINCIPAL_HELP, /user:email@example\.com/);
});

it('a name-only edit of a legacy cloudflare: link keeps the stored actor so its agentRoles survive', () => {
  const stored = 'cloudflare:a@example.com';
  const agentRoles = { 'agent-one': ['operator'] } as never;
  const actor = actorForSave('user:a@example.com', stored);
  assert.deepEqual(actor, { actor: stored });
  const payload = buildLinkPayload({
    actor: (actor as { actor: string }).actor,
    storedActor: stored,
    name: 'New Name',
    roles: undefined,
    agentRoles,
    initialAgentRoles: agentRoles,
  });
  assert.equal(payload.actor, stored);
  assert.deepEqual((payload as { agentRoles?: unknown }).agentRoles, agentRoles);
  assert.deepEqual(actorForSave('b@example.com', stored), { actor: 'user:b@example.com' });
  const changed = buildLinkPayload({ actor: 'user:b@example.com', storedActor: stored, name: '', agentRoles, initialAgentRoles: agentRoles });
  assert.deepEqual((changed as { agentRoles?: unknown }).agentRoles, agentRoles);
});

it('E1-S2: Identities view renders no text or attribute containing submind in any case', () => {
  assert.doesNotMatch(render(<IdentitiesView initialLinks={[]} />), /submind/i);
});

// E6-S5
it('E6-S5: an admin sees the links listed read-only with an unlink action and no edit action', () => {
  const html = render(<IdentitiesView initialLinks={[link({ provider: 'github', id: 'octocat' })]} />);
  assert.match(html, />octocat</);
  assert.match(html, /title="Unlink Identity"/);
  assert.doesNotMatch(html, /Edit Identity Link/);
});

it('E6-S5: the screen has no free-text add form', () => {
  for (const links of [[], [link({ provider: 'github', id: 'octocat' })]]) {
    const html = render(<IdentitiesView initialLinks={links} />);
    assert.doesNotMatch(html, /<form\b|<textarea\b/);
    assert.doesNotMatch(html, /Link External Identity|Link Your First Identity/);
    assert.equal((html.match(/<input\b/g) ?? []).length <= 1, true, 'only the search box may be an input');
  }
});

it('E6-S5: a non-admin is denied and no links render', () => {
  const html = render(<IdentitiesView initialLinks={[link({ provider: 'github', id: 'octocat' })]} />, false);
  assert.match(html, /Access denied/);
  assert.doesNotMatch(html, /octocat|<table\b/);
});

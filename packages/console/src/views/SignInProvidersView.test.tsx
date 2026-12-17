// E2-S4: the group mapping editor is shown to an admin only, with the claim name and the next-sign-in note.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { GroupMappingsPanel, ProviderMappingPanels } from './SignInProvidersView.js';

const mappings = [{ group: 'g1', role: 'admin' as const }];

it('a non-admin sees the mappings and the note but no editor', () => {
  const html = renderToStaticMarkup(<GroupMappingsPanel provider="oidc" claim="groups" mappings={mappings} canEdit={false} />);
  assert.match(html, /g1/);
  assert.match(html, /next sign-in/);
  assert.doesNotMatch(html, /Add and save/);
});

it('an admin sees the editor, the claim name and the note', () => {
  const html = renderToStaticMarkup(<GroupMappingsPanel provider="oidc" claim="groups" mappings={mappings} canEdit />);
  assert.match(html, /Add and save/);
  assert.match(html, /<code>groups<\/code>/);
  assert.match(html, /next sign-in/);
});

it('shows the save error', () => {
  const html = renderToStaticMarkup(<GroupMappingsPanel provider="oidc" claim="groups" mappings={[]} canEdit error="403: forbidden" />);
  assert.match(html, /403: forbidden/);
});

it('shows no editor and no empty list when the mappings failed to load', () => {
  const html = renderToStaticMarkup(<GroupMappingsPanel provider="oidc" claim="groups" mappings={[]} canEdit loadError="503: unavailable" />);
  assert.match(html, /could not be loaded/);
  assert.match(html, /503: unavailable/);
  assert.doesNotMatch(html, /No group is mapped/);
  assert.doesNotMatch(html, /Add and save/);
});

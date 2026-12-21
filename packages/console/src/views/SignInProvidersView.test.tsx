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

import { ProviderRequirementsPanel, EntraConsentRequest } from './SignInProvidersView.js';

it('E3-S6: the Entra panel lists redirect URI, scopes and hosts', () => {
  const html = renderToStaticMarkup(<ProviderRequirementsPanel kind="entra" loginBase="https://auth.example.com" />);
  assert.match(html, /https:\/\/auth\.example\.com\/api\/v1\/auth\/entra\/callback/);
  assert.match(html, /openid email profile/);
  assert.match(html, /login\.microsoftonline\.com/);
});

it('lists every callback sign-in can use when factory and auth hosts both exist', () => {
  const html = renderToStaticMarkup(<ProviderRequirementsPanel kind="google" loginBase={['https://auth.example.com', 'https://factory.example.com']} />);
  assert.match(html, /Redirect URIs \(register every one\)/);
  assert.match(html, /https:\/\/auth\.example\.com\/api\/v1\/auth\/google\/callback/);
  assert.match(html, /https:\/\/factory\.example\.com\/api\/v1\/auth\/google\/callback/);
});

it('E3-S6: a provider with no extra requirements says there are none', () => {
  const html = renderToStaticMarkup(<ProviderRequirementsPanel kind="google" loginBase="" />);
  assert.match(html, /No extra requirements\./);
});

it('E3-S6: an empty host list reads "none", matching the setup page', () => {
  const html = renderToStaticMarkup(<ProviderRequirementsPanel kind="oidc" loginBase="" />);
  assert.match(html, /Hosts to allow: none(<|$)/);
  assert.doesNotMatch(html, /none yet/);
});

it('E3-S6: the consent request names the permission and the application', () => {
  const html = renderToStaticMarkup(<EntraConsentRequest clientId="app-1" tenant="example.com" />);
  assert.match(html, /Ask the Entra tenant admin to grant/);
  assert.match(html, /openid, email, profile/);
  assert.match(html, /app-1/);
});

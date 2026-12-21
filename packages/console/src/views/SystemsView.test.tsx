// E4-S5: the Systems screen renders to static markup (the console has no component test runner).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SystemTemplateView } from '../api/types.js';
import { AddFromTemplateDialog, ConnectorPackagesPanel, GrantConnectorDialog, SystemsEmptyState, submitAdd, loadTemplatesFor, NO_TEMPLATES_TEXT } from './SystemsView.js';
import type { AgentRecord, ConnectorPackageView } from '../api/types.js';

const templates: SystemTemplateView[] = [
  { id: 'notion', name: 'Notion', description: 'Pages and databases', upstream: 'https://api.example.com', credentials: [{ name: 'NOTION_API_KEY', header: 'authorization', format: 'Bearer {}' }] },
];

describe('E4-S5 SystemsView', () => {
  it('a non-admin never requests templates; an admin does', async () => {
    let calls = 0;
    const list = async () => { calls++; return templates; };
    assert.deepEqual(await loadTemplatesFor(false, list), []);
    assert.equal(calls, 0);
    assert.deepEqual(await loadTemplatesFor(true, list), templates);
    assert.equal(calls, 1);
    assert.deepEqual(await loadTemplatesFor(true, async () => { throw new Error('x'); }), []);
  });
  it('an install with no systems is empty and offers Add from template', () => {
    const html = renderToStaticMarkup(<SystemsEmptyState onAdd={() => {}} />);
    assert.match(html, /No systems yet/);
    assert.match(html, /Add from template/);
  });
  it('the dialog offers Notion and one write-only credential field that starts empty', () => {
    const html = renderToStaticMarkup(<AddFromTemplateDialog templates={templates} onSave={async () => {}} onClose={() => {}} />);
    assert.match(html, /<option[^>]*>Notion<\/option>/);
    assert.equal((html.match(/type="password"/g) ?? []).length, 1);
    assert.doesNotMatch(html, /type="password"[^>]*value="[^"]/);
    assert.match(html, /never shown again/);
  });
  it('with no templates offered the dialog says so and Save stays disabled', () => {
    const html = renderToStaticMarkup(<AddFromTemplateDialog templates={[]} onSave={async () => {}} onClose={() => {}} />);
    assert.ok(html.includes(NO_TEMPLATES_TEXT));
    assert.match(html, /<button[^>]*type="submit"[^>]*disabled/);
  });
  it('a failed save redacts the trimmed credential even when pasted with whitespace', async () => {
    const form = { template: 'notion', value: '  sk-secret-123 \n' };
    const out = await submitAdd(form, async () => { throw new Error('upstream rejected sk-secret-123'); });
    assert.equal(out.ok, false);
    if (!out.ok) assert.doesNotMatch(out.error, /sk-secret-123/);
  });
  it('a saved system clears the credential field', async () => {
    const out = await submitAdd({ template: 'notion', value: 'sk-secret-123' }, async () => {});
    assert.ok(out.ok);
    if (out.ok) assert.equal(out.form.value, '');
  });
  it('the credential field never carries a value in the rendered dialog', () => {
    const html = renderToStaticMarkup(<AddFromTemplateDialog templates={templates} onSave={async () => {}} onClose={() => {}} />);
    const input = html.match(/<input[^>]*id="template-credential"[^>]*>/)?.[0] ?? '';
    assert.ok(input);
    assert.doesNotMatch(input, /value="[^"]/);
  });
});

const packages: ConnectorPackageView[] = [
  { id: 'gmail', name: 'Gmail', description: 'Read Gmail and create drafts.', status: 'ready', ingress: null, skill: { id: 'gmail', present: true }, systems: ['google', 'google-oauth', 'google-gmail'], setup: ['Grant the agent the google-gmail route.'] },
  { id: 'tavily-search', name: 'Web search', description: 'Search the live web through Tavily.', status: 'ready', ingress: null, skill: { id: 'tavily-search', present: true }, systems: ['tavily'], setup: ['Grant the agent the tavily route.'] },
  { id: 'discord', name: 'Discord', description: 'Talk to an agent in Discord.', status: 'ready', ingress: 'discord', skill: { id: 'discord', present: true }, systems: ['discord'], setup: [] },
];

describe('GAP-403 Systems connector packages', () => {
  it('a fresh console lists Gmail and Tavily search as available, not added, with no secret field', () => {
    const html = renderToStaticMarkup(
      <ConnectorPackagesPanel connectors={packages} systems={[]} isAdmin onAdd={() => {}} onGrant={() => {}} />,
    );
    assert.match(html, /Optional connector packages/);
    assert.match(html, /Gmail/);
    assert.match(html, /Web search/);
    assert.match(html, /tavily-search/);
    assert.match(html, /Available/);
    assert.doesNotMatch(html, /Added/);
    assert.match(html, /Add package/);
    assert.doesNotMatch(html, /type="password"/);
    assert.doesNotMatch(html, /channel tutorial/i);
    assert.doesNotMatch(html, /Slack/);
  });
  it('a non-admin sees the packages and cannot add or grant', () => {
    const html = renderToStaticMarkup(
      <ConnectorPackagesPanel connectors={packages} systems={[]} isAdmin={false} onAdd={() => {}} onGrant={() => {}} />,
    );
    assert.match(html, /Gmail/);
    assert.doesNotMatch(html, /Add package/);
    assert.doesNotMatch(html, /Grant to agent/);
  });
  it('after Gmail is added the admin can grant it and still sees no secret field', () => {
    const html = renderToStaticMarkup(
      <ConnectorPackagesPanel
        connectors={packages}
        systems={[{ id: 'google' }, { id: 'google-oauth' }, { id: 'google-gmail' }] as never}
        isAdmin
        onAdd={() => {}}
        onGrant={() => {}}
      />,
    );
    assert.match(html, /Added/);
    assert.match(html, /Grant to agent/);
    assert.doesNotMatch(html, /type="password"/);
  });
  it('the grant dialog names routes and an owner-built agent, and has no credential field', () => {
    const agents: AgentRecord[] = [{ id: 'owner-bot', name: 'Owner Bot', version: '1', state: 'SLEEPING', model: 'm' }];
    const html = renderToStaticMarkup(
      <GrantConnectorDialog pkg={packages[1]} routes={['tavily']} agents={agents} onGrant={async () => {}} onClose={() => {}} />,
    );
    assert.match(html, /tavily/);
    assert.match(html, /Owner Bot/);
    assert.match(html, /does not store an API key/);
    assert.doesNotMatch(html, /type="password"/);
  });
});

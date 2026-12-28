// E11, E9 (TSK-722): the Rules tab shows every action an agent lists at each connected service, and a policy owner
// approves it, takes it away or asks for a person first. Driven through the real panel with a fetch stub for the factory.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { offences } from '@beercanlabs/factory-conformance/plain-language';
import { ActionGrantsPanel, SystemActions } from './ActionGrantsPanel.js';
import { ActionsTable } from '../views/skills/ActionsTable.js';
import type { AgentActionGrants, ApprovableAction } from '../api/types.js';

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Event', 'sessionStorage', 'localStorage'] as const) (globalThis as Record<string, unknown>)[key] = dom.window[key];
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import('react-dom/client');

const list: ApprovableAction = { id: 'list', method: 'GET', path: '/contacts', approved: true, hold: false, declaredHold: false };
const add: ApprovableAction = { id: 'add', method: 'POST', path: '/contacts', approved: false, hold: false, declaredHold: false };
const remove: ApprovableAction = { id: 'remove', method: 'DELETE', path: '/contacts/{id}', approved: true, hold: true, declaredHold: true };
const view: AgentActionGrants = {
  agentId: 'ada',
  applies: true,
  systems: [
    { system: 'crm', allowed: true, actions: [list, add, remove] },
    { system: 'mail', allowed: false, actions: [{ ...list, approved: false }] },
    { system: 'wiki', allowed: true, actions: [] },
  ],
};
const labels = new Map([['crm', 'Customer list'], ['mail', 'Mail'], ['wiki', 'Wiki']]);

let root: Root | undefined;
const realFetch = globalThis.fetch;
afterEach(async () => {
  await act(async () => root?.unmount());
  globalThis.fetch = realFetch;
});
async function mount(canEdit: boolean, answer: AgentActionGrants = view) {
  const puts: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'PUT') puts.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  root = createRoot(document.getElementById('root')!);
  await act(async () => root!.render(<ActionGrantsPanel agentId="ada" agentName="Ada" canEdit={canEdit} labels={labels} rulesVersion={1} />));
  await act(async () => new Promise((r) => setTimeout(r, 20)));
  return puts;
}
const box = (name: string) => [...document.querySelectorAll('input')].find((i) => i.getAttribute('aria-label') === name) as HTMLInputElement;
const text = () => document.body.textContent ?? '';

describe('E11: what an agent may do at each service', () => {
  it('shows what waits for approval, what allowing a service approves, and a service with nothing listed, in plain words', async () => {
    await mount(true);
    assert.match(text(), /1 action is not approved, so Ada is refused/);
    assert.match(text(), /Allowing Mail and saving also approves these/);
    assert.match(text(), /Ada lists nothing it does here/);
    assert.equal(box('Ask a person before Delete something (DELETE) /contacts/{id}').disabled, true, 'the author’s hold cannot be taken off');
    assert.deepEqual(offences('action grants', document.getElementById('root')!.innerHTML), []);
  });
  it('E9 saves the approved actions of one service, with the hold an admin added', async () => {
    const puts = await mount(true);
    await act(async () => box('Approve Send something (POST) /contacts').click());
    await act(async () => box('Ask a person before Send something (POST) /contacts').click());
    await act(async () => box('Approve Read something (GET) /contacts').click());
    const save = [...document.querySelectorAll('button')].find((b) => /Save actions for Customer list/.test(b.textContent ?? ''))!;
    await act(async () => save.click());
    assert.deepEqual(puts, [{ system: 'crm', actions: [{ method: 'POST', path: '/contacts', hold: true }, { method: 'DELETE', path: '/contacts/{id}' }] }]);
    assert.match(text(), /Saved the actions for Customer list/);
  });
  it('someone who may not set rules sees it and can change nothing; the factory’s own agents have no such list', async () => {
    await mount(false);
    assert.ok([...document.querySelectorAll('input')].every((i) => i.disabled));
    await act(async () => root!.unmount());
    await mount(true, { agentId: 'finley', applies: false, systems: [] });
    assert.doesNotMatch(text(), /may do at each service/);
  });
  it('nothing can be saved for a service that is not allowed yet', () => {
    const html = renderToStaticMarkup(<SystemActions agentName="Ada" label="Mail" allowed={false} actions={[list]} canEdit onSave={() => {}} />);
    assert.doesNotMatch(html, /Approve Read|Save actions/);
  });
  it('SK2 a skill’s review names each action that changes something and waits for nobody', () => {
    const a = { route: 'crm', path: '/x' };
    const html = renderToStaticMarkup(<ActionsTable actions={[{ id: 'read', method: 'GET', hold: false, ...a }, { id: 'write', method: 'POST', hold: false, ...a }, { id: 'erase', method: 'DELETE', hold: true, ...a }]} />);
    assert.match(html, /data-free-writes[^>]*>This one changes something and does not wait for a person: <span[^>]*>write</);
    assert.doesNotMatch(renderToStaticMarkup(<ActionsTable actions={[{ id: 'read', method: 'GET', hold: false, ...a }]} />), /data-free-writes/);
  });
});

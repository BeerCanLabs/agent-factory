// GAP-457 (TSK-552), d17 round 5 demos d3 and d4 (issue #1417). d3: an agent the factory keeps to one owner shows its
// owner with Change owner (pick a person, press it, done) and never a second Add, so no error is the first place the
// one-owner rule shows; after the change the header says "Owned by Sam" at once; no screen says "personal agent".
// d4: the Factory Manager's greeting, the docked tour and Get started read one setup state (`setupState`), so at
// 4 of 4 with a fix left they all name the fix; every failing check says why in plain words, with its button; a
// readiness read taken before the model test never shows the model check failing under "Passed: test-small answered.".
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act, useState } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRecord } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { ADMITTED_AGENT_ID, factoryApi, type ReadinessRead } from '../api/client.js';
import { friendlyError } from '../components/friendly-error.js';
import { ownerChoices, ownerLimit, ownersRule } from '../components/OwnersEditor.js';
import { AgentWorkbench } from './AgentWorkbench.js';
import { GetStartedPanel } from './GetStartedView.js';
import { SetupTour } from './FirstSignInTour.js';
import { ADMIN_READY_OFFER, greetingPlan } from './tour-model.js';
import { setupState } from './setup-guide-model.js';
import { factoryChecks, getStartedRows, modelRouteCheck } from './get-started-model.js';

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
  const assign = (key: string, value: unknown) => {
    try {
      (globalThis as Record<string, unknown>)[key] = value;
    } catch {
      Object.defineProperty(globalThis, key, { value, configurable: true });
    }
  };
  for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Node', 'Event', 'KeyboardEvent', 'MutationObserver', 'sessionStorage', 'localStorage'] as const) {
    assign(key, dom.window[key]);
  }
  assign('navigator', dom.window.navigator);
  assign('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

installDom();
const { createRoot } = await import('react-dom/client');

const auth = (whoami: Whoami, name: string) => ({
  user: { email: whoami.actor!.slice(5), name, roles: whoami.roles ?? [], provider: 'API key', actor: whoami.actor } as never,
  activeRole: 'admin' as const,
  setActiveRole: () => {},
  isLoading: false,
  hasRole: () => true,
  whoami,
  actAs: null,
  setActAs: () => {},
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
type Call = { method: string; url: string; body?: any };

let root: Root | undefined;
let originalFetch: typeof fetch | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  if (originalFetch) globalThis.fetch = originalFetch;
});

async function mount(node: React.ReactElement, answer: (c: Call) => Response | undefined): Promise<Call[]> {
  installDom();
  const calls: Call[] = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const c: Call = { method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    if (c.url.endsWith('/subscriptions/spend')) return json({ agents: {}, connections: {} });
    return answer(c) ?? (c.url.endsWith('/api/v1/models') ? json({ models: [] }) : json({}));
  }) as typeof fetch;
  root = createRoot(document.getElementById('root')!);
  await act(async () => root!.render(node));
  return calls;
}

async function waitFor(check: () => boolean, what: string, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
  assert.fail(`timed out waiting for ${what}`);
}

const q = (sel: string) => document.querySelector(sel);
const button = (text: string | RegExp) =>
  [...document.querySelectorAll('button')].find((b) => (typeof text === 'string' ? (b.textContent ?? '').includes(text) : text.test(b.textContent ?? ''))) as HTMLButtonElement | undefined;
function choose(el: HTMLSelectElement, value: string) {
  Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new window.Event('change', { bubbles: true }));
}

// Alex added Ada, so the factory gave him her owner grant; his sign-in still carries it after the change moves it.
const alexWho: Whoami = {
  actor: 'user:alex',
  principal: 'user:alex',
  roles: ['admin'],
  grants: [
    { role: 'admin', scope: { kind: 'fleet' } },
    { role: 'content-owner', scope: { kind: 'agent', id: 'ada' } },
  ],
  privileges: { fleet: ['agents.create', 'policy.set', 'registry.deploy', 'registry.budget.set', 'agents.owners.set', 'grants.manage'] },
} as Whoami;

// As GET /api/v1/principals answers an admin (grants-routes.ts, listPrincipals).
const people = {
  principals: [
    { id: 'user:alex', displayName: 'Alex', emails: ['alex@example.com'] },
    { id: 'user:sam', displayName: 'Sam', emails: ['sam@example.com'] },
    { id: 'user:old', displayName: 'Old', emails: ['old@example.com'], retiredAt: '2026-12-01T00:00:00.000Z' },
  ],
};

const Page: React.FC<{ start: AgentRecord }> = ({ start }) => {
  const [agents, setAgents] = useState<AgentRecord[]>([start]);
  const onRefresh = () => void factoryApi.listAgents().then(setAgents);
  const agent = agents.find((a) => a.id === start.id) ?? start;
  return (
    <AuthContext.Provider value={auth(alexWho, 'Alex')}>
      <AgentWorkbench agent={agent} agents={agents} onSelectAgent={() => {}} onRefresh={onRefresh} initialTab="owners" unreadCount={0} />
    </AuthContext.Provider>
  );
};

/** The factory's answers for Ada's owners: PUT .../owners refuses a second owner (config-store.ts handleOwners). */
function ownersFactory(kind: 'personal' | 'team', first: string[]) {
  let owners = first;
  const puts: string[][] = [];
  const record = (): AgentRecord => ({ id: 'ada', name: 'Ada', version: '1', state: 'SLEEPING', kind, activeOwnerPrincipalId: kind === 'personal' ? (owners[0] ?? null) : undefined } as AgentRecord);
  const answer = (c: Call): Response | undefined => {
    if (c.url.endsWith('/agents/ada/config')) return json({ owners });
    if (c.url.endsWith('/principals')) return json(people);
    if (c.url.endsWith('/agents/ada/owners') && c.method === 'PUT') {
      puts.push(c.body.owners);
      if (c.body.owners.length > 1) return json({ error: 'single_owner_only', message: 'personal agents have at most one content-owner (D11, S2b)' }, 409);
      owners = c.body.owners;
      return json({ owners });
    }
    if (c.url.endsWith('/registry/agents')) return json([record()]);
    return undefined;
  };
  return { answer, puts, record };
}

describe('d3: changing an owner is one step', () => {
  it('Ada shows her one owner with Change owner; Alex picks Sam, presses it, and the header says Owned by Sam', async () => {
    const f = ownersFactory('personal', ['user:alex']);
    await mount(<Page start={f.record()} />, f.answer);
    await waitFor(() => !!q('select[aria-label="New owner"]'), 'the Change owner picker');
    const text = () => document.body.textContent ?? '';

    // The rule shows before anything is tried.
    assert.match(q('[data-owners-rule]')!.textContent ?? '', /^Ada has one owner at a time\. To give Ada to someone else, use Change owner\.$/);
    assert.equal(q('[data-owner-picker]')!.getAttribute('data-owner-picker'), 'change');
    assert.equal(button(/^Add( owner)?$/), undefined, 'no second Add');
    assert.equal(button('Save owners'), undefined, 'no separate save step');
    assert.equal(q('[data-owner-row="user:alex"]')!.textContent, 'Alex');
    // The picker offers the people who are not the owner, by name; a retired person is not offered.
    const options = [...document.querySelectorAll('select[aria-label="New owner"] option')].map((o) => o.textContent);
    assert.deepEqual(options, ['Pick a person', 'Sam (sam@example.com)']);
    assert.equal(q('[data-owner-label="ada"]')!.textContent, 'Your agent');

    await act(async () => choose(q('select[aria-label="New owner"]') as HTMLSelectElement, 'user:sam'));
    await act(async () => button('Change owner')!.click());
    await waitFor(() => q('[data-owner-label="ada"]')!.textContent === 'Owned by Sam', 'the header to say Owned by Sam', 1000);
    assert.deepEqual(f.puts, [['user:sam']], 'one save, with the one new owner');
    assert.match(q('[data-owners-saved]')!.textContent ?? '', /^Sam now owns Ada\. Saved at /);
    assert.equal(q('[data-owner-row="user:sam"]')!.textContent, 'Sam');
    assert.equal(q('[data-owner-row="user:alex"]'), null);
    assert.equal(q('[role="alert"]'), null);
    assert.doesNotMatch(text(), /Couldn't save|only one owner|personal agent/i);
  });

  it('an agent with no owner offers Add owner once; with its owner set, it offers Change owner and no second Add', async () => {
    const f = ownersFactory('personal', []);
    await mount(<Page start={f.record()} />, f.answer);
    await waitFor(() => !!q('[data-owner-picker]'), 'the picker');
    assert.equal(q('[data-owner-picker]')!.getAttribute('data-owner-picker'), 'add');
    assert.match(q('[data-owner-none]')!.textContent ?? '', /Ada has no owner yet\./);
    await act(async () => choose(q('select[aria-label="Owner to add"]') as HTMLSelectElement, 'user:sam'));
    await act(async () => button('Add owner')!.click());
    await waitFor(() => q('[data-owner-picker]')?.getAttribute('data-owner-picker') === 'change', 'Change owner');
    assert.equal(button('Add owner'), undefined);
    assert.deepEqual(f.puts, [['user:sam']]);
  });

  it('a team agent adds its owner up to the limit the factory keeps (one named owner beside its lead)', async () => {
    assert.equal(ownerLimit({ kind: 'team' }), 1);
    assert.equal(ownerLimit({ kind: 'personal' }), 1);
    assert.equal(ownerLimit({}), 1);
    const f = ownersFactory('team', []);
    await mount(<Page start={f.record()} />, f.answer);
    await waitFor(() => !!q('[data-owner-picker]'), 'the picker');
    assert.match(q('[data-owners-rule]')!.textContent ?? '', /^Ada is a team agent: its team lead answers for it, and it can have one named owner at a time\./);
    assert.equal(q('[data-owner-picker]')!.getAttribute('data-owner-picker'), 'add');
    await act(async () => choose(q('select[aria-label="Owner to add"]') as HTMLSelectElement, 'user:sam'));
    await act(async () => button('Add owner')!.click());
    await waitFor(() => q('[data-owner-picker]')?.getAttribute('data-owner-picker') === 'change', 'at the limit, Change owner');
    assert.deepEqual(f.puts, [['user:sam']], 'no write ever sends a second owner');
  });

  it('with no list of people to pick from, the admin types the new owner, and Change owner still saves in one step', async () => {
    const f = ownersFactory('personal', ['user:alex']);
    await mount(<Page start={f.record()} />, (c) => (c.url.endsWith('/principals') ? json({ error: 'forbidden' }, 403) : f.answer(c)));
    await waitFor(() => !!q('[aria-label="Owner\'s email or user name"]'), 'the typed picker');
    const input = q('[aria-label="Owner\'s email or user name"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'sam');
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => button('Change owner')!.click());
    await waitFor(() => q('[data-owner-label="ada"]')!.textContent === 'Owned by Sam', 'Owned by Sam', 1000);
    assert.deepEqual(f.puts, [['user:sam']]);
  });

  it('no Owners words and no owner error say "personal agent"', () => {
    for (const s of [ownersRule({ name: 'Ada', kind: 'personal' }), ownersRule({ name: 'Ada', kind: 'team' }), ownersRule({ name: 'Ada' })]) assert.doesNotMatch(s, /personal agent/i);
    const e = friendlyError(Object.assign(new Error('single_owner_only'), { status: 409, body: { error: 'single_owner_only' } }));
    assert.equal(e.sentence, 'An agent can have only one owner at a time.');
    assert.equal(e.nextStep, 'Use Change owner on its Owners tab to give it to someone else.');
    assert.doesNotMatch(`${e.sentence} ${e.nextStep}`, /personal agent/i);
    assert.deepEqual(ownerChoices(people.principals, ['user:sam']).map((c) => c.id), ['user:alex']);
  });
});

const adminWhoami = { actor: 'user:alex', principal: 'user:alex', roles: ['admin'], privileges: { fleet: ['grants.manage', 'ledger.read'], agents: {} } } as unknown as Whoami;

const row = (id: string, label: string, status: 'green' | 'amber' | 'red', detail: string) => ({ id, label, status, detail, fix: '' });
const readiness = (rows: ReadinessRead['rows']): ReadinessRead => ({ ready: false, rows, unmet: [], notDelivered: [] });

// Round 4 after step 7: the four required steps done, the sign-in provider not live yet.
const allFour = { models: true, 'manager-model': true };
const staff = [
  { id: ADMITTED_AGENT_ID, state: 'SLEEPING' },
  { id: 'ada', state: 'SLEEPING' },
];
const signInFailing = readiness([
  row('sign_in_provider', 'Sign-in provider configured and tested', 'red', 'no sign-in provider is live (a provider goes live only after its test sign-in)'),
  row('model_route', 'Model route healthy', 'green', 'ready'),
  row('first_admin', 'First admin present', 'green', 'ready'),
]);

describe('d4: setup says done only when it is done', () => {
  it('at 4 of 4 with sign-in to fix, Get started, the greeting and the tour all say the steps are done and name the fix', () => {
    const state = setupState({ done: allFour, staff, readiness: signInFailing });
    assert.equal(state.stepsComplete, true);
    assert.equal(state.allSet, false);
    assert.deepEqual(state.fixes.map((c) => c.title), ['Sign-in provider configured and tested']);

    const page = renderToStaticMarkup(<GetStartedPanel rows={getStartedRows(allFour, staff)} readiness={signInFailing} onAct={() => {}} />);
    assert.match(page, /4 of 4 required steps done\. Still to fix: Sign-in provider configured and tested\./);
    assert.equal(state.text, '4 of 4 required steps done. Still to fix: Sign-in provider configured and tested.');

    const plan = greetingPlan({ whoami: adminWhoami, setupComplete: true, done: allFour, staff, readiness: signInFailing });
    assert.equal(plan.kind, 'admin-fix');
    assert.notEqual(plan.offer, ADMIN_READY_OFFER);
    assert.doesNotMatch(plan.offer, /is set up/);
    assert.equal(plan.offer, 'All 4 required steps are done. Still to fix: sign-in provider configured and tested. Get started has a button for it.');
    assert.equal(plan.primary, 'Show me what to fix');
    assert.deepEqual(plan.walk.map((s) => [s.title, s.screen]), [['Sign-in provider configured and tested', 'sign-in']]);
    assert.match(plan.walk[0].text, /No sign-in method is live yet\..*Set up sign-in opens the screen that does it\./);

    const tour = renderToStaticMarkup(<SetupTour done={{ ...allFour, 'hand-off': true, 'deploy-agent': true }} readiness={signInFailing} />);
    assert.match(tour, /Setup steps are done, with fixes left/);
    assert.match(tour, /Still to fix: sign-in provider configured and tested\./);
    assert.doesNotMatch(tour, /Your factory is set up/);
  });

  it('only with no step left and no check failing do both say the factory is set up', () => {
    const green = readiness(signInFailing.rows.map((r) => ({ ...r, status: 'green' as const })));
    assert.equal(setupState({ done: allFour, staff, readiness: green }).allSet, true);
    assert.match(renderToStaticMarkup(<GetStartedPanel rows={getStartedRows(allFour, staff)} readiness={green} onAct={() => {}} />), /All set\. Your factory is ready\./);
    const plan = greetingPlan({ whoami: adminWhoami, setupComplete: true, done: allFour, staff, readiness: green });
    assert.equal(plan.kind, 'admin-ready');
    assert.equal(plan.offer, ADMIN_READY_OFFER);
  });

  it('with steps left, both say what is left: the same steps and the same fixes', () => {
    const done = { models: true };
    const state = setupState({ done, staff: [], readiness: signInFailing });
    assert.equal(state.text, '1 of 4 required steps done. Left: Turn on the Factory Manager, Add your first agent and Deploy your first agent. Still to fix: Sign-in provider configured and tested.');
    const plan = greetingPlan({ whoami: adminWhoami, setupComplete: false, done, staff: [], readiness: signInFailing });
    assert.equal(plan.kind, 'admin-setup');
    assert.equal(plan.offer, '3 steps are left before your factory is ready: turn on the Factory Manager, add your first agent and deploy your first agent. Still to fix: sign-in provider configured and tested.');
    assert.equal(plan.walk[0].title, 'Sign-in provider configured and tested', 'the walk follows the list: the fix first');
  });

  it('every failing check says why in plain words, with its button; none says only "does not pass yet"', () => {
    const read = readiness([
      row('sign_in_provider', 'Sign-in provider configured and tested', 'red', 'no sign-in provider is live'),
      row('model_route', 'Model route healthy', 'red', 'last probe failed (HTTP 502)'),
      row('ledger_store', 'Ledger store reachable', 'red', 'the ledger store cannot be read'),
      row('new_check', 'Something new', 'red', 'the widget probe is not admitted'),
    ]);
    const { checks } = factoryChecks(read, { modelStepDone: true });
    assert.equal(checks.length, 4);
    for (const c of checks) {
      assert.equal(c.ok, false);
      assert.ok(c.text && c.text.length > 20, `${c.id} says why`);
      assert.doesNotMatch(c.text!, /does not pass yet|probe|admitted|ledger/i, c.id);
      assert.ok(c.action?.label, `${c.id} has a button`);
    }
    const model = checks.find((c) => c.id === 'model_route')!;
    assert.equal(model.title, 'The default model answers a test call');
    assert.equal(model.text, 'The last test call of the default model failed (HTTP 502). Check its provider on AI models, then run the test call again.');
    assert.deepEqual(model.action, { label: 'Run a test call', target: { kind: 'do', step: 'test-model' } });
    assert.equal(checks.find((c) => c.id === 'new_check')!.text, 'The factory says: the widget test call is not turned on. Problems shows what to do.');
    // Each reason the factory gives for the model check (readiness.ts modelRouteRow) has its own plain words and button.
    assert.equal(modelRouteCheck('not tested: no default model').action.label, 'Open AI models');
    assert.equal(modelRouteCheck('not tested').text, 'The default model has not had a test call yet.');
    assert.match(modelRouteCheck('stale: the last successful probe is older than seven days').text, /more than 7 days old/);
  });

  it('the model check is the model step: while the step is open its row says why, and there is no second row for it', () => {
    const read = readiness([row('model_route', 'Model route healthy', 'red', 'not tested: no default model')]);
    assert.deepEqual(factoryChecks(read).checks, []);
    const html = renderToStaticMarkup(<GetStartedPanel rows={getStartedRows({})} readiness={read} onAct={() => {}} />);
    assert.doesNotMatch(html, /data-check="model_route"/);
    assert.match(html, /0 of 4 required steps done\. Left: Connect an AI model/);
  });

  it('a readiness read taken before the test call never shows the model check failing under "Passed: test-small answered."', () => {
    // Round 4: the test call passed, the guide read the new record, and the checks were still the read from before it.
    const before = readiness([row('model_route', 'Model route healthy', 'red', 'not tested'), row('sign_in_provider', 'Sign-in provider configured and tested', 'green', 'ready')]);
    const rows = getStartedRows({ models: true }, [], 'has_default', { state: { status: 'passed', locked: false, message: '', probe: { model: 'test-small', at: new Date().toISOString(), ok: true, code: 200 } } });
    const html = renderToStaticMarkup(<GetStartedPanel rows={rows} readiness={before} modelTest="passed" onAct={() => {}} />);
    assert.match(html, /Passed: test-small answered\./);
    assert.doesNotMatch(html, /data-check="model_route" data-ok="false"/);
    assert.doesNotMatch(html, /Still to fix/);
    assert.equal(setupState({ done: { models: true }, readiness: before, modelTest: 'passed' }).fixes.length, 0);
  });
});

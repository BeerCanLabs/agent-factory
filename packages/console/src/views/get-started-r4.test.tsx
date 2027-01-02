// GAP-454 (d17 round 4 fix map, slice 2, demos d3 and d4, issue #1413): Get started finishes clean and the guide speaks
// once. Every check Get started names has its own button where it is named; the AI models table on Get started shows
// the new default without leaving the page; the greeting and the tour's lines are in the page once; Not now keeps the
// tour closed for the session until the person opens it; Owners shows only on its own tab, in plain words. Driven
// through the real components (and the whole console for Not now) with a fetch stub standing in for the factory.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { ADMITTED_AGENT_ID, type ReadinessRead } from '../api/client.js';
import type { AgentRecord } from '../api/types.js';
import { GetStartedPanel, GetStartedView } from './GetStartedView.js';
import { failingCheckRows, factoryChecks, getStartedProgress, getStartedRows, type GetStartedTarget } from './get-started-model.js';
import { GREETING_HELLO, TOUR_CLOSED_KEY, rememberTourClosed, setupTourDue, tourClosedThisSession } from './tour-model.js';
import { ManagerGreeting } from './ManagerGreeting.js';
import { SetupTour } from './FirstSignInTour.js';
import { AgentWorkbench } from './AgentWorkbench.js';
import { OwnersEditor, ownersRule } from '../components/OwnersEditor.js';

let dom: JSDOM | undefined;
function installDom() {
  dom?.window.close();
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
  const assign = (key: string, value: unknown) => {
    try {
      (globalThis as Record<string, unknown>)[key] = value;
    } catch {
      Object.defineProperty(globalThis, key, { value, configurable: true });
    }
  };
  for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'MutationObserver', 'sessionStorage', 'localStorage'] as const) {
    assign(key, dom.window[key]);
  }
  assign('navigator', dom.window.navigator);
  assign('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  Object.defineProperty(dom.window.document, 'visibilityState', { value: 'visible', configurable: true });
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
}

installDom();
const { createRoot } = await import('react-dom/client');
const { App } = await import('../App.js');

const alex: Whoami = {
  actor: 'user:alex@example.com',
  roles: ['admin'],
  privileges: { fleet: ['models.manage', 'agents.create', 'policy.set', 'registry.deploy', 'registry.budget.set', 'agents.owners.set'] },
};
const auth = {
  user: { email: 'alex@example.com', name: 'Alex', roles: ['admin'], provider: 'test', actor: alex.actor } as never,
  activeRole: 'admin' as const,
  setActiveRole: () => {},
  isLoading: false,
  hasRole: () => true,
  whoami: alex,
  actAs: null,
  setActAs: () => {},
};
const asAlex = (node: React.ReactElement) => <AuthContext.Provider value={auth}>{node}</AuthContext.Provider>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
type Call = { method: string; url: string; body?: any };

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
const settle = (ms = 60) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const q = (sel: string) => document.querySelector(sel);
const count = (hay: string, needle: string) => hay.split(needle).length - 1;

let root: Root | undefined;
let originalFetch: typeof fetch | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  if (originalFetch) globalThis.fetch = originalFetch;
  originalFetch = undefined;
});

function stubFetch(answer: (c: Call, path: string) => Response | undefined): Call[] {
  const calls: Call[] = [];
  originalFetch = originalFetch ?? globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const c: Call = { method: (init?.method ?? 'GET').toUpperCase(), url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    const path = new URL(c.url, 'http://console.test').pathname;
    return answer(c, path) ?? json({});
  }) as typeof fetch;
  return calls;
}

async function mount(node: React.ReactElement) {
  root = createRoot(document.getElementById('root')!);
  await act(async () => root!.render(node));
  await settle();
}

const at = '2026-12-24T00:00:00.000Z';
const testSmall = { name: 'test-small', provider: 'test', admittedAt: at, price: { inputPerMTok: 0.15, outputPerMTok: 0.6 } };
const MANAGER = { id: ADMITTED_AGENT_ID, state: 'SLEEPING' };
const ALL_FOUR = { models: true, 'manager-model': true };
const STAFF = [MANAGER, { id: 'ada', state: 'SLEEPING' }];
const signInFailing: ReadinessRead = {
  ready: false,
  rows: [
    { id: 'sign_in_provider', label: 'Sign-in provider configured and tested', status: 'red', detail: 'x', fix: 'x' },
    { id: 'first_admin', label: 'First admin', status: 'green', detail: 'ok', fix: '' },
  ],
  unmet: [],
  notDelivered: [],
};

describe('d3: Get started finishes clean', () => {
  it('at 4 of 4, the failing sign-in check is a row of the list with its own button, where the progress line names it', () => {
    const rows = getStartedRows(ALL_FOUR, STAFF);
    assert.equal(getStartedProgress(rows).doneCount, 4);
    const html = renderToStaticMarkup(<GetStartedPanel rows={rows} readiness={signInFailing} onAct={() => {}} />);
    assert.match(html, /4 of 4 required steps done\. Still to fix: Sign-in provider configured and tested\./);
    // The row comes first, says "To fix", what is wrong, and has the Set up sign-in button beside it.
    const list = /data-testid="get-started-rows">(.*?)<\/ol>/s.exec(html)![1];
    assert.ok(list.indexOf('data-row="fix-sign_in_provider"') < list.indexOf('data-row="models"'), 'the fix is the first row');
    const row = /<li[^>]*data-row="fix-sign_in_provider".*?<\/li>/s.exec(list)![0];
    assert.match(row, /To fix ·/);
    assert.match(row, /Sign-in provider configured and tested/);
    assert.match(row, /No sign-in method is live yet\./);
    assert.match(row, /<button[^>]*data-row-action="fix-sign_in_provider"[^>]*>Set up sign-in<\/button>/);
    // A passing check is not a row, and the fixed four required steps still count four.
    assert.doesNotMatch(list, /data-row="fix-first_admin"/);
    assert.equal(getStartedProgress([...failingCheckRows(factoryChecks(signInFailing).checks), ...rows]).total, 4);
  });

  it('every check Get started names has a button beside it', () => {
    const many: ReadinessRead = {
      ...signInFailing,
      rows: [
        ...signInFailing.rows,
        { id: 'ledger_store', label: 'Ledger store reachable', status: 'red', detail: 'x', fix: '' },
        { id: 'something_new', label: 'Something new', status: 'amber', detail: 'x', fix: '' },
      ],
    };
    installDom();
    const acted: GetStartedTarget[] = [];
    const host = document.getElementById('root')!;
    host.innerHTML = renderToStaticMarkup(<GetStartedPanel rows={getStartedRows(ALL_FOUR, STAFF)} readiness={many} onAct={(t) => acted.push(t)} />);
    const progress = q('[data-testid="get-started-progress"]')!.textContent ?? '';
    const named = factoryChecks(many).checks.filter((c) => !c.ok).map((c) => c.title);
    assert.equal(named.length, 3);
    for (const title of named) {
      assert.ok(progress.includes(title), `the progress line names ${title}`);
      const li = [...document.querySelectorAll('[data-testid="get-started-rows"] li')].find((l) => (l.textContent ?? '').includes(title));
      assert.ok(li, `a row names ${title}`);
      assert.ok(li!.querySelector('button[data-row-action]'), `${title} has its own button in its row`);
    }
  });

  it('the button beside the check opens the screen that fixes it, on the live page', async () => {
    installDom();
    stubFetch((c, path) => {
      if (path.endsWith('/models/probe')) return json({ model: 'test-small', probe: { model: 'test-small', at: new Date().toISOString(), ok: true, code: 200 } });
      if (path.endsWith('/models')) return json({ models: [testSmall], staged: [], default: 'test-small', templates: {} });
      if (path.endsWith('/first-run/steps')) return json({ steps: ALL_FOUR, next: null, nextLabel: null });
      if (path.endsWith('/readiness')) return json(signInFailing);
      if (path.endsWith('/registry/subagents')) return json([]);
      return undefined;
    });
    const went: unknown[] = [];
    await mount(asAlex(<GetStartedView agents={STAFF} onGo={(t) => went.push(t)} guide={{}} />));
    await waitFor(() => q('[data-row-action="fix-sign_in_provider"]') !== null, 'the sign-in fix row');
    await act(async () => (q('[data-row-action="fix-sign_in_provider"]') as HTMLButtonElement).click());
    assert.deepEqual(went, [{ kind: 'screen', screen: 'security', tab: 'sign-in' }]);
  });

  it('after the test call passes, the models table on Get started shows Default: test-small without leaving the page', async () => {
    installDom();
    const f = { default: null as string | null, probe: null as null | { model: string; at: string; ok: boolean; code: number }, steps: {} as Record<string, boolean> };
    stubFetch((c, path) => {
      if (path.endsWith('/models/default') && c.method === 'PUT') {
        f.default = c.body.model;
        return json({ ok: true, default: c.body.model });
      }
      if (path.endsWith('/models/probe') && c.method === 'POST') {
        f.probe = { model: c.body.model, at: new Date().toISOString(), ok: true, code: 200 };
        f.steps = { models: true };
        return json({ ok: true });
      }
      if (path.endsWith('/models/probe')) return json({ model: f.default, probe: f.probe });
      if (path.endsWith('/models') && c.method === 'GET') return json({ models: [testSmall], staged: [], default: f.default ?? '', templates: {} });
      if (path.endsWith('/first-run/steps')) return json({ steps: f.steps, next: null, nextLabel: null });
      if (path.endsWith('/readiness')) return json({ ready: false, rows: [], unmet: [], notDelivered: [] });
      if (path.endsWith('/registry/subagents')) return json([]);
      return undefined;
    });
    await mount(asAlex(<GetStartedView agents={[]} onGo={() => {}} guide={{}} />));
    const table = () => q('[data-testid="default-model"]')?.textContent ?? '';
    await waitFor(() => (q('[data-row-action="models"]')?.textContent ?? '') === 'Use test-small and test it', 'the model step');
    await waitFor(() => /none set/.test(table()), 'the table before: no default');
    await act(async () => (q('[data-row-action="models"]') as HTMLButtonElement).click());
    await waitFor(() => q('[data-row-note="models"]')?.textContent === 'Passed: test-small answered.', 'the passed test');
    await waitFor(() => /test-small/.test(table()), 'the table to show the new default');
    assert.doesNotMatch(table(), /none set/);
  });
});

describe('d4: the guide speaks once', () => {
  const pageText = (el: Element | null) => el?.textContent ?? '';

  it('the Factory Manager greeting is in the page once', async () => {
    installDom();
    await mount(asAlex(<ManagerGreeting whoami={alex} reducedMotion done={{}} staff={[]} />));
    const text = pageText(q('[data-testid="manager-greeting"]'));
    assert.equal(count(text, GREETING_HELLO), 1, 'the hello once');
    assert.equal(count(text, '4 steps are left before your factory is ready'), 1, 'the offer once');
    // The typed copy is drawn, not text: the words live once, in the live region.
    assert.equal(q('[data-testid="greeting-offer"]')!.textContent, '');
    assert.match(q('[data-testid="greeting-offer"]')!.getAttribute('data-typed') ?? '', /4 steps are left/);
    assert.match(q('[data-testid="greeting-speech"]')!.textContent ?? '', /4 steps are left/);
  });

  it('a walk step of the greeting is in the page once', async () => {
    installDom();
    await mount(asAlex(<ManagerGreeting whoami={alex} reducedMotion done={{}} staff={[]} initialPhase="walk" />));
    const text = pageText(q('[data-testid="manager-greeting"]'));
    const title = q('[data-testid="greeting-step-title"]')!.textContent ?? '';
    const spoken = q('[data-testid="greeting-speech"]')!.textContent ?? '';
    assert.ok(title.length > 0 && spoken.length > 0);
    assert.equal(count(text, title), 1, 'the step title once');
    assert.equal(count(text, spoken), 1, 'the step text once');
  });

  it("the tour's progress line is in the page once", async () => {
    installDom();
    await mount(asAlex(<SetupTour reducedMotion done={{ models: true, 'manager-model': true }} />));
    const text = pageText(q('[data-testid="setup-tour"]'));
    assert.match(text, /2 of 4 required done/);
    assert.equal(count(text, '2 of 4 required done'), 1);
  });

  it('Not now keeps the tour closed for the session, until the person opens it', () => {
    const store = new Map<string, string>();
    const s = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    const due = (closed: boolean, reopened = false) => setupTourDue({ managerAdmitted: true, admitDone: false, seen: false, reopened, closed });
    assert.equal(tourClosedThisSession(s), false);
    assert.equal(due(tourClosedThisSession(s)), true, 'unseen and the Factory Manager is on: due');
    rememberTourClosed(true, s);
    assert.equal(store.get(TOUR_CLOSED_KEY), '1');
    assert.equal(due(tourClosedThisSession(s)), false, 'closed for the session');
    rememberTourClosed(false, s);
    assert.equal(due(tourClosedThisSession(s), true), true, 'opened again by the person');
  });

  it('in the whole console: after Not now on the greeting the tour does not open by itself, even after a reload; Tour opens it', async () => {
    installDom();
    // The factory keeps the person's tour flags: what the console marks seen stays seen after a reload.
    const flags = { welcome: false, setup: false };
    const manager = { id: ADMITTED_AGENT_ID, name: 'Factory Manager', version: '1', state: 'SLEEPING', model: 'test-small', houseStaff: true, budgetExempt: true };
    stubFetch((c, path) => {
      if (c.url === '/api/auth/me') return json({ user: { email: 'alex@example.com', name: 'Alex', actor: alex.actor, roles: alex.roles, provider: 'test' }, whoami: alex });
      if (path === '/api/v1/registry/agents') return json([manager]);
      if (path === '/api/v1/approvals') return json({ approvals: [] });
      if (path === '/api/v1/models') return json({ models: [testSmall], staged: [], default: 'test-small', templates: {} });
      if (path === '/api/v1/me/unread') return json({ total: 0, byAgent: {} });
      if (path === '/api/v1/me/tour' && c.method === 'PUT') return json(Object.assign(flags, c.body));
      if (path === '/api/v1/me/tour') return json({ ...flags });
      if (path === '/api/v1/first-run/steps') return json({ steps: { models: true, 'manager-model': true }, next: null, nextLabel: null });
      if (path === '/api/v1/keymaster/outstanding') return json({ agents: [] });
      if (path === '/api/v1/readiness') return json({ ready: false, rows: [], unmet: [], notDelivered: [] });
      if (/\/replies$/.test(path)) return json({ replies: [], cursor: 0 });
      if (path.startsWith('/api/v1/')) return json({});
      return json({});
    });
    await mount(<App />);
    await waitFor(() => q('[data-testid="greeting-later"]') !== null, 'the greeting');
    assert.equal(q('[data-testid="setup-tour"]'), null, 'the tour waits behind the greeting');
    await act(async () => (q('[data-testid="greeting-later"]') as HTMLButtonElement).click());
    await settle(300);
    assert.equal(q('[data-testid="manager-greeting"]'), null, 'the greeting closed');
    assert.equal(q('[data-testid="setup-tour"]'), null, 'the tour did not open by itself');
    assert.equal(sessionStorage.getItem(TOUR_CLOSED_KEY), '1');

    // A reload in the same session: the factory still says the tour is unseen, and it stays closed.
    act(() => root?.unmount());
    await mount(<App />);
    await settle(300);
    assert.deepEqual(flags, { welcome: true, setup: false }, 'the greeting is seen; the tour itself was never seen');
    assert.equal(q('[data-testid="manager-greeting"]'), null);
    assert.equal(q('[data-testid="setup-tour"]'), null, 'still closed after a reload');

    // The person opens it.
    await waitFor(() => q('[data-testid="reopen-tour"]') !== null, 'the Tour button');
    await act(async () => (q('[data-testid="reopen-tour"]') as HTMLButtonElement).click());
    await waitFor(() => q('[data-testid="setup-tour"]') !== null, 'the tour, opened by Alex');
    assert.equal(sessionStorage.getItem(TOUR_CLOSED_KEY), null);
  });

  const ada: AgentRecord = { id: 'ada', name: 'Ada', version: '1', state: 'SLEEPING', model: 'test-small', kind: 'personal', owners: ['user:sam@example.com'], createdFrom: 'configuration' } as AgentRecord;
  const ownersFactory = () =>
    stubFetch((c, path) => {
      if (path.endsWith('/agents/ada/owners')) return json({ owners: ['user:sam@example.com'] });
      if (path.endsWith('/agents/ada/policy')) return json({ routes: [], budgetUsd: { perDay: 5 } });
      if (path.endsWith('/subscriptions/spend')) return json({ agents: {}, connections: {} });
      if (path.endsWith('/api/v1/models')) return json({ models: [] });
      return undefined;
    });

  it('the Owners block shows only on the Owners tab, not under the Rules tab', async () => {
    installDom();
    ownersFactory();
    await mount(asAlex(<AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="policy" unreadCount={0} />));
    await waitFor(() => [...document.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('Save rules')), 'the Rules tab');
    await settle(100);
    assert.equal(q('[aria-label="Owner\'s email or user name"]'), null, 'no owner editor on Rules');
    assert.equal(q('[data-owners-rule]'), null);
    assert.ok(![...document.querySelectorAll('h4')].some((h) => h.textContent === 'Owners'), 'no Owners card on Rules');

    await act(async () => (q('[role="tab"][data-tab="owners"]') as HTMLElement).click());
    await waitFor(() => q('[data-owners-rule]') !== null, 'the Owners tab');
    assert.equal(document.querySelectorAll('[data-owners-rule]').length, 1, 'one Owners block');
  });

  it('the owner wording says plainly whether this agent has one owner or several', async () => {
    // GAP-457 (#1417): the factory allows one owner at a time for every agent, so the words say Change owner.
    assert.equal(ownersRule({ name: 'Ada', kind: 'personal' }), 'Ada has one owner at a time. To give Ada to someone else, use Change owner.');
    assert.equal(ownersRule({ name: 'Ada' }), 'Ada has one owner at a time. To give Ada to someone else, use Change owner.');
    assert.match(ownersRule({ name: 'Desk', kind: 'team' }), /^Desk is a team agent: its team lead answers for it, and it can have one named owner at a time\./);
    installDom();
    ownersFactory();
    await mount(asAlex(<OwnersEditor agent={ada} canEdit />));
    await waitFor(() => q('[data-owners-rule]') !== null, 'the owner wording');
    const text = document.body.textContent ?? '';
    assert.match(text, /Ada has one owner at a time\./);
    assert.doesNotMatch(text, /A personal agent has one owner/);
  });
});

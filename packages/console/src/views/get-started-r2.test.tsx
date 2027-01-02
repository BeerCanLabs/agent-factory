// GAP-444 (d17 round 2, slice 2 "Get started without traps", demos d3 and d4): the model row does the part that is
// missing and shows its test result, no pop-up reopens or blocks the page, any built agent completes the first-agent
// step, and Get started's checks read in the readiness screen's plain words. Driven through the real components with a
// fetch stub standing in for the factory.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { offences } from '@beercanlabs/factory-conformance/plain-language';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { ADMITTED_AGENT_ID, type ReadinessRead } from '../api/client.js';
import { GetStartedPanel, GetStartedView } from './GetStartedView.js';
import { ExecutiveOfficeView } from './ExecutiveOfficeView.js';
import { defaultCandidate, factoryChecks, getStartedProgress, getStartedRows, modelKind, modelNote, ALL_SET } from './get-started-model.js';
import { readinessPage } from './readiness-model.js';
import { SCREEN_NAMES, SCREEN_SECTIONS } from '../copy/screen-names.js';
import { screens, sidebar, adminWhoami } from '../copy/screen-renders.js';

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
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
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

installDom();
const { createRoot } = await import('react-dom/client');

const alex: Whoami = { actor: 'user:alex', roles: ['admin'], privileges: { fleet: ['models.manage', 'agents.create'] } };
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
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 60))));

const rowButton = (id: string) => document.querySelector(`[data-row-action="${id}"]`) as HTMLButtonElement | null;
const buttonText = (text: string) => [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === text) as HTMLButtonElement | undefined;
const modal = () => document.querySelector('[data-testid="onboard-modal"]');

let root: Root | undefined;
let originalFetch: typeof fetch | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  if (originalFetch) globalThis.fetch = originalFetch;
});

/** The factory a stub answers for. Each test changes it as the real factory would after a call. */
interface Factory {
  models: Array<{ name: string; provider: string; scope?: string; admittedAt: string }>;
  default: string | null;
  probe: { model: string; at: string; ok: boolean; code: number } | null;
  steps: Record<string, boolean>;
}

async function mountGetStarted(f: Factory, onGo: (t: unknown) => void = () => {}): Promise<Call[]> {
  installDom();
  const calls: Call[] = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const c: Call = { method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    const path = new URL(c.url, 'http://console.test').pathname;
    if (path.endsWith('/models') && c.method === 'GET') return json({ models: f.models, staged: [], default: f.default ?? '', templates: {} });
    if (path.endsWith('/models/default') && c.method === 'PUT') {
      f.default = c.body.model;
      return json({ ok: true, default: c.body.model });
    }
    if (path.endsWith('/models/probe') && c.method === 'POST') {
      f.probe = { model: c.body.model, at: new Date().toISOString(), ok: true, code: 200 };
      f.steps = { ...f.steps, models: true };
      return json({ ok: true });
    }
    if (path.endsWith('/models/probe')) return json({ model: f.default, probe: f.probe });
    if (path.endsWith('/first-run/steps')) return json({ steps: f.steps, next: null, nextLabel: null });
    if (path.endsWith('/registry/subagents')) return json([]);
    if (path.endsWith('/readiness')) return json({ ready: false, rows: [], unmet: [], notDelivered: [] });
    return json({});
  }) as typeof fetch;
  root = createRoot(document.getElementById('root')!);
  await act(async () =>
    root!.render(
      <AuthContext.Provider value={auth}>
        <GetStartedView agents={[]} onGo={onGo as never} guide={{}} />
      </AuthContext.Provider>,
    ),
  );
  await settle();
  return calls;
}

const testSmall = { name: 'test-small', provider: 'test', admittedAt: '2026-12-24T00:00:00.000Z' };

describe('d3: the model step does what is missing', () => {
  it('the button opens the provider window only when no model exists; otherwise it sets the default and tests, here', () => {
    assert.equal(modelKind(null, []), 'no_model');
    assert.equal(modelKind(null, null), 'no_model');
    assert.equal(modelKind(null, [testSmall]), 'no_default');
    assert.equal(modelKind('test-small', [testSmall]), 'has_default');
    assert.equal(defaultCandidate([{ name: 'mine', scope: 'personal' }, testSmall]), 'test-small', 'a person’s plan model is never offered as the factory default');
    const models = (kind: 'no_model' | 'no_default' | 'has_default') => getStartedRows({}, [], kind, { candidate: 'test-small' }).find((r) => r.id === 'models')!.action;
    assert.deepEqual(models('no_model'), { label: 'Connect a model', target: { kind: 'do', step: 'connect-model' } });
    assert.deepEqual(models('no_default'), { label: 'Use test-small and test it', target: { kind: 'do', step: 'default-and-test' } });
    assert.deepEqual(models('has_default'), { label: 'Run a test call', target: { kind: 'do', step: 'test-model' } });
  });

  it('with test-small listed and no default, the row makes it the default, runs the test call, and reads "Passed: test-small answered." with no pop-up', async () => {
    const f: Factory = { models: [testSmall], default: null, probe: null, steps: {} };
    const calls = await mountGetStarted(f);
    await waitFor(() => (rowButton('models')?.textContent ?? '') === 'Use test-small and test it', 'the set-default offer');
    await act(async () => rowButton('models')!.click());
    await waitFor(() => document.querySelector('[data-row-note="models"]')?.textContent === 'Passed: test-small answered.', 'the test result in the row');
    const put = calls.findIndex((c) => c.method === 'PUT' && c.url.endsWith('/models/default'));
    const probe = calls.findIndex((c) => c.method === 'POST' && c.url.endsWith('/models/probe'));
    assert.ok(put >= 0 && probe > put, 'the default is set first, then the test call runs');
    assert.deepEqual(calls[put].body, { model: 'test-small' });
    assert.deepEqual(calls[probe].body, { model: 'test-small', kind: 'json' });
    assert.equal(modal(), null, 'the provider window never opened');
    assert.equal(document.querySelector('[data-row="models"]')?.getAttribute('data-done'), 'true');
  });

  it('a failed test call says so in the row', () => {
    const note = modelNote({ status: 'failed', locked: true, message: '', probe: { model: 'test-small', at: '2026-12-24T00:00:00.000Z', ok: false, code: 502 } });
    assert.equal(note, 'Failed: test-small did not answer (HTTP 502). Check its provider on AI models, then test again.');
    const html = renderToStaticMarkup(<GetStartedPanel rows={getStartedRows({}, [], 'has_default', { state: { status: 'failed', locked: true, message: '', probe: { model: 'test-small', at: 'x', ok: false, code: 502 } } })} onAct={() => {}} />);
    assert.match(html, /data-row-note="models">Failed: test-small did not answer/);
  });

  it('after the provider window closes, a button behind it works; Details on the model step never reopens it', async () => {
    let went: unknown = null;
    const f: Factory = { models: [], default: null, probe: null, steps: {} };
    await mountGetStarted(f, (t) => (went = t));
    await waitFor(() => (rowButton('models')?.textContent ?? '') === 'Connect a model', 'the connect offer');
    assert.equal(modal(), null, 'Get started does not open the window by itself');
    await act(async () => rowButton('models')!.click());
    await waitFor(() => modal() !== null, 'the provider window');
    const modelsDisclosure = document.querySelector('[data-testid="get-started-models"]') as HTMLDetailsElement | null;
    assert.ok(modelsDisclosure, 'the models disclosure is on Get started');
    assert.equal(modelsDisclosure!.open, true, 'Connect a model opens the disclosure so the window can show');
    assert.equal(modal()!.getAttribute('role'), 'dialog');
    assert.equal(modal()!.getAttribute('aria-modal'), 'true');
    await act(async () => buttonText('Cancel')!.click());
    assert.equal(modal(), null, 'closed, it leaves nothing over the page');
    await act(async () => rowButton('channels')!.click());
    assert.deepEqual(went, { kind: 'screen', screen: 'channels' }, 'the button behind it works');

    // Escape closes it too.
    await act(async () => rowButton('models')!.click());
    await waitFor(() => modal() !== null, 'the provider window again');
    await act(async () => void modal()!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    assert.equal(modal(), null, 'Escape closes it');

    // Closing the models list after Cancel must not trap the next Connect a model click.
    const modelsAgain = document.querySelector('[data-testid="get-started-models"]') as HTMLDetailsElement;
    await act(async () => {
      modelsAgain.open = false;
      modelsAgain.dispatchEvent(new window.Event('toggle'));
    });
    assert.equal(modelsAgain.open, false, 'the person closed AI models');
    await act(async () => rowButton('models')!.click());
    await waitFor(() => modal() !== null, 'the provider window after the list was closed');
    assert.equal((document.querySelector('[data-testid="get-started-models"]') as HTMLDetailsElement).open, true, 'Connect a model reopens the disclosure');
    await act(async () => buttonText('Cancel')!.click());
    assert.equal(modal(), null, 'Cancel closes the reopened window');

    // The admin adds test-small elsewhere and the factory reports it; the row now runs the test call in place.
    f.models = [testSmall];
    f.default = 'test-small';
    await act(async () => (document.querySelector('[title="Refresh models"]') as HTMLButtonElement).click());
    await waitFor(() => (rowButton('models')?.textContent ?? '') === 'Run a test call', 'the test offer');
    await act(async () => rowButton('models')!.click());
    await waitFor(() => document.querySelector('[data-row-note="models"]')?.textContent === 'Passed: test-small answered.', 'the passed model step');
    // GAP-449: there is no second step list (and so no Details) to reopen the window from.
    assert.equal(document.querySelector('[data-step]'), null);
    await settle();
    assert.equal(modal(), null, 'nothing reopens the provider window');
  });

  it('the models screen itself still opens the window for an empty factory', async () => {
    installDom();
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => (String(input).endsWith('/models') ? json({ models: [], staged: [], default: '', templates: {} }) : String(input).endsWith('/registry/subagents') ? json([]) : json({}))) as typeof fetch;
    root = createRoot(document.getElementById('root')!);
    await act(async () => root!.render(<AuthContext.Provider value={auth}><ExecutiveOfficeView /></AuthContext.Provider>));
    await waitFor(() => modal() !== null, 'the window on an empty models screen');
  });
});

describe('d4: setup counts any agent, in plain words', () => {
  const STAFF = [{ id: ADMITTED_AGENT_ID, state: 'SLEEPING' }];
  const passed = { models: true, 'manager-model': true };

  it('Ada added by hand completes "Add your first agent"; GAP-449: the Agent Builder is optional throughout', () => {
    const before = getStartedRows(passed, STAFF);
    assert.equal(before.find((r) => r.id === 'hand-off')!.title, 'Add your first agent');
    assert.equal(before.find((r) => r.id === 'hand-off')!.done, false);
    assert.equal(before.find((r) => r.id === 'agent-builder')!.optional, true, 'GAP-449: optional from the start');
    assert.equal(getStartedProgress(before).text, '2 of 4 required steps done. Left: Add your first agent and Deploy your first agent.');
    // Without the Agent Builder, the first agent is added on the Agents page; nothing has to be turned on first.
    // GAP-458 (d5): Add an agent opens the form on Agents with the first click.
    assert.deepEqual(before.find((r) => r.id === 'hand-off')!.action, { label: 'Add an agent', target: { kind: 'screen', screen: 'fleet', open: 'add-agent' } });
    assert.equal(before.find((r) => r.id === 'hand-off')!.waitFor, undefined);

    // The factory read need not say so: any built agent completes the step.
    const after = getStartedRows(passed, [...STAFF, { id: 'ada', state: 'SLEEPING' }]);
    const handOff = after.find((r) => r.id === 'hand-off')!;
    assert.equal(handOff.done, true);
    assert.equal(handOff.doneLabel, 'Done');
    assert.deepEqual(handOff.action, { label: 'Open Agents', target: { kind: 'screen', screen: 'fleet' } }, 'not "Build another" with the Agent Builder');
    const builder = after.find((r) => r.id === 'agent-builder')!;
    assert.equal(builder.optional, true, 'GAP-449: still optional, so required steps do not change once setup starts');
    assert.equal(builder.lead, 'Optional');
    assert.equal(after.find((r) => r.id === 'deploy-agent')!.done, true, 'Ada is deployed (ready)');
    const progress = getStartedProgress(after);
    assert.equal(progress.allSet, true);
    assert.equal(progress.text, ALL_SET);
    assert.equal(after.filter((r) => !r.optional).length, 4, 'the same four required steps');
    const html = renderToStaticMarkup(<GetStartedPanel rows={after} onAct={() => {}} />);
    assert.match(html, /Add your first agent/);
    assert.doesNotMatch(html, /with the Agent Builder|Build another/);
  });

  it("Get started's checks read the readiness screen's plain words, never the factory's labels", () => {
    const read: ReadinessRead = {
      ready: false,
      rows: [
        { id: 'model_route', label: 'Model route healthy', status: 'amber', detail: 'stale', fix: 'POST /api/v1/models/probe' },
        { id: 'sign_in_provider', label: 'Sign-in provider configured and tested', status: 'green', detail: 'ok', fix: '' },
        { id: 'ledger_store', label: 'Ledger store reachable', status: 'red', detail: 'x', fix: '' },
      ],
      unmet: [],
      notDelivered: [
        { id: 'egress_hosts', label: 'Egress hosts allowed', status: 'not delivered', waitsFor: '#1124' },
        { id: 'front_door', label: 'Front-door certificate and source ranges', status: 'not delivered', waitsFor: '#1060' },
      ],
    };
    // GAP-457: once the model step is done, its check is listed (before, the step's own row names it).
    const { checks, notChecked } = factoryChecks(read, { modelStepDone: true });
    assert.deepEqual(checks.map((c) => c.title), ['The default model answers a test call', 'Sign-in provider configured and tested', 'Activity log can be read']);
    assert.deepEqual(notChecked, ['Allowed outside websites', 'Secure web address and allowed networks']);
    // The same words as the readiness screen.
    const page = readinessPage(read);
    for (const line of [...page.unmet, ...page.notDelivered]) assert.ok([...checks.map((c) => c.title), ...notChecked].includes(line.label), line.label);
    const html = renderToStaticMarkup(<GetStartedPanel rows={getStartedRows({ models: true })} readiness={read} onAct={() => {}} />);
    assert.match(html, /The default model answers a test call/);
    assert.match(html, /Allowed outside websites: not on this list of checks yet, so check it yourself\./);
    assert.doesNotMatch(html, /Model route healthy|Egress hosts|Front-door certificate|source ranges/);
  });

  it('the plain-language guard renders Get started with real check rows', () => {
    const html = screens['get-started']();
    assert.match(html, /data-check="model_route"/, 'the guard sees the check rows');
    assert.match(html, /The default model answers a test call/);
    assert.match(html, /Allowed outside websites/);
    assert.match(html, /Passed: test-small answered\./);
    assert.deepEqual(offences('screen get-started', html), []);
  });

  it('the menu heading and the Get started item no longer share their words', () => {
    assert.equal(SCREEN_NAMES['get-started'].section, 'Setup');
    assert.equal(SCREEN_NAMES['get-started'].label, 'Get started');
    assert.ok(!(SCREEN_SECTIONS as readonly string[]).includes('Get started'));
    const menu = sidebar(adminWhoami);
    assert.match(menu, />Setup</);
    assert.equal([...menu.matchAll(/>Get started</g)].length, 1, 'Get started appears once, as the item');
  });
});

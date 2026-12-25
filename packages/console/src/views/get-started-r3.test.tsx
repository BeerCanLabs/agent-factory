// GAP-449 (d17 round 3, slice 1 "Get started, one honest list", demos d1 and d2, issue #1406): Get started shows one
// list of steps with the tour's names, a fixed set of required steps, "All set" only when no factory check fails, a
// step for deploying the first agent, and a model step that picks the cheapest model and lets the person choose
// another. Driven through the real components with a fetch stub standing in for the factory.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { ADMITTED_AGENT_ID, type ReadinessRead } from '../api/client.js';
import { GetStartedPanel, GetStartedView } from './GetStartedView.js';
import { ALL_SET, SETUP_REQUIRED_IDS, defaultCandidate, getStartedProgress, getStartedRows, modelChoices, setupDone } from './get-started-model.js';
import { GREETING_WALK_STEPS, SETUP_NEXT_STEPS, greetingPlan, greetingWalkSteps } from './tour-model.js';
import { requiredSetupComplete } from './setup-guide-model.js';
import { SetupTour } from './FirstSignInTour.js';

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
const adminWhoami = alex;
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

let root: Root | undefined;
let originalFetch: typeof fetch | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  if (originalFetch) globalThis.fetch = originalFetch;
});

type Model = { name: string; provider: string; scope?: string; admittedAt: string; price?: { inputPerMTok: number; outputPerMTok: number } };
interface Factory {
  models: Model[];
  default: string | null;
  probe: { model: string; at: string; ok: boolean; code: number } | null;
  steps: Record<string, boolean>;
  readiness?: ReadinessRead;
}

async function mountGetStarted(f: Factory, agents: React.ComponentProps<typeof GetStartedView>['agents'] = []): Promise<Call[]> {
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
    if (path.endsWith('/readiness')) return json(f.readiness ?? { ready: false, rows: [], unmet: [], notDelivered: [] });
    return json({});
  }) as typeof fetch;
  root = createRoot(document.getElementById('root')!);
  await act(async () =>
    root!.render(
      <AuthContext.Provider value={auth}>
        <GetStartedView agents={agents} onGo={() => {}} guide={{}} />
      </AuthContext.Provider>,
    ),
  );
  await settle();
  return calls;
}

const at = '2026-12-24T00:00:00.000Z';
const testBig: Model = { name: 'test-big', provider: 'test', admittedAt: at, price: { inputPerMTok: 15, outputPerMTok: 75 } };
const testSmall: Model = { name: 'test-small', provider: 'test', admittedAt: at, price: { inputPerMTok: 0.15, outputPerMTok: 0.6 } };

const MANAGER = { id: ADMITTED_AGENT_ID, state: 'SLEEPING' };
const BUILDER = { id: 'agent-builder', state: 'SLEEPING' };
const required = (rows: ReturnType<typeof getStartedRows>) => rows.filter((r) => !r.optional).map((r) => r.id);

describe('d1: one setup list, one meaning of required', () => {
  it('Get started shows one step list; the second "Step by step" list is gone', async () => {
    await mountGetStarted({ models: [testSmall], default: null, probe: null, steps: {} });
    await waitFor(() => rowButton('models') !== null, 'the step list');
    assert.equal(document.querySelectorAll('[data-testid="get-started-rows"]').length, 1, 'one list of steps');
    assert.equal(document.querySelector('[data-step]'), null, 'no second, numbered list of steps');
    assert.doesNotMatch(document.body.textContent ?? '', /Step by step|Hand off to the Agent Builder|Add models|Locked/);
    const ids = [...document.querySelectorAll('[data-row]')].map((li) => li.getAttribute('data-row'));
    assert.deepEqual(ids, getStartedRows({}).map((r) => r.id));
  });

  it('the tour and Get started name the same steps the same way', () => {
    const titles = getStartedRows(undefined).map((r) => r.title);
    assert.deepEqual(SETUP_NEXT_STEPS.map((s) => s.text), titles, 'the docked tour');
    assert.deepEqual(GREETING_WALK_STEPS.map((s) => s.title), titles, "the greeting's walk");
    const attention = greetingWalkSteps({ kind: 'attention', text: 'Agent Builder (error) is not healthy. Open Triage to see why.' });
    assert.deepEqual(attention.slice(1).map((s) => s.title), titles, 'the walk after a helper needs attention');
    const plan = greetingPlan({ whoami: adminWhoami, setupComplete: false, done: { models: true }, staff: [] });
    for (const s of plan.walk) assert.ok(titles.includes(s.title), s.title);
    // The tour marks the same steps required as Get started.
    assert.deepEqual(SETUP_NEXT_STEPS.filter((s) => !s.optional).map((s) => s.id), [...SETUP_REQUIRED_IDS]);
    const html = renderToStaticMarkup(<SetupTour initialIndex={99} done={{}} />);
    for (const t of titles) assert.ok(html.includes(t.replace("'", '&#x27;')), t);
  });

  it('required steps do not change once setup starts', () => {
    const walk: Array<[Record<string, boolean>, Array<{ id: string; state?: string }>]> = [
      [{}, []],
      [{ models: true }, []],
      [{ models: true, 'manager-model': true }, [MANAGER]],
      [{ models: true, 'manager-model': true }, [MANAGER, { id: 'ada', state: 'PENDING_DEPLOY' }]],
      [{ models: true, 'manager-model': true }, [MANAGER, { id: 'ada', state: 'SLEEPING' }]],
      [{ models: true, 'manager-model': true, 'agent-builder': true }, [MANAGER, BUILDER, { id: 'ada', state: 'SLEEPING' }]],
    ];
    for (const [done, staff] of walk) {
      const rows = getStartedRows(done, staff);
      assert.deepEqual(required(rows), ['models', 'manager-model', 'hand-off', 'deploy-agent'], JSON.stringify(done));
      assert.equal(getStartedProgress(rows).total, 4);
      // The Agent Builder is optional from the start, beside the Skill Builder (GAP-444: any agent counts).
      const builder = rows.find((r) => r.id === 'agent-builder')!;
      assert.equal(builder.optional, true);
      assert.equal(builder.lead, 'Optional');
    }
  });

  it('"All set" never shows beside a failing check; it names what is left instead', () => {
    const allDone = { models: true, 'manager-model': true, 'agent-builder': true };
    const staff = [MANAGER, BUILDER, { id: 'ada', state: 'SLEEPING' }];
    const rows = getStartedRows(allDone, staff);
    assert.ok(rows.filter((r) => !r.optional).every((r) => r.done));
    const failing: ReadinessRead = {
      ready: false,
      rows: [{ id: 'sign_in_provider', label: 'Sign-in provider configured and tested', status: 'red', detail: 'x', fix: 'x' }],
      unmet: [],
      notDelivered: [],
    };
    const html = renderToStaticMarkup(<GetStartedPanel rows={rows} readiness={failing} onAct={() => {}} />);
    assert.doesNotMatch(html, /All set/);
    assert.doesNotMatch(html, /data-all-set/);
    assert.match(html, /data-testid="get-started-progress">4 of 4 required steps done\. Still to fix: Sign-in provider configured and tested\.</);
    const passing: ReadinessRead = { ...failing, ready: true, rows: [{ ...failing.rows[0], status: 'green' }] };
    const ok = renderToStaticMarkup(<GetStartedPanel rows={rows} readiness={passing} onAct={() => {}} />);
    assert.match(ok, /data-all-set="true"/);
    assert.match(ok, new RegExp(ALL_SET.replace(/\./g, '\\.')));
  });

  it('"All set" never shows beside a failing check on the live page either', async () => {
    const readiness: ReadinessRead = {
      ready: false,
      rows: [{ id: 'sign_in_provider', label: 'Sign-in provider configured and tested', status: 'red', detail: 'x', fix: 'x' }],
      unmet: [],
      notDelivered: [],
    };
    const probe = { model: 'test-small', at: new Date().toISOString(), ok: true, code: 200 };
    await mountGetStarted({ models: [testSmall], default: 'test-small', probe, steps: { models: true, 'manager-model': true, 'agent-builder': true }, readiness }, [MANAGER, BUILDER, { id: 'ada', state: 'SLEEPING' }]);
    await waitFor(() => document.querySelector('[data-check="sign_in_provider"]') !== null, 'the factory checks');
    const progress = document.querySelector('[data-testid="get-started-progress"]')?.textContent ?? '';
    assert.doesNotMatch(progress, /All set/);
    assert.match(progress, /Still to fix: Sign-in provider configured and tested/);
  });

  it('a step for deploying the first agent follows adding it', () => {
    const ids = getStartedRows({}).map((r) => r.id);
    assert.equal(ids.indexOf('deploy-agent'), ids.indexOf('hand-off') + 1);
    assert.equal(ids[ids.length - 1], 'deploy-agent');
    const passed = { models: true, 'manager-model': true, 'agent-builder': true };
    const none = getStartedRows(passed, [MANAGER, BUILDER]).find((r) => r.id === 'deploy-agent')!;
    assert.equal(none.title, 'Deploy your first agent');
    assert.equal(none.done, false);
    assert.equal(none.waitFor, 'Add your first agent first.');
    const added = getStartedRows(passed, [MANAGER, BUILDER, { id: 'ada', state: 'PENDING_DEPLOY' }]).find((r) => r.id === 'deploy-agent')!;
    assert.equal(added.done, false);
    assert.equal(added.waitFor, undefined);
    assert.deepEqual(added.action, { label: 'Deploy it', target: { kind: 'screen', screen: 'workbench', agentId: 'ada' } });
    const deployed = getStartedRows(passed, [MANAGER, BUILDER, { id: 'ada', state: 'SLEEPING' }]).find((r) => r.id === 'deploy-agent')!;
    assert.equal(deployed.done, true);
    // The shell's "set up" agrees: an added but undeployed agent leaves setup unfinished.
    assert.equal(requiredSetupComplete(setupDone({ ...passed, 'hand-off': true }, [MANAGER, BUILDER, { id: 'ada', state: 'PENDING_DEPLOY' }])), false);
    assert.equal(requiredSetupComplete(setupDone(passed, [MANAGER, BUILDER, { id: 'ada', state: 'SLEEPING' }])), true);
  });
});

describe('d2: the model step offers the cheapest model', () => {
  it('the default button picks the cheapest offered model, and the others are offered with prices', () => {
    assert.equal(defaultCandidate([testBig, testSmall]), 'test-small');
    assert.deepEqual(modelChoices([testBig, testSmall, { name: 'mine', provider: 'test', scope: 'personal', admittedAt: at }, { name: 'unpriced', provider: 'test', admittedAt: at }]), [
      { name: 'test-small', price: '$0.15 in, $0.60 out per million tokens' },
      { name: 'test-big', price: '$15.00 in, $75.00 out per million tokens' },
      { name: 'unpriced', price: 'No price set' },
    ]);
    const choices = modelChoices([testBig, testSmall]);
    const row = getStartedRows({}, [], 'no_default', { candidate: defaultCandidate([testBig, testSmall]), choices }).find((r) => r.id === 'models')!;
    assert.equal(row.action.label, 'Use test-small and test it');
    const html = renderToStaticMarkup(<GetStartedPanel rows={[row]} onAct={() => {}} />);
    assert.match(html, /data-row-choices="models"/);
    assert.match(html, /test-small: \$0\.15 in, \$0\.60 out per million tokens/);
    assert.match(html, /test-big: \$15\.00 in, \$75\.00 out per million tokens/);
  });

  it('the button reads "Use test-small and test it", and the result names the model that answered', async () => {
    const f: Factory = { models: [testBig, testSmall], default: null, probe: null, steps: {} };
    const calls = await mountGetStarted(f);
    await waitFor(() => (rowButton('models')?.textContent ?? '') === 'Use test-small and test it', 'the cheapest offer');
    assert.equal((document.querySelector('[data-choice="test-small"] input') as HTMLInputElement).checked, true);
    await act(async () => rowButton('models')!.click());
    await waitFor(() => document.querySelector('[data-row-note="models"]')?.textContent === 'Passed: test-small answered.', 'the result naming test-small');
    assert.deepEqual(calls.find((c) => c.method === 'PUT' && c.url.endsWith('/models/default'))!.body, { model: 'test-small' });
  });

  it('another model can be chosen in the step before the test call', async () => {
    const f: Factory = { models: [testBig, testSmall], default: null, probe: null, steps: {} };
    const calls = await mountGetStarted(f);
    await waitFor(() => document.querySelector('[data-choice="test-big"] input') !== null, 'the model choice');
    await act(async () => (document.querySelector('[data-choice="test-big"] input') as HTMLInputElement).click());
    await waitFor(() => (rowButton('models')?.textContent ?? '') === 'Use test-big and test it', 'the chosen model on the button');
    await act(async () => rowButton('models')!.click());
    await waitFor(() => document.querySelector('[data-row-note="models"]')?.textContent === 'Passed: test-big answered.', 'the result naming test-big');
    assert.deepEqual(calls.find((c) => c.method === 'PUT' && c.url.endsWith('/models/default'))!.body, { model: 'test-big' });
    assert.deepEqual(calls.find((c) => c.method === 'POST' && c.url.endsWith('/models/probe'))!.body, { model: 'test-big', kind: 'json' });
  });
});

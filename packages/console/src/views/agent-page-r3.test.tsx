// GAP-450 (d17 round 3 fix map, slice 2, demos d3 and d4, issue #1407): the Rules tab's Allow word ticks its box and a
// missing AI model connection is called out; the agent page shows what is true now: each action's message replaces the
// one before, a deploy's progress message goes once the state moves on, and the owner badge follows saved owners. The
// Add an agent form says the budget is needed. Driven through the real components with a fetch stub for the factory.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import type { AgentRecord } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { AgentWorkbench } from './AgentWorkbench.js';
import { FleetView } from './FleetView.js';
import { PolicyEditor } from '../components/PolicyEditor.js';
import { deployStillInProgress, noModelConnectionText } from '../components/rules-model.js';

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

const alexWho: Whoami = {
  actor: 'user:alex@example.com',
  roles: ['admin'],
  privileges: { fleet: ['agents.create', 'policy.set', 'registry.deploy', 'registry.budget.set', 'agents.owners.set'] },
};
const auth = (whoami: Whoami) => ({
  user: { email: 'alex@example.com', name: 'Alex', roles: whoami.roles ?? [], provider: 'test', actor: whoami.actor } as never,
  activeRole: 'admin' as const,
  setActiveRole: () => {},
  isLoading: false,
  hasRole: () => true,
  whoami,
  actAs: null,
  setActAs: () => {},
});
const asAlex = (node: React.ReactElement) => <AuthContext.Provider value={auth(alexWho)}>{node}</AuthContext.Provider>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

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

const button = (text: string | RegExp) =>
  [...document.querySelectorAll('button')].find((b) => (typeof text === 'string' ? (b.textContent ?? '').includes(text) : text.test(b.textContent ?? ''))) as HTMLButtonElement | undefined;
const q = (sel: string) => document.querySelector(sel);
const text = () => document.body.textContent ?? '';

function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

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
const rerender = async (node: React.ReactElement) => act(async () => root!.render(node));

const ada: AgentRecord = {
  id: 'ada', name: 'Ada', version: '1', state: 'PENDING_DEPLOY', model: 'test-small', createdFrom: 'configuration',
  owners: ['user:alex@example.com'],
  budgetUsd: { perDay: 5 }, spendLimitUsd: 5, currentSpendUsd: 0,
  budget: { standing: 'ok', window: 'perDay', spentUsd: 0, limitUsd: 5 },
};

/** The factory: Ada's policy, owners and budget, saved and read back as it stores them. */
function factory(start: { routes: string[]; owners?: string[]; workspace?: { repositories: string[] } }) {
  let routes = [...start.routes];
  let owners = [...(start.owners ?? ['user:alex@example.com'])];
  return (c: Call): Response | undefined => {
    if (c.url.split('?')[0].endsWith('/agents/ada/policy') && c.method === 'GET') return json({ routes, budgetUsd: { perDay: 5 }, ...(start.workspace ? { workspace: start.workspace } : {}) });
    if (c.url.endsWith('/agents/ada/policy') && c.method === 'PUT') {
      routes = c.body.routes;
      return json(c.body);
    }
    if (c.url.endsWith('/agents/ada/models')) return json({ models: [], approvedModels: [], usesDefault: true, defaultModel: 'test-small' });
    if (c.url.endsWith('/api/v1/systems')) return json({ systems: [] });
    if (c.url.endsWith('/agents/ada/config')) return json({ owners });
    if (c.url.endsWith('/agents/ada/owners') && c.method === 'PUT') {
      owners = c.body.owners;
      return json({ owners });
    }
    if (c.url.endsWith('/registry/agents/ada/budget') && c.method === 'PUT') return json({ ...ada, budgetUsd: c.body.budgetUsd });
    if (c.url.endsWith('/registry/agents/ada/deploy')) return json({ ok: true });
    return undefined;
  };
}

const modelsBox = () => q('[data-connection="models"] input[type="checkbox"]') as HTMLInputElement;

describe('RT10: the rules say which repositories an agent works on', () => {
  const said = () => q('[data-workspace-repositories]')?.textContent ?? '';
  it('says that an agent set up before its first product reaches none', async () => {
    await mount(<PolicyEditor agent={ada} canEdit canDeploy />, factory({ routes: ['models'], workspace: { repositories: [] } }));
    await waitFor(() => said() !== '', 'the repositories');
    assert.match(said(), /reaches no repository until a product is added\./);
  });
  it('names the ones an admin gave it, and says nothing without a workspace', async () => {
    await mount(<PolicyEditor agent={ada} canEdit canDeploy />, factory({ routes: ['models'], workspace: { repositories: ['acme/app', 'acme/tools'] } }));
    await waitFor(() => said() !== '', 'the repositories');
    assert.match(said(), /: acme\/app, acme\/tools\.$/);
    assert.doesNotMatch(said(), /no repository/);
    await mount(<PolicyEditor agent={ada} canEdit canDeploy />, factory({ routes: ['models'] }));
    await waitFor(() => modelsBox() !== null, 'the rules');
    assert.equal(said(), '');
  });
});

describe('d3: clicking Allow ticks the box, and a missing AI model connection is called out', () => {
  it('the word Allow is a real label for its box, and clicking it ticks and unticks the box', async () => {
    await mount(<PolicyEditor agent={ada} canEdit canDeploy />, factory({ routes: [] }));
    await waitFor(() => modelsBox() !== null, 'the AI model connection row');
    const allow = q('[data-allow-label="models"]') as HTMLLabelElement;
    assert.equal(allow.tagName, 'LABEL');
    assert.equal(allow.textContent, 'Allow');
    assert.equal(allow.htmlFor, modelsBox().id, 'the label names the box');
    assert.equal(modelsBox().checked, false);
    await act(async () => allow.click());
    assert.equal(modelsBox().checked, true, 'clicking Allow ticks the box');
    await act(async () => allow.click());
    assert.equal(modelsBox().checked, false, 'and clicking it again unticks it');
    // The connection's name is a label for the same box.
    const name = [...document.querySelectorAll('[data-connection="models"] label')].find((l) => l.textContent === 'AI model connection') as HTMLLabelElement;
    assert.equal(name.htmlFor, modelsBox().id);
  });

  it('with the AI model connection off, the tab says plainly Ada cannot think or reply, before and after saving', async () => {
    const calls = await mount(<PolicyEditor agent={ada} canEdit canDeploy />, factory({ routes: [] }));
    await waitFor(() => modelsBox() !== null, 'the rules');
    assert.equal(q('[data-no-model-connection]')?.textContent, noModelConnectionText('Ada'));
    assert.match(noModelConnectionText('Ada'), /^Ada cannot think or reply without the AI model connection\./);

    await act(async () => button('Save rules')!.click());
    await waitFor(() => q('[data-saved-without-models]') !== null, 'the warning after saving');
    assert.equal(q('[data-saved-without-models]')!.getAttribute('role'), 'alert');
    assert.match(q('[data-saved-without-models]')!.textContent ?? '', /^Saved, but the AI model connection is not allowed\. Ada cannot think or reply without the AI model connection\./);
    assert.ok(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/agents/ada/policy')), 'the save still goes through');

    // Allowing it takes the warnings away, and a save with it allowed has none.
    await act(async () => (q('[data-allow-label="models"]') as HTMLLabelElement).click());
    assert.equal(q('[data-no-model-connection]'), null);
    await act(async () => button('Save rules')!.click());
    await waitFor(() => q('[data-rules-saved]') !== null, 'the saved message');
    assert.equal(q('[data-saved-without-models]'), null);
  });
});

describe('d4: the agent page shows what is true now', () => {
  const page = (agent: AgentRecord, tab: 'policy' | 'owners' | 'status' = 'policy') =>
    asAlex(<AgentWorkbench agent={agent} agents={[agent]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab={tab} unreadCount={0} />);

  it('the budget, saving rules and deploying each replace the message before; "being deployed" goes once the state moves on', async () => {
    await mount(page(ada), factory({ routes: [] }));
    await waitFor(() => modelsBox() !== null, 'the Rules tab');

    // A budget.
    await act(async () => (q('[data-set-budget="ada"]') as HTMLButtonElement).click());
    await act(async () => type(q('#budget-amount-ada') as HTMLInputElement, '5'));
    await act(async () => (q('[data-budget-save]') as HTMLButtonElement).click());
    await waitFor(() => q('[data-budget-saved]') !== null, 'the budget message');
    assert.match(q('[data-budget-saved]')!.textContent ?? '', /Ada's budget is now \$5\.00 a day/);

    // Saving rules replaces it.
    await act(async () => (q('[data-allow-label="models"]') as HTMLLabelElement).click());
    await act(async () => button('Save rules')!.click());
    await waitFor(() => q('[data-rules-saved]') !== null, 'the rules saved message');
    assert.equal(q('[data-budget-saved]'), null, 'the budget message is gone');

    // Deploying replaces that.
    await act(async () => button('Deploy Ada')!.click());
    await waitFor(() => q('[data-deploy-started]') !== null, 'the deploy message');
    assert.equal(q('[data-rules-saved]'), null, 'the rules saved message is gone');
    assert.equal(q('[data-budget-saved]'), null);
    assert.match(q('[data-deploy-started]')!.textContent ?? '', /Ada is being deployed\. It is ready when its state shows Ready, idle\./);

    // Still setting up: the progress message stays. Asleep: it goes.
    await rerender(page({ ...ada, state: 'DEPLOYING' }));
    assert.ok(q('[data-deploy-started]'), 'still deploying, so it stays');
    await rerender(page({ ...ada, state: 'SLEEPING' }));
    await waitFor(() => q('[data-deploy-started]') === null, 'the deploy message to go');
    assert.doesNotMatch(text(), /being deployed/);
  });

  it('saving owners replaces the rules message, and a budget replaces the owners message', async () => {
    await mount(page(ada), factory({ routes: ['models'] }));
    await waitFor(() => button('Save rules') !== undefined, 'the Rules tab');
    await act(async () => button('Save rules')!.click());
    await waitFor(() => q('[data-rules-saved]') !== null, 'the rules saved message');

    // GAP-454 (#1413): owners are on the Owners tab only.
    await act(async () => (q('[role="tab"][data-tab="owners"]') as HTMLElement).click());
    await waitFor(() => q('[aria-label="Owner\'s email or user name"]') !== null, 'the Owners tab');
    await act(async () => type(q('[aria-label="Owner\'s email or user name"]') as HTMLInputElement, 'sam@example.com'));
    // GAP-457 (#1417): one step: the new owner, then Change owner.
    await act(async () => button('Change owner')!.click());
    await waitFor(() => q('[data-owners-saved]') !== null, 'the owners saved message');
    assert.equal(q('[data-rules-saved]'), null, 'the rules message is gone');

    await act(async () => (q('[data-set-budget="ada"]') as HTMLButtonElement).click());
    await act(async () => type(q('#budget-amount-ada') as HTMLInputElement, '7'));
    await act(async () => (q('[data-budget-save]') as HTMLButtonElement).click());
    await waitFor(() => q('[data-budget-saved]') !== null, 'the budget message');
    assert.equal(q('[data-owners-saved]'), null, 'the owners message is gone');
  });

  it('the header Deploy says so in plain words, and once Ada is Ready, idle the message says she is deployed (GAP-453)', async () => {
    await mount(page(ada, 'status'), factory({ routes: ['models'] }));
    await act(async () => button(/^Deploy$/)!.click());
    await waitFor(() => q('[data-lifecycle-notice]') !== null, 'the deploy message');
    assert.match(q('[data-lifecycle-notice]')!.textContent ?? '', /Ada is being deployed\. It is ready when its state shows Ready, idle\./);
    assert.doesNotMatch(text(), /SLEEPING|compute registration|Deployment initiated/);
    await rerender(page({ ...ada, state: 'SLEEPING' }, 'status'));
    await waitFor(() => q('[data-lifecycle-notice]')?.textContent === 'Ada is deployed and ready.✕', 'the deployed message to replace it');
    assert.doesNotMatch(text(), /being deployed/);
    assert.equal(deployStillInProgress({ state: 'DEPLOYING' }), true);
    assert.equal(deployStillInProgress({ state: 'ERROR' }), false);
  });

  it('the owner badge says "Owned by Sam" as soon as Sam is saved as the only owner', async () => {
    await mount(page(ada, 'owners'), factory({ routes: ['models'] }));
    await waitFor(() => q('[aria-label="Owner\'s email or user name"]') !== null && !!button('Change owner'), 'the owners');
    assert.equal(q('[data-owner-label="ada"]')!.textContent, 'Your agent');

    const remove = [...document.querySelectorAll('button[aria-label^="Remove "]')] as HTMLButtonElement[];
    assert.equal(remove.length, 1, 'Alex is the one owner');
    // GAP-457 (#1417): Change owner replaces Alex with Sam in one step; no second Add.
    assert.equal(button(/^Add$/), undefined);
    await act(async () => type(q('[aria-label="Owner\'s email or user name"]') as HTMLInputElement, 'sam@example.com'));
    await act(async () => button('Change owner')!.click());
    // The page's agent record is not read again here (onRefresh does nothing): the badge follows the saved owners.
    await waitFor(() => q('[data-owner-label="ada"]')!.textContent === 'Owned by Sam', 'the badge to change');
  });
});

describe('d4: the Add an agent form', () => {
  it('says the budget is needed for the agent to work, and its placeholders read as examples', async () => {
    await mount(asAlex(<FleetView agents={[]} onSelectAgent={() => {}} onRefresh={() => {}} />), () => undefined);
    await act(async () => button('Add an agent')!.click());
    await waitFor(() => q('#add-agent-budget') !== null, 'the budget field');
    const label = q('label[for="add-agent-budget"]')!.textContent ?? '';
    assert.equal(label, 'Budget (USD)');
    assert.doesNotMatch(label, /optional/i);
    assert.match(q('[data-add-agent-budget-needed]')!.textContent ?? '', /^The agent needs a budget to work\./);
    await act(async () => type(q('#add-agent-name') as HTMLInputElement, 'Ada'));
    assert.match(q('[data-add-agent-budget-needed]')!.textContent ?? '', /^Ada needs a budget to work\./);
    assert.equal(q('#add-agent-name')!.getAttribute('placeholder'), 'e.g. Ada');
    assert.equal(q('#add-agent-purpose')!.getAttribute('placeholder'), 'e.g. A friendly helper for the team');
    assert.equal(q('#add-agent-budget')!.getAttribute('placeholder'), 'e.g. 5');
  });
});

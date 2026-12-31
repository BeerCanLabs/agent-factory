// GAP-437 (d17 fix map, slice 1, demos d1 and d2): an admin adds an agent from a short form and deploys it from its
// Rules tab. Every acceptance criterion of the two demos has a test here, driven through the real components with a
// fetch stub standing in for the factory.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import type { AgentRecord, SystemSummary } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { FleetView } from './FleetView.js';
import { AgentWorkbench } from './AgentWorkbench.js';
import { PolicyEditor } from '../components/PolicyEditor.js';
import { SCREEN_NAMES } from '../copy/screen-names.js';
import { addAgentBody, addAgentProblem, agentIdFor } from '../components/add-agent-model.js';
import { connectionRows, deployProblem, policyForSave } from '../components/rules-model.js';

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

const adminWho: Whoami = { actor: 'user:alex', roles: ['admin'], privileges: { fleet: ['agents.create', 'policy.set', 'registry.deploy'] } };
const viewerWho: Whoami = { actor: 'user:sam', roles: ['viewer'], privileges: { fleet: [] } };
const auth = (whoami: Whoami, admin = true) => ({
  user: { email: 'alex@example.com', name: 'Alex', roles: whoami.roles ?? [], provider: 'test', actor: whoami.actor } as never,
  activeRole: (admin ? 'admin' : 'viewer') as 'admin' | 'viewer',
  setActiveRole: () => {},
  isLoading: false,
  hasRole: () => admin,
  whoami,
  actAs: null,
  setActAs: () => {},
});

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

/** Sets a controlled input's value the way a person typing does. */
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
    return answer(c) ?? json({});
  }) as typeof fetch;
  root = createRoot(document.getElementById('root')!);
  await act(async () => root!.render(node));
  return calls;
}

const catalog = { models: [{ name: 'test-large', provider: 'test' }, { name: 'test-small', provider: 'test' }], default: 'test-small' };

describe('d1: Alex adds Ada from a form on the Agents page', () => {
  it('the Agents page has an Add an agent button for whoever may create agents, matching its empty-state text', () => {
    const admin = renderToStaticMarkup(
      <AuthContext.Provider value={auth(adminWho)}>
        <FleetView agents={[]} onSelectAgent={() => {}} onRefresh={() => {}} />
      </AuthContext.Provider>,
    );
    assert.match(admin, /data-add-agent[^>]*>.*Add an agent/s);
    assert.match(admin, /Add one with Add an agent/);
    assert.doesNotMatch(admin, /Agent Builder/);

    const viewer = renderToStaticMarkup(
      <AuthContext.Provider value={auth(viewerWho, false)}>
        <FleetView agents={[]} onSelectAgent={() => {}} onRefresh={() => {}} />
      </AuthContext.Provider>,
    );
    assert.doesNotMatch(viewer, /data-add-agent/);
    assert.doesNotMatch(viewer, /Add one with/);
  });

  it('the form creates the agent from a configuration with the default model preselected; no manifest, no refusal code', async () => {
    let refreshed = 0;
    const calls = await mount(
      <AuthContext.Provider value={auth(adminWho)}>
        <FleetView agents={[]} onSelectAgent={() => {}} onRefresh={() => (refreshed += 1)} />
      </AuthContext.Provider>,
      (c) => {
        if (c.url.endsWith('/api/v1/models')) return json(catalog);
        if (c.url.endsWith('/api/v1/agents') && c.method === 'POST') return json({ id: 'ada', name: 'Ada', version: '1', state: 'PENDING_BUDGET', model: 'test-small' }, 201);
        return undefined;
      },
    );
    await act(async () => button('Add an agent')!.click());
    await waitFor(() => (document.querySelector('#add-agent-model') as HTMLSelectElement | null)?.value === 'test-small', 'the default model preselected');
    const select = document.querySelector('#add-agent-model') as HTMLSelectElement;
    assert.match(select.selectedOptions[0].textContent ?? '', /test-small.*\(default\)/);

    await act(async () => {
      type(document.querySelector('#add-agent-name') as HTMLInputElement, 'Ada');
      type(document.querySelector('#add-agent-purpose') as HTMLTextAreaElement, 'A friendly helper for the team');
    });
    await act(async () => (document.querySelector('[data-add-agent-submit]') as HTMLButtonElement).click());
    await waitFor(() => /Ada is added/.test(document.body.textContent ?? ''), 'the added message');
    assert.match(document.body.textContent ?? '', /Ada is added\. No budget yet/, 'a plain sentence, no state in brackets');

    const created = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/v1/agents'));
    assert.ok(created, 'POST /api/v1/agents was called');
    assert.equal(created.body.id, 'ada');
    assert.equal(created.body.name, 'Ada');
    assert.equal(created.body.model, 'test-small');
    assert.equal(created.body.memory.archetype, 'personal-assistant');
    assert.match(created.body.soul, /A friendly helper for the team/);
    assert.ok(Array.isArray(created.body.roles) && created.body.roles[0].name === 'Team');
    assert.equal(created.body.cartridge, undefined, 'no manifest is sent');
    assert.ok(!calls.some((c) => c.url.includes('/registry/agents') && c.method === 'POST'), 'the repository registration is never used');
    assert.equal(refreshed, 1, 'the list is read again so Ada shows');
    const text = document.body.textContent ?? '';
    assert.doesNotMatch(text, /new_agents_use_configuration|POST \/api|422|YAML/);
  });

  it('the form says what is missing in plain words before it sends anything', () => {
    assert.equal(addAgentProblem({ name: '', purpose: 'x', model: '' }), 'Give the agent a name.');
    assert.equal(addAgentProblem({ name: 'Ada', purpose: ' ', model: '' }), 'Say in a sentence what the agent does.');
    assert.match(addAgentProblem({ name: 'Ada', purpose: 'x', model: '' }, ['ada']) ?? '', /already an agent called Ada/);
    assert.equal(agentIdFor('  Ada Lovelace! '), 'ada-lovelace');
    assert.equal(addAgentBody({ name: 'Ada', purpose: 'Helps.', model: '' }).model, undefined, 'an empty model leaves the factory default');
  });

  it('the code screen is no longer offered as the way to add an agent', () => {
    assert.doesNotMatch(SCREEN_NAMES.studio.label, /Add an agent/);
    // GAP-452: a plain name, not "Advanced: register from code", that is not read as the way to add an agent.
    assert.equal(SCREEN_NAMES.studio.label, 'Agents from a code repository');
  });
});

const ada: AgentRecord = { id: 'ada', name: 'Ada', version: '1', state: 'PENDING_BUDGET', model: 'test-small', createdFrom: 'configuration' };
const systems: SystemSummary[] = [
  { id: 'github', name: 'GitHub', kind: 'http', upstream: 'https://api.github.com', status: 'approved', latestVersion: 1, approvedVersion: 1, activeDefinition: null, versions: [] },
  { id: 'draft-svc', name: 'Draft service', kind: 'http', upstream: 'https://x.example', status: 'proposed', latestVersion: 1, approvedVersion: null, activeDefinition: null, versions: [] },
];

function rulesAnswer(policy: Record<string, unknown>, deploy?: () => Response) {
  return (c: Call): Response | undefined => {
    if (c.url.split('?')[0].endsWith('/agents/ada/policy') && c.method === 'GET') return json(policy);
    if (c.url.endsWith('/agents/ada/policy') && c.method === 'PUT') return json(c.body);
    if (c.url.endsWith('/agents/ada/models')) return json({ models: [], approvedModels: [], usesDefault: true, defaultModel: 'test-small' });
    if (c.url.endsWith('/api/v1/models')) return json(catalog);
    if (c.url.endsWith('/api/v1/systems')) return json({ systems });
    if (c.url.endsWith('/registry/agents/ada/deploy')) return deploy ? deploy() : json({ ok: true });
    return undefined;
  };
}

describe('d2: Alex allows a connection on Ada\'s Rules tab and deploys her', () => {
  it('the Rules tab lists the factory\'s connections with an Allow switch each', async () => {
    await mount(<PolicyEditor agent={ada} canEdit canDeploy />, rulesAnswer({ routes: [] }));
    await waitFor(() => document.querySelector('[data-connection="github"]') !== null, 'the connections');
    const rows = [...document.querySelectorAll('[data-connection]')].map((r) => r.textContent ?? '');
    assert.equal(rows.length, 2, 'the AI model connection and the one approved service; a proposed one is not offered');
    // GAP-448: the model row says it is how the agent thinks, apart from the connected services.
    assert.match(rows[0], /AI model connection/);
    assert.match(rows[0], /How Ada thinks and replies/);
    assert.match(document.querySelector('[data-services-intro]')?.textContent ?? '', /Connected services/);
    assert.match(rows[1], /GitHub/);
    const switches = [...document.querySelectorAll('input[role="switch"]')] as HTMLInputElement[];
    assert.deepEqual(switches.map((s) => s.getAttribute('aria-label')), ['Allow AI model connection', 'Allow GitHub']);
    assert.ok(switches.every((s) => !s.disabled && !s.checked));
  });

  it('with no connection allowed, Deploy names the one to allow and does not call the factory', async () => {
    const calls = await mount(<PolicyEditor agent={ada} canEdit canDeploy />, rulesAnswer({ routes: [] }));
    await waitFor(() => button('Deploy Ada') !== undefined, 'the Deploy button');
    await act(async () => button('Deploy Ada')!.click());
    await waitFor(() => document.querySelector('[data-deploy-note]') !== null, 'the note');
    assert.match(document.querySelector('[data-deploy-note]')!.textContent ?? '', /Switch on the AI model connection/);
    assert.ok(!calls.some((c) => c.url.endsWith('/deploy')));
  });

  it('allowing AI models saves the policy, keeps the budget, and Deploy succeeds', async () => {
    let refreshed = 0;
    let setBudget = 0;
    const calls = await mount(
      <PolicyEditor agent={{ ...ada, budgetUsd: { perMonth: 50 }, spendLimitMonthlyUsd: 50 }} canEdit canDeploy onRefresh={() => (refreshed += 1)} onSetBudget={() => (setBudget += 1)} />,
      rulesAnswer({ routes: [], budgetUsd: { perMonth: 50 }, models: ['test-small'] }),
    );
    await waitFor(() => document.querySelector('[data-connection="models"] input') !== null, 'the AI models switch');
    // GAP-443: the Rules tab shows the budget line and opens the one budget editor; it has no budget field of its own.
    assert.match(document.querySelector('[data-rules-budget="ada"]')!.textContent ?? '', /Budget \$50\.00 a month/);
    assert.equal(document.querySelector('#daily-budget-ada'), null);
    await act(async () => button('Change')!.click());
    assert.equal(setBudget, 1);
    await act(async () => (document.querySelector('[data-connection="models"] input') as HTMLInputElement).click());
    await act(async () => button('Deploy Ada')!.click());
    await waitFor(() => document.querySelector('[data-deploy-started]') !== null, 'the deploy result');

    const put = calls.find((c) => c.method === 'PUT' && c.url.endsWith('/agents/ada/policy'));
    assert.ok(put, 'the policy is saved before the deploy');
    assert.deepEqual(put.body.routes, ['models']);
    assert.deepEqual(put.body.budgetUsd, { perMonth: 50 }, 'the budget is kept as stored');
    assert.deepEqual(put.body.models, ['test-small'], 'the models stay as stored');
    const order = calls.map((c) => `${c.method} ${c.url}`);
    assert.ok(order.indexOf(`PUT ${put.url}`) < order.findIndex((c) => c.endsWith('/registry/agents/ada/deploy')), 'save, then deploy');
    assert.match(document.querySelector('[data-deploy-started]')!.textContent ?? '', /Ada is being deployed\. It is ready when its state shows Ready, idle\./);
    assert.ok(refreshed >= 2, 'Ada\'s page reads the agent again after the save and the deploy');
  });

  it('a refusal from the factory reads as a plain sentence naming the Rules tab', async () => {
    await mount(<PolicyEditor agent={ada} canEdit canDeploy />, rulesAnswer({ routes: ['models'] }, () => json({ error: 'policy_required', message: 'Set the agent policy (PUT /api/v1/agents/:id/policy)' }, 409)));
    await waitFor(() => button('Deploy Ada') !== undefined, 'the Deploy button');
    await act(async () => button('Deploy Ada')!.click());
    await waitFor(() => /needs a rule that allows at least one connection/.test(document.body.textContent ?? ''), 'the plain refusal');
    assert.match(document.body.textContent ?? '', /Open its Rules tab/);
  });

  it('the Rules tab sets the rules; owners are set on the Owners tab only (GAP-454, #1413)', () => {
    const page = (tab: 'policy' | 'owners') =>
      renderToStaticMarkup(
        <AuthContext.Provider value={auth(adminWho)}>
          <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab={tab} unreadCount={0} />
        </AuthContext.Provider>,
      );
    assert.match(page('policy'), /Loading rules/);
    assert.doesNotMatch(page('policy'), /Loading owners/);
    assert.match(page('owners'), /Loading owners/);
  });

  it('an agent with its own repository can be allowed only the connections it asks for', () => {
    const repoAgent: AgentRecord = { ...ada, createdFrom: undefined, egress: { routes: [], hosts: [] } };
    const rows = connectionRows(repoAgent, systems, []);
    assert.equal(rows.find((r) => r.id === 'models')?.locked, undefined);
    assert.match(rows.find((r) => r.id === 'github')?.locked ?? '', /doesn't ask for this one/);
    assert.equal(deployProblem('Ada', ['models']), null);
    assert.deepEqual(policyForSave({ routes: [], budgetUsd: { perDay: 5 } }, ['models'], [], '').budgetUsd, undefined, 'clearing the field removes the daily limit');
  });
});

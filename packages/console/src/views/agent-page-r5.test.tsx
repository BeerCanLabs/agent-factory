// GAP-458 (TSK-553), d17 round 5 demo d5 (issue #1418): the agent page answers where you act. A deploy pressed on the
// Rules tab ends with "Ada is deployed and ready." beside the Rules tab's buttons, not at the top of the page; the agent
// header gives its labels room (it wraps as a whole, no label in a narrow column); Open on Agents opens Ada's own page,
// titled "Ada" with no picker; the Agents menu item leaves the chat; Get started's "Add an agent" opens the form with the
// first click. Driven through the real components and, for the navigation, the whole console (App) on a fetch stub.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act, useState } from 'react';
import type { Root } from 'react-dom/client';
import type { AgentRecord } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { ADMITTED_AGENT_ID, factoryApi } from '../api/client.js';
import { screenFromSearch, screenHeading } from '../console-location.js';
import { getStartedRows } from './get-started-model.js';

function installDom(url = 'http://console.test/') {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url });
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
  assign('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  (dom.window as unknown as { matchMedia: unknown }).matchMedia = (globalThis as { matchMedia: unknown }).matchMedia;
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

installDom();
const { createRoot } = await import('react-dom/client');
const { AgentWorkbench, deployedText, STATE_REREAD_MS } = await import('./AgentWorkbench.js');
const { FleetView } = await import('./FleetView.js');
const { App } = await import('../App.js');

const auth = (whoami: Whoami, name: string, role: 'admin' | 'viewer') => ({
  user: { email: whoami.actor!.slice(5), name, roles: whoami.roles ?? [], provider: 'API key', actor: whoami.actor } as never,
  activeRole: role,
  setActiveRole: () => {},
  isLoading: false,
  hasRole: (r: string) => role === 'admin' || r === 'viewer',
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

async function mount(node: React.ReactElement, answer: (c: Call) => Response | undefined, url?: string): Promise<Call[]> {
  installDom(url);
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
const button = (text: string | RegExp, within: ParentNode = document) =>
  [...within.querySelectorAll('button')].find((b) => (typeof text === 'string' ? (b.textContent ?? '').trim() === text : text.test(b.textContent ?? ''))) as HTMLButtonElement | undefined;
const classes = (el: Element | null) => (el?.getAttribute('class') ?? '').split(/\s+/);

const alexWho: Whoami = {
  actor: 'user:alex',
  principal: 'user:alex',
  roles: ['admin'],
  grants: [{ role: 'admin', scope: { kind: 'fleet' } }],
  privileges: { fleet: ['agents.create', 'agents.read', 'policy.set', 'registry.deploy', 'registry.budget.set', 'agents.owners.set'] },
} as Whoami;

/** As the factory lists Ada once Alex set her budget: not deployed yet (PENDING_DEPLOY), owned by Sam. */
const adaRecord = (state: AgentRecord['state']): AgentRecord =>
  ({ id: 'ada', name: 'Ada', version: '1', state, kind: 'personal', model: 'test-small', activeOwnerPrincipalId: 'user:sam', owners: ['user:sam'], budgetUsd: { perDay: 5 }, spendLimitUsd: 5, currentSpendUsd: 0, budget: { standing: 'ok', window: 'perDay', spentUsd: 0, limitUsd: 5 } } as AgentRecord);

/** App's part: one fleet read feeds the page; onRefresh reads it again, as loadData does. */
const Page: React.FC<{ start: AgentRecord; tab?: 'policy' | 'status' }> = ({ start, tab }) => {
  const [agents, setAgents] = useState<AgentRecord[]>([start]);
  const [shown, setShown] = useState(tab);
  const onRefresh = () => void factoryApi.listAgents().then(setAgents);
  const agent = agents.find((a) => a.id === start.id) ?? start;
  return (
    <AuthContext.Provider value={auth(alexWho, 'Alex', 'admin')}>
      <button type="button" data-test-show-status onClick={() => setShown('status')}>
        show status
      </button>
      <AgentWorkbench key={shown} agent={agent} agents={agents} onSelectAgent={() => {}} onRefresh={onRefresh} initialTab={shown} unreadCount={0} />
    </AuthContext.Provider>
  );
};

/** The factory: deploy starts setting Ada up, and she is Ready, idle a moment later. */
function deployingFactory() {
  let state: AgentRecord['state'] = 'PENDING_DEPLOY';
  let deployedAt = 0;
  return (c: Call): Response | undefined => {
    if (c.url.endsWith('/registry/agents/ada/deploy')) {
      state = 'DEPLOYING';
      deployedAt = Date.now();
      return json({ ok: true });
    }
    if (c.url.endsWith('/registry/agents')) {
      if (state === 'DEPLOYING' && Date.now() - deployedAt > 300) state = 'SLEEPING';
      return json([adaRecord(state)]);
    }
    if (c.url.endsWith('/agents/ada/policy')) return json({ routes: ['models'], hosts: [], budgetUsd: { perDay: 5 } });
    if (c.url.endsWith('/systems')) return json([]);
    return undefined;
  };
}

describe('d5: a deploy from the Rules tab answers beside its buttons', () => {
  it('shows "Ada is deployed and ready." beside the Rules buttons, once, and not at the top of the page', async () => {
    await mount(<Page start={adaRecord('PENDING_DEPLOY')} tab="policy" />, deployingFactory());
    await waitFor(() => !!q('[data-rules-deploy]') && !(q('[data-rules-deploy]') as HTMLButtonElement).disabled, 'the Rules tab Deploy');
    await act(async () => (q('[data-rules-deploy]') as HTMLButtonElement).click());

    // While it is set up, the progress message sits in the same row as the buttons.
    await waitFor(() => !!q('[data-rules-actions] [data-deploy-started]'), 'the progress message beside the buttons');
    await waitFor(() => (q('[data-rules-actions] [data-deployed]')?.textContent ?? '').includes(deployedText('Ada')), 'the deployed message beside the buttons', STATE_REREAD_MS * 3);

    assert.equal(q('[data-lifecycle-notice]'), null, 'not in the notice at the top of the page');
    assert.equal((document.body.textContent ?? '').split(deployedText('Ada')).length - 1, 1, 'one message');
    assert.doesNotMatch(document.body.textContent ?? '', /being deployed/);
    assert.equal(q('[data-rules-deploy]'), null, 'Deploy is gone: she is deployed');

    // Dismissed, it goes.
    await act(async () => (q('[data-deployed] button[aria-label="Dismiss"]') as HTMLButtonElement).click());
    assert.equal(q('[data-deployed]'), null);
  });

  it('a deploy from the header still answers at the top, beside the header', async () => {
    await mount(<Page start={adaRecord('PENDING_DEPLOY')} tab="status" />, deployingFactory());
    await act(async () => button('Deploy')!.click());
    await waitFor(() => (q('[data-lifecycle-notice]')?.textContent ?? '').includes(deployedText('Ada')), 'the deployed message at the top', STATE_REREAD_MS * 3);
    assert.equal(q('[data-deployed]'), null);
  });
});

describe('d5: the agent header gives its labels room', () => {
  it('wraps as a whole, so no label gets a narrow column (SPEND AND BUDGET, Owned by Sam, the AI model)', async () => {
    await mount(<Page start={adaRecord('PENDING_DEPLOY')} tab="status" />, deployingFactory());
    const header = q('[data-agent-header="ada"]');
    assert.ok(header, 'the header');
    // The header row wraps (the stats move under the name when the page is narrow) instead of squeezing its children.
    assert.ok(classes(header).includes('flex-wrap'), 'the header wraps');
    assert.ok(!classes(header).some((c) => /^md:flex-row$/.test(c)), 'not a squeezed two-column row');
    // The name side takes the room left and may shrink; the stats side never shrinks.
    const name = q('[data-agent-header-name]');
    for (const c of ['flex-1', 'min-w-0', 'basis-80']) assert.ok(classes(name).includes(c), `name side: ${c}`);
    const stats = q('[data-agent-header-stats]');
    assert.ok(classes(stats).includes('shrink-0'), 'the state and spend keep their width');
    assert.ok(classes(stats).includes('flex-wrap'), 'and wrap as a group');
    // The labels keep each line on one line.
    assert.ok(classes(q('[data-owner-label="ada"]')).includes('whitespace-nowrap'), 'Owned by Sam on one line');
    assert.equal(q('[data-owner-label="ada"]')!.textContent, 'Owned by Sam');
    assert.ok(classes(q('[data-agent-model-label]')).includes('whitespace-nowrap'), 'the AI model on one line');
    const budget = q('[data-agent-budget="ada"]')!;
    const label = [...budget.querySelectorAll('div')].find((d) => d.textContent === 'Spend and budget');
    assert.ok(label && classes(label).includes('whitespace-nowrap'), 'SPEND AND BUDGET on one line');
    for (const d of budget.querySelectorAll(':scope > div')) assert.ok(classes(d).includes('whitespace-nowrap'), `budget line "${d.textContent}" on one line`);
    assert.ok(classes(q('[data-agent-state="ada"]')).includes('whitespace-nowrap'), 'the state on one line');
  });
});

describe('d5: Open goes to the agent page', () => {
  it('the agent page is titled with her name and has no picker; Talk to an agent keeps both', async () => {
    assert.equal(screenHeading('workbench', { id: 'ada', name: 'Ada' }), 'Ada');
    assert.equal(screenHeading('workbench'), 'Talk to an agent');
    assert.equal(screenHeading('fleet'), 'Agents');
    assert.deepEqual(screenFromSearch('?view=workbench&agent=ada&page=agent'), { screen: 'workbench', agentId: 'ada', agentPage: true });
    assert.deepEqual(screenFromSearch('?view=workbench&agent=ada'), { screen: 'workbench', agentId: 'ada' });

    const ada = adaRecord('SLEEPING');
    await mount(
      <AuthContext.Provider value={auth(alexWho, 'Alex', 'admin')}>
        <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="status" unreadCount={0} agentPage />
      </AuthContext.Provider>,
      () => undefined,
    );
    assert.equal(q('select[aria-label="Agent to talk to"]'), null, 'no picker on her own page');
    await act(async () =>
      root!.render(
        <AuthContext.Provider value={auth(alexWho, 'Alex', 'admin')}>
          <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="status" unreadCount={0} />
        </AuthContext.Provider>,
      ),
    );
    assert.ok(q('select[aria-label="Agent to talk to"]'), 'Talk to an agent keeps the picker');
  });
});

describe('d5: Add an agent opens the form with the first click', () => {
  it('Get started\'s Add an agent asks Agents to open the form; Agents opened that way shows it at once', async () => {
    const row = getStartedRows({}, []).find((r) => r.id === 'hand-off')!;
    assert.equal(row.action!.label, 'Add an agent');
    assert.deepEqual(row.action!.target, { kind: 'screen', screen: 'fleet', open: 'add-agent' });

    await mount(
      <AuthContext.Provider value={auth(alexWho, 'Alex', 'admin')}>
        <FleetView agents={[]} onSelectAgent={() => {}} onRefresh={() => {}} initialAdding />
      </AuthContext.Provider>,
      () => undefined,
    );
    assert.ok(q('[role="dialog"][aria-label="Add an agent"]'), 'the form is open');
  });
});

/** The whole console on a fetch stub, signed in as `who`. */
function consoleFactory(who: Whoami, user: { email: string; name: string; actor: string; roles: string[] }, agents: AgentRecord[] = [adaRecord('SLEEPING')]) {
  return (c: Call): Response | undefined => {
    const path = c.url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    if (path === '/api/auth/me') return json({ user: { ...user, provider: 'API key' }, whoami: who });
    if (path === '/api/v1/registry/agents') return json(agents);
    if (path === '/api/v1/approvals') return json([]);
    if (path === '/api/v1/me/tour') return json({ welcome: true, setup: true });
    if (path === '/api/v1/me/unread') return json({ total: 0, byAgent: {} });
    if (path === '/api/v1/models') return json({ models: [], default: null });
    if (path === '/api/v1/readiness') return json({ rows: [], notDelivered: [] });
    if (path.includes('/replies') || path.includes('/conversations')) return json({ replies: [], conversations: [] });
    if (path === '/api/v1/first-run/steps' || path.endsWith('/first-run')) return json({ steps: {}, next: null, nextLabel: null });
    return undefined;
  };
}
const sideButton = (label: string) => [...document.querySelectorAll('aside button')].find((b) => (b.textContent ?? '').trim() === label) as HTMLButtonElement | undefined;
const title = () => q('main h1, main h2')?.textContent ?? '';

describe('d5: the console goes where each button says (App)', () => {
  it('Open on Agents opens Ada\'s page titled "Ada", with no picker, and the address says so', async () => {
    await mount(<App />, consoleFactory(alexWho, { email: 'alex', name: 'Alex', actor: 'user:alex', roles: ['admin'] }), 'http://console.test/?view=fleet');
    await waitFor(() => !!button('Open'), 'Agents with Ada\'s Open');
    await act(async () => button('Open')!.click());
    await waitFor(() => !!q('[data-screen-title]'), 'the agent page');
    assert.equal(q('[data-screen-title]')!.textContent, 'Ada');
    assert.equal(q('select[aria-label="Agent to talk to"]'), null, 'no picker');
    assert.match(window.location.search, /view=workbench&agent=ada&page=agent/);

    // The menu's Talk to an agent is the chat with the picker.
    await act(async () => sideButton('Talk to an agent')!.click());
    assert.equal(q('[data-screen-title]')!.textContent, 'Talk to an agent');
    assert.ok(q('select[aria-label="Agent to talk to"]'));
  });

  it('from the chat, the Agents menu item opens Agents with one click', async () => {
    const samWho: Whoami = { actor: 'user:sam', principal: 'user:sam', roles: ['viewer'], grants: [{ role: 'content-owner', scope: { kind: 'agent', id: 'ada' } }], privileges: { fleet: ['agents.read'], agents: { ada: ['agents.converse'] } } } as Whoami;
    await mount(<App />, consoleFactory(samWho, { email: 'sam', name: 'Sam', actor: 'user:sam', roles: ['viewer'] }), 'http://console.test/?view=workbench&agent=ada');
    await waitFor(() => !!q('[data-chat-panel="ada"]'), 'the chat with Ada');
    await act(async () => sideButton('Agents')!.click());
    await waitFor(() => /Agents/.test(title()) && !q('[data-chat-panel="ada"]'), 'Agents');
    assert.equal(q('[data-chat-panel="ada"]'), null, 'left the chat');
    assert.match(window.location.search, /view=fleet/);
  });

  it('Get started\'s Add an agent opens the Add an agent form with the first click', async () => {
    // A factory with no agent built yet: the step reads "Add your first agent" with the button Add an agent.
    const manager = { id: ADMITTED_AGENT_ID, name: 'Factory Manager', version: '1', state: 'SLEEPING', kind: 'builtin', houseStaff: true } as unknown as AgentRecord;
    await mount(<App />, consoleFactory(alexWho, { email: 'alex', name: 'Alex', actor: 'user:alex', roles: ['admin'] }, [manager]), 'http://console.test/?view=get-started');
    await waitFor(() => !!button('Add an agent'), 'Get started\'s Add an agent');
    await act(async () => button('Add an agent')!.click());
    await waitFor(() => !!q('[role="dialog"][aria-label="Add an agent"]'), 'the Add an agent form');
    assert.match(window.location.search, /view=fleet/);
    // Closed and opened again from the menu, Agents does not reopen the form by itself.
    await act(async () => (q('[role="dialog"] button[aria-label="Close"]') as HTMLButtonElement).click());
    await act(async () => sideButton('Get started')!.click());
    await act(async () => sideButton('Agents')!.click());
    assert.equal(q('[role="dialog"][aria-label="Add an agent"]'), null);
  });
});

describe('d5: the deployed message says what a deployed agent still needs (round 5 running-console check)', () => {
  it('an agent deployed with no budget is not called ready', () => {
    assert.equal(deployedText('Ada'), 'Ada is deployed and ready.');
    const noBudget = deployedText('Bo', 'No budget yet');
    assert.match(noBudget, /^Bo is deployed, but it has no budget yet, so it can't work\./);
    assert.doesNotMatch(noBudget, /ready/);
    assert.match(deployedText('Bo', 'Out of budget'), /budget is used up/);
    assert.equal(deployedText('Ada', 'Ready, idle'), 'Ada is deployed and ready.');
  });
});

// GAP-438 (d17 slice 2, demos d3 to d5): each person sees what is theirs. Sam is a fleet viewer who owns one agent, Ada.
// The console reads what he may do from whoami; the control plane still refuses anything he may not (it is the backstop).
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { AgentRecord, ModelsCatalogResponse } from '../api/types.js';
import type { Whoami } from '../auth/access-gate.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import { agentToTalkTo, cannotReason, cannotReasons, chatAgents, menuAllows, ownsAgent } from '../auth/privileges.js';
import { decideSummary } from '../auth/decide-model.js';
import { factoryApi } from '../api/client.js';
import { Sidebar } from '../components/Sidebar.js';
import { Header } from '../components/Header.js';
import { MENU_SCREENS, SCREEN_NAMES } from '../copy/screen-names.js';
import { FleetView } from './FleetView.js';
import { AgentWorkbench } from './AgentWorkbench.js';
import { ExecutiveOfficeView } from './ExecutiveOfficeView.js';
import { FinOpsView } from './FinOpsView.js';
import { ManagerGreeting } from './ManagerGreeting.js';
import { greetingPlan } from './tour-model.js';
import { ProfileView } from './ProfileView.js';

const noop = () => {};

/** Sam, as the factory's whoami answers for him: a fleet viewer who owns Ada (wake, chat, approve on Ada only). */
const sam: Whoami = {
  actor: 'user:sam',
  principal: 'user:sam',
  roles: ['viewer'],
  grants: [{ role: 'viewer', scope: { kind: 'fleet' } }, { role: 'content-owner', scope: { kind: 'agent', id: 'ada' } }],
  privileges: {
    fleet: ['agents.read', 'approvals.read', 'ledger.read', 'models.read', 'skills.read', 'spend.read', 'subscriptions.own', 'systems.read', 'triage.read'],
    agents: { ada: ['agents.converse', 'agents.models.set', 'agents.pause', 'agents.resume', 'agents.wake', 'approvals.decide', 'credentials.agent.set'] },
  },
};
const admin: Whoami = {
  actor: 'user:alex',
  principal: 'user:alex',
  roles: ['admin'],
  privileges: { fleet: ['agents.wake', 'agents.converse', 'approvals.decide', 'grants.manage', 'models.manage', 'registry.deploy', 'runs.cancel', 'agents.reset', 'agents.pause', 'agents.resume', 'agents.isolate'] },
};

const manager: AgentRecord = { id: 'house-manager', name: 'Factory Manager', version: '1.0.0', state: 'SLEEPING', model: 'test-small', houseStaff: true, owners: [] };
const builder: AgentRecord = { id: 'agent-builder', name: 'Agent Builder', version: '1.0.0', state: 'SLEEPING', model: 'test-small', houseStaff: true, owners: [] };
const ada: AgentRecord = { id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-small', owners: ['user:sam'], kind: 'personal' };
const fleet = [manager, builder, ada];
const names = { 'house-manager': 'Factory Manager', 'agent-builder': 'Agent Builder', ada: 'Ada' };

const as = (w: Whoami, node: React.ReactNode) => {
  const role = w.roles?.includes('admin') ? 'admin' : 'viewer';
  return (
    <AuthContext.Provider
      value={{
        user: { email: '', name: w.actor!.slice(5), actor: w.actor, roles: (w.roles ?? []) as never, provider: 'API key' },
        activeRole: role,
        setActiveRole: noop,
        isLoading: false,
        hasRole: (r) => role === 'admin' || r === 'viewer',
        whoami: w,
        actAs: null,
        setActAs: noop,
      }}
    >
      {node}
    </AuthContext.Provider>
  );
};
const render = (w: Whoami, node: React.ReactNode) => renderToStaticMarkup(as(w, node));
const menuLabels = (html: string): string[] =>
  [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => m[1].match(/<span>([^<]+)<\/span>/)?.[1]).filter((l): l is string => Boolean(l));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');

describe('GAP-438 d3: a viewer sees only their screens', () => {
  it("Sam's menu is Agents, Talk to an agent, Your profile, Costs and Approvals, and nothing that runs the factory", () => {
    const labels = menuLabels(render(sam, <Sidebar currentScreen="fleet" onSelectScreen={noop} pendingApprovalsCount={0} activeAgentsCount={0} agents={fleet} />));
    assert.deepEqual(labels, ['Agents', 'Talk to an agent', 'Your profile', 'Costs and budgets', 'Approvals']);
    for (const hidden of ['AI models', 'AI subscriptions', 'Connected services', 'Skills', 'Saved logins', 'Security', 'Problems', 'Activity log']) {
      assert.ok(!labels.includes(hidden), hidden);
    }
  });

  it('an admin still sees every menu item; the rule reads whoami, one helper for every screen', () => {
    const labels = menuLabels(render(admin, <Sidebar currentScreen="fleet" onSelectScreen={noop} pendingApprovalsCount={0} activeAgentsCount={0} />));
    assert.deepEqual(labels, MENU_SCREENS.map((id) => SCREEN_NAMES[id].label));
    assert.equal(menuAllows(sam, 'models'), false);
    assert.equal(menuAllows(sam, 'fleet'), true);
    assert.equal(menuAllows({ actor: 'user:pat', roles: ['operator'], privileges: { fleet: ['agents.wake'] } }, 'ledger'), true);
  });

  it("Sam's own keys and AI plan open from Your profile, so hiding Security and AI subscriptions takes nothing from him", () => {
    const html = renderToStaticMarkup(<ProfileView onOpenKeys={noop} onOpenOwnPlan={noop} />);
    assert.match(html, /data-testid="profile-own-tools"/);
    assert.match(html, /Your API keys and sessions/);
    assert.match(html, /Connect your own AI plan/);
  });

  it('Costs shows Sam no Edit price and no Stop spending; an admin sees both', async () => {
    const dom = installDom();
    const restore = stubCatalog();
    try {
      const samHtml = await mount(as(sam, <FinOpsView agents={[ada]} onRefresh={noop} />), () => /test-small/.test(document.body.innerHTML));
      assert.doesNotMatch(samHtml, /Edit price/);
      assert.doesNotMatch(samHtml, />Stop this agent(&#x27;|')s spending</);
      const adminHtml = await mount(as(admin, <FinOpsView agents={[ada]} onRefresh={noop} />), () => /Edit price/.test(document.body.innerHTML));
      assert.match(adminHtml, /Edit price/);
      assert.match(adminHtml, />Stop this agent(&#x27;|')s spending</);
    } finally {
      restore();
      void dom;
    }
  });

  it('AI models shows Sam no Add an AI provider, Set as Default or Retire, even from a link; an admin sees them', async () => {
    const dom = installDom();
    const restore = stubCatalog();
    try {
      const samHtml = await mount(as(sam, <ExecutiveOfficeView />), () => /test-big/.test(document.body.innerHTML));
      for (const b of ['Add an AI provider', 'Set as Default', '>Retire<']) assert.ok(!samHtml.includes(b), b);
      const adminHtml = await mount(as(admin, <ExecutiveOfficeView />), () => /Set as Default/.test(document.body.innerHTML));
      for (const b of ['Add an AI provider', 'Set as Default', '>Retire<']) assert.ok(adminHtml.includes(b), b);
    } finally {
      restore();
      void dom;
    }
  });
});

describe('GAP-438 d4: one plain role line', () => {
  it('the header has one role line, "Owner of Ada: ...", and no Real role line', () => {
    const html = render(sam, <Header onRefresh={noop} isRefreshing={false} agentNames={names} heads={[]} environmentLabel={null} />);
    const lines = [...html.matchAll(/data-testid="decide-summary"/g)];
    assert.equal(lines.length, 1);
    assert.match(html, /Owner of Ada: can chat with Ada and approve what Ada asks for/);
    assert.doesNotMatch(html, /Real role|real-role|for the whole factory|Agent owner/);
  });

  it('the header names how Sam signed in in words, never the raw id or the key type in capitals', () => {
    const html = render(sam, <Header onRefresh={noop} isRefreshing={false} agentNames={names} heads={[]} environmentLabel={null} />);
    assert.match(html, /signed in with a sign-in key/);
    assert.doesNotMatch(html, /user:sam|\(API KEY\)|uppercase tracking-wider hidden lg:inline/);
  });

  it('the welcome box and the side panel say what the header says', () => {
    const line = decideSummary(sam, names);
    const plan = greetingPlan({ whoami: sam, setupComplete: true, names });
    assert.ok(plan.offer.startsWith(`${line}.`), plan.offer);
    assert.doesNotMatch(plan.offer, /whole factory|Agent owner/);
    const greeting = renderToStaticMarkup(<ManagerGreeting whoami={sam} names={names} reducedMotion />);
    assert.match(text(greeting), /Owner of Ada: can chat with Ada and approve what Ada asks for/);
    const side = text(render(sam, <Sidebar currentScreen="fleet" onSelectScreen={noop} pendingApprovalsCount={0} activeAgentsCount={0} agents={fleet} />));
    assert.match(side, /Owner of Ada Can chat with Ada and approve what Ada asks for\./);
    assert.doesNotMatch(side, /Can look at agents, costs and the activity log, but not change them/);
  });

  it('"Your agent" marks only the agent Sam owns, not the Factory Manager', () => {
    assert.equal(ownsAgent(sam, ada), true);
    assert.equal(ownsAgent(sam, manager), false);
    const html = render(sam, <FleetView agents={[{ ...manager, houseStaff: false }, ada]} onSelectAgent={noop} onRefresh={noop} />);
    assert.equal([...html.matchAll(/>Your agent</g)].length, 1);
  });
});

describe('GAP-438 d5: Talk to an agent opens my agent; greyed buttons say why', () => {
  it('Talk to an agent opens the first agent the person may chat with', () => {
    assert.deepEqual(chatAgents(sam, fleet).map((a) => a.id), ['ada']);
    assert.equal(agentToTalkTo(sam, fleet), 'ada');
    assert.equal(agentToTalkTo(sam, fleet, 'house-manager'), 'ada');
    assert.equal(agentToTalkTo(admin, fleet, 'house-manager'), 'house-manager');
    assert.equal(agentToTalkTo(admin, fleet), 'house-manager');
  });

  it("Ada's chat has Send on for Sam; the Factory Manager's says why it is off", () => {
    const mine = render(sam, <AgentWorkbench agent={ada} agents={fleet} onSelectAgent={noop} onRefresh={noop} initialTab="terminal" />);
    assert.doesNotMatch(mine, /data-disabled-reason="chat"/);
    const sendOn = mine.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*<span>Send<\/span>/)?.[0] ?? '';
    assert.doesNotMatch(sendOn, /disabled=""/);
    const theirs = text(render(sam, <AgentWorkbench agent={manager} agents={fleet} onSelectAgent={noop} onRefresh={noop} initialTab="terminal" />));
    assert.match(theirs, /Only an admin or someone who runs every agent can chat with Factory Manager\./);
  });

  it("on Agents, Ada's Start now is on for her owner, and a control Sam can never use is not shown (GAP-456)", () => {
    // GAP-445: the Factory Manager and Agent Builder sit under Factory helpers, so they are read on All.
    const html = render(sam, <FleetView agents={fleet} onSelectAgent={noop} onRefresh={noop} initialCategory="ALL" />);
    const row = (name: string) => html.split('<tr').find((r) => r.includes(`<span>${name}</span>`) || r.includes(`<span>${name},`)) ?? '';
    const adaRow = row('Ada');
    assert.ok(adaRow, 'Ada row');
    const wake = adaRow.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*Start now<\/span>/)?.[0] ?? '';
    assert.ok(wake, 'Ada has a Start now button');
    assert.doesNotMatch(wake, /disabled=""/);
    // GAP-456 (d17 r5 d1): nothing greyed out with an admin-only reason: the controls are not there.
    assert.deepEqual([...html.matchAll(/<button[^>]*disabled=""[^>]*>/g)].map((m) => m[0]), [], 'no greyed control on Agents for Sam');
    assert.doesNotMatch(html, /data-disabled-reason/);
    assert.doesNotMatch(text(html), /Only an admin/);
    const managerRow = row('Factory Manager');
    assert.ok(managerRow, 'Factory Manager row');
    assert.doesNotMatch(managerRow, /Start now|>Pause</, 'no Start now or Pause on the Factory Manager for Sam');
    // Admin-only buttons are hidden, not greyed out.
    assert.doesNotMatch(html, /Configure Budget Limits/);
    // Slice 1's Add an agent reads the same helper (agents.create): hidden for Sam, shown for an admin who holds it.
    assert.doesNotMatch(html, /data-add-agent/);
    const adminHtml = render({ ...admin, privileges: { fleet: [...(admin.privileges?.fleet ?? []), 'agents.create'] } }, <FleetView agents={fleet} onSelectAgent={noop} onRefresh={noop} />);
    assert.match(adminHtml, /data-add-agent/);
  });

  it("GAP-456: Sam's working Ada shows no Reset (only an admin or operator may reset), and the summary counts her as Working", () => {
    // The factory reports a busy agent as WORKING (control plane), not RUNNING.
    const working = { ...ada, state: 'WORKING' as const };
    const html = render(sam, <FleetView agents={[manager, builder, working]} onSelectAgent={noop} onRefresh={noop} initialCategory="ALL" />);
    const adaRow = html.split('<tr').find((r) => r.includes('<span>Ada</span>')) ?? '';
    assert.match(adaRow, />Working</, 'the row says Working');
    assert.doesNotMatch(adaRow, /Reset/, 'no Reset for Sam');
    assert.match(adaRow, />Pause</, 'Sam may pause his own deployed Ada');
    assert.match(text(html), /Working now 1 Ready, idle: 2 \(costs nothing\)/, 'the summary counts the rows');
    // An admin sees Reset on the same row.
    const adminRow = render(admin, <FleetView agents={[working]} onSelectAgent={noop} onRefresh={noop} initialCategory="ALL" />);
    assert.match(adminRow, /<span>Reset<\/span>/);
  });

  it('a reason names who may: an owner for an agent that has one, only the fleet roles for house staff', () => {
    assert.equal(cannotReason('wake', ada), "Only an admin, someone who runs every agent, or Ada's owner can start Ada.");
    assert.equal(cannotReason('wake', manager), 'Only an admin or someone who runs every agent can start Factory Manager.');
    assert.equal(cannotReason('deploy', ada), 'Only an admin can turn on Ada.');
    assert.equal(cannotReasons(['wake', 'reset', 'deploy'], manager), 'Only an admin or someone who runs every agent can start or reset Factory Manager. Only an admin can turn on Factory Manager.');
  });
});

// --- a small DOM for the screens that load their data after mounting ---

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
});

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
  for (const key of ['window', 'document', 'HTMLElement', 'Node', 'MutationObserver', 'sessionStorage', 'localStorage'] as const) {
    try {
      (globalThis as Record<string, unknown>)[key] = dom.window[key];
    } catch {
      Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
    }
  }
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

function stubCatalog(): () => void {
  const catalog: ModelsCatalogResponse = {
    models: [
      { name: 'test-big', provider: 'openai', id: 'test-big', vendorId: 'openai', admittedAt: '2026-12-23T00:00:00.000Z', price: { inputPerMTok: 15, outputPerMTok: 75 } },
      { name: 'test-small', provider: 'openai', id: 'test-small', vendorId: 'openai', admittedAt: '2026-12-23T00:00:00.000Z', price: { inputPerMTok: 1, outputPerMTok: 5 } },
    ],
    staged: [],
    default: 'test-small',
    templates: {},
  };
  const api = factoryApi as unknown as Record<string, unknown>;
  const saved = { cat: api.getDynamicModelCatalog, spend: api.getSubscriptionSpend, providers: api.listModelProviders };
  api.getDynamicModelCatalog = async () => catalog;
  api.listModelProviders = async () => ({ providers: [] });
  api.getSubscriptionSpend = async () => {
    throw new Error('not used here');
  };
  return () => {
    api.getDynamicModelCatalog = saved.cat;
    api.listModelProviders = saved.providers;
    api.getSubscriptionSpend = saved.spend;
  };
}

async function mount(node: React.ReactNode, ready: () => boolean): Promise<string> {
  act(() => root?.unmount());
  const el = document.getElementById('root')!;
  root = createRoot(el);
  await act(async () => root!.render(node));
  const start = Date.now();
  while (!ready() && Date.now() - start < 2000) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  assert.ok(ready(), 'the screen loaded its data');
  return el.innerHTML;
}

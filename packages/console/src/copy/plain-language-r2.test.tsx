// GAP-448 (TSK-543), d17 round 2 demo d8: the last words in plain language. The plain-language guard renders the round 2
// screens a person met on the rerun, loaded with real-looking factory data (the Rules and Owners tabs, Costs as an admin
// and as a member, Approvals with a held post, its confirm box, after approving and on the Decided tab, a held model
// request, Get started, the budget editor and the member's Agents page), and fails on any banned term. Each #1398 phrase
// is checked gone and its plain replacement checked there. It runs in `npm test` and in scripts/conformance.sh.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { offences } from '@beercanlabs/factory-conformance/plain-language';
import type { AgentRecord, ApprovalItem } from '../api/types.js';
import { ADMITTED_AGENT_ID } from '../api/client.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { PolicyEditor } from '../components/PolicyEditor.js';
import { OwnersEditor } from '../components/OwnersEditor.js';
import { BudgetEditor } from '../components/BudgetEditor.js';
import { FinOpsView } from '../views/FinOpsView.js';
import { ApprovalsPanel } from '../views/ApprovalsView.js';
import { EGRESS_PAGE_INTRO } from '../views/approvals-model.js';
import { FleetView } from '../views/FleetView.js';
import { GetStartedPanel } from '../views/GetStartedView.js';
import { getStartedRows } from '../views/get-started-model.js';
import { FACTORY_MANAGER_ABOUT } from './plain-state.js';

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

const alex: Whoami = { actor: 'user:alex@example.com', roles: ['admin'], privileges: { fleet: ['agents.create', 'policy.set', 'registry.deploy', 'models.manage', 'registry.quarantine', 'registry.budget.set'] } };
const sam: Whoami = { actor: 'user:sam@example.com', roles: ['viewer'], privileges: { fleet: ['agents.read'], agents: { ada: ['agents.converse'] } } as never };
const as = (w: Whoami, node: React.ReactNode) => {
  const admin = w.roles?.includes('admin') ?? false;
  return (
    <AuthContext.Provider
      value={{
        user: { email: w.actor!.slice(5), name: admin ? 'Alex' : 'Sam', actor: w.actor, roles: (w.roles ?? []) as never, provider: 'API key' },
        activeRole: admin ? 'admin' : 'viewer',
        setActiveRole: () => {},
        isLoading: false,
        hasRole: (r) => admin || r === 'viewer',
        whoami: w,
        actAs: null,
        setActAs: () => {},
      }}
    >
      {node}
    </AuthContext.Provider>
  );
};

// The factory as the rerun met it: Ada (Sam's agent), the Factory Manager, a test-small model the control plane labels
// "test-small · OpenAI API", and connected services named after AI providers.
const ada: AgentRecord = {
  id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-small', kind: 'personal', createdFrom: 'configuration',
  activeOwnerPrincipalId: 'user:sam@example.com', owners: ['user:sam@example.com'],
  budgetUsd: { perDay: 5, perMonth: 150 }, spendLimitUsd: 5, spendLimitMonthlyUsd: 150, currentSpendUsd: 0.004, currentSpendMonthlyUsd: 0.004,
  budget: { standing: 'ok', window: null, spentUsd: 0.004, limitUsd: 150 },
} as AgentRecord;
const manager: AgentRecord = { id: ADMITTED_AGENT_ID, name: 'Factory Manager', version: '1.0.0', state: 'SLEEPING', model: 'test-small', houseStaff: true, budgetExempt: true, currentSpendUsd: 0.01, currentSpendMonthlyUsd: 0.02 } as AgentRecord;
const catalog = {
  models: [
    { name: 'test-small', id: 'test-small', provider: 'openai', vendorId: 'openai', credentialMode: 'api-key', displayLabel: 'test-small · OpenAI API', price: { inputPerMTok: 1, outputPerMTok: 5 } },
    { name: 'test-big', id: 'test-big', provider: 'openai', vendorId: 'openai', credentialMode: 'api-key', displayLabel: 'test-big · OpenAI API', price: { inputPerMTok: 15, outputPerMTok: 75 } },
  ],
  default: 'test-small',
};
const systems = ['Anthropic', 'Google Gemini', 'OpenAI', 'xAI (Grok)'].map((name) => ({ id: name.toLowerCase().replace(/\W+/g, '-'), name, status: 'approved' }));

const postBody = JSON.stringify({ commentary: 'Ask her anything about the project.', visibility: 'PUBLIC', lifecycleState: 'PUBLISHED' });
const heldPost: ApprovalItem = {
  approvalId: 'held-ada-post', agentId: 'ada', runId: 'run-ada', route: 'linkedin', tool: 'POST /rest/posts', argsSha256: 'abc', state: 'pending',
  requestedAt: '2026-12-24T12:08:57.000Z', kind: 'held',
  request: { method: 'POST', path: '/rest/posts', headers: { 'content-type': 'application/json', 'linkedin-version': '202601' }, body: postBody, bodyEncoding: 'utf8', preview: 'linkedin-post' },
};
const heldModelCall: ApprovalItem = {
  ...heldPost, approvalId: 'held-ada-mail', route: 'gmail', tool: 'POST /gmail/v1/users/me/messages/send',
  request: { method: 'POST', path: '/gmail/v1/users/me/messages/send', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: 'pat@example.com', subject: 'Project notes', body: 'Here are the notes.', attachments: [{ name: 'notes.txt' }] }), bodyEncoding: 'utf8' },
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
type Call = { method: string; url: string; body?: any };
const factory = (c: Call): Response => {
  if (c.url.endsWith('/agents/ada/policy') && c.method === 'GET') return json({ routes: ['models'], budgetUsd: { perDay: 5, perMonth: 150 } });
  if (c.url.endsWith('/agents/ada/models')) return json({ models: catalog.models, approvedModels: [], usesDefault: true, defaultModel: 'test-small' });
  if (c.url.endsWith('/agents/ada/config')) return json({ owners: ['user:sam@example.com'] });
  if (c.url.endsWith('/api/v1/models')) return json(catalog);
  if (c.url.endsWith('/api/v1/systems')) return json({ systems });
  if (c.url.endsWith('/subscriptions/spend')) return json({ month: '2026-12', agents: {}, connections: {} });
  if (/\/approvals\/[^/]+$/.test(c.url) && c.method === 'POST') return json({ ...heldPost, state: 'approved', delivered: 'run' });
  return json({});
};

let root: Root | undefined;
let originalFetch: typeof fetch | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  if (originalFetch) globalThis.fetch = originalFetch;
});

async function mount(node: React.ReactElement): Promise<void> {
  installDom();
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    factory({ method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined })) as typeof fetch;
  root = createRoot(document.getElementById('root')!);
  await act(async () => root!.render(node));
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
const page = () => document.body.innerHTML;
const words = () => document.body.textContent ?? '';
const button = (text: string) => [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === text) as HTMLButtonElement | undefined;
const clean = (where: string, html = page()) => assert.deepEqual(offences(where, html), [], `banned terms on ${where}`);

/** The #1398 phrases, none of which may be on any of these screens. */
const GONE = [/explicit model list/, /failback/i, /unprivileged/, /callers it recognises/, /Factory helpers have no budget/, /Show exact request/, /test-small · OpenAI API/, /POST \//];
const noneGone = (where: string) => {
  for (const re of GONE) assert.doesNotMatch(words(), re, `${where} still says ${re}`);
};

describe('d8 (GAP-448): the round 2 screens in plain words, with real data', () => {
  it('Rules: names the AI model connection apart from services called OpenAI or Anthropic, and says what the default is', async () => {
    await mount(as(alex, <PolicyEditor agent={ada} canEdit canDeploy onSetBudget={() => {}} />));
    await waitFor(() => document.querySelector('[data-connection="openai"]') !== null, 'the connections');
    clean('Rules tab');
    noneGone('Rules tab');
    const first = document.querySelector('[data-connection]')!;
    assert.equal(first.getAttribute('data-connection'), 'models', 'the AI model connection comes first');
    assert.match(first.textContent ?? '', /AI model connection.*How Ada thinks and replies/);
    assert.match(document.querySelector('[data-services-intro]')!.textContent ?? '', /Connected services: other systems Ada may reach directly.*Ada's AI model does not need these/);
    assert.match(words(), /No models are chosen for Ada, so it uses the factory's default model: test-small/);
    assert.match(words(), /which one it tries next when one fails, are set in the Models tab/);
  });

  it('Owners: says what owners get, and what everyone else gets, in plain words', async () => {
    await mount(as(alex, <OwnersEditor agent={ada} canEdit />));
    await waitFor(() => !words().includes('Loading owners'), 'the owners');
    clean('Owners tab');
    noneGone('Owners tab');
    assert.match(words(), /Anyone else who talks to Ada gets only what it offers everyone\. With no owners, nobody gets owner\s+access\./);
  });

  it('Costs, as an admin: helpers are named as built-in, a model says where it comes from, and Actions shows for the actions', async () => {
    await mount(as(alex, <FinOpsView agents={[ada, manager]} onRefresh={() => {}} />));
    await waitFor(() => words().includes('test-big'), 'the model prices');
    clean('Costs (admin)');
    noneGone('Costs (admin)');
    assert.match(words(), /The factory's built-in helpers, such as the Factory Manager, have no budget/);
    assert.match(words(), /From OpenAI/);
    assert.equal([...document.querySelectorAll('th')].filter((th) => th.textContent === 'Actions').length, 2, 'an admin acts in both tables');
  });

  it('Costs, as a member: no empty Actions column', async () => {
    await mount(as(sam, <FinOpsView agents={[ada]} onRefresh={() => {}} />));
    await waitFor(() => words().includes('test-big'), 'the model prices');
    clean('Costs (member)');
    noneGone('Costs (member)');
    assert.deepEqual([...document.querySelectorAll('th')].filter((th) => th.textContent === 'Actions'), [], 'Sam has no action in either table');
    const agentRow = document.querySelector('[data-spent="ada"]')!.closest('tr')!;
    const headers = agentRow.closest('table')!.querySelectorAll('th').length;
    assert.equal(agentRow.querySelectorAll('td').length, headers, 'each row has a cell per header, none empty for Actions');
  });

  it('Approvals: the confirm box names Ada, the heading changes once approved, and the Decided tab is plain', async () => {
    await mount(as(sam, <ApprovalsPanel approvals={[heldPost]} onRefresh={() => {}} canDecide agents={[ada, manager]} me={{ actor: sam.actor, name: 'Sam' }} loadAll={async () => [{ ...heldPost, state: 'consumed', decidedBy: sam.actor, decidedAt: '2026-12-24T12:10:00.000Z' }]} />));
    clean('Approvals (waiting)');
    noneGone('Approvals (waiting)');
    assert.match(words(), /Technical details/);
    assert.equal(document.querySelector('[data-raw-request]'), null, 'the exact request is not on the default view');

    await act(async () => button('Approve and post')!.click());
    await waitFor(() => /will send exactly what you reviewed/.test(words()), 'the confirm box');
    clean('Approvals confirm box');
    assert.match(words(), /Ada will send exactly what you reviewed/);
    assert.doesNotMatch(words(), /\bada will send/);

    const confirm = [...document.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === 'Approve and post').pop()!;
    await act(async () => confirm.click());
    await waitFor(() => /Approved\. The factory gives Ada your approval|Sent\. Ada sent it/.test(words()), 'the approved notice');
    clean('Approvals (after approving)');
    assert.equal(words().includes(EGRESS_PAGE_INTRO), false, 'the heading no longer says nothing here has been sent');
    assert.match(words(), /Nothing waiting for you/);

    await act(async () => [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === 'Decided')!.dispatchEvent(new window.Event('click', { bubbles: true })));
    await waitFor(() => document.querySelector('[data-testid="decided-entry"]') !== null, 'the Decided tab');
    clean('Approvals (Decided)');
    noneGone('Approvals (Decided)');
  });

  it('Approvals: a held request shows a plain summary; the exact request only behind Technical details', async () => {
    await mount(as(sam, <ApprovalsPanel approvals={[heldModelCall]} onRefresh={() => {}} canDecide agents={[ada]} />));
    clean('Approvals (held request)');
    noneGone('Approvals (held request)');
    const summary = document.querySelector('[data-request-summary]')!.textContent ?? '';
    assert.match(summary, /Ada asks to send something through Gmail\. Nothing is sent until you approve\./);
    assert.match(summary, /To.*pat@example\.com/);
    assert.match(summary, /Subject.*Project notes/);
    assert.match(summary, /It also sends: attachments\./);

    await act(async () => (document.querySelector('[data-technical-toggle]') as HTMLButtonElement).click());
    assert.match(document.querySelector('[data-raw-request]')!.textContent ?? '', /POST \/gmail\/v1\/users\/me\/messages\/send/, 'the exact request is there for an engineer who asks');
    assert.match(words(), /Hide technical details/);
  });

  it('Get started and the setup step say the Factory Manager is a built-in AI helper, not a person', () => {
    const html = renderToStaticMarkup(<GetStartedPanel rows={getStartedRows({ models: true }, [], 'has_default')} onAct={() => {}} />);
    assert.deepEqual(offences('Get started', html), []);
    assert.match(html.replace(/&#x27;/g, "'"), new RegExp(`data-row-about="manager-model"[^>]*>${FACTORY_MANAGER_ABOUT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  });

  it('the budget editor is plain', async () => {
    await mount(as(alex, <BudgetEditor agent={ada} onClose={() => {}} onSaved={() => {}} />));
    await waitFor(() => document.querySelector('#budget-amount-ada') !== null, 'the budget editor');
    clean('budget editor');
    noneGone('budget editor');
  });

  it("the member's Agents page names the Factory Manager as the built-in assistant, and each model by where it comes from", () => {
    for (const category of ['USER', 'HELPERS', 'ALL'] as const) {
      const html = renderToStaticMarkup(as(sam, <FleetView agents={[manager, ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialCategory={category} />));
      assert.deepEqual(offences(`member Agents page (${category})`, html), []);
      if (category !== 'USER') assert.match(html, /Factory Manager, built-in assistant/);
    }
  });
});

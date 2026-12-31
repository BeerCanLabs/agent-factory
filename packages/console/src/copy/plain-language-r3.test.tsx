// GAP-452 (TSK-547), d17 round 3 demo d7: ready means ready, and the last words go. The plain-language guard renders the
// round 3 screens (Get started, the Rules tab with its warning, the agent page's messages, the chat with My
// conversations, and Approvals once approved and once sent) plus the Agents page, the header and Costs, and fails on any
// banned term: the #1408 phrases, "Asleep" as a state, "today" for a daily budget and "v1.0.0" in the chat header. The
// ready-and-idle state reads "Ready, idle" in one calm colour everywhere, and every icon-only button has a name and a
// tooltip. Planting "Asleep" back as a state fails the guard naming the file. It runs in `npm test` and in
// scripts/conformance.sh.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { offences, sourceOffences } from '@beercanlabs/factory-conformance/plain-language';
import type { AgentRecord, ApprovalItem } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { Header } from '../components/Header.js';
import { PolicyEditor } from '../components/PolicyEditor.js';
import { PLACEMENT_STATE_LABELS } from '../components/fleet-model.js';
import { AgentWorkbench } from '../views/AgentWorkbench.js';
import { ApprovalsPanel } from '../views/ApprovalsView.js';
import { FinOpsView } from '../views/FinOpsView.js';
import { FleetView } from '../views/FleetView.js';
import { READY_IDLE, agentState, plainState } from './plain-state.js';
import { screens } from './screen-renders.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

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

const alex: Whoami = { actor: 'user:alex@example.com', roles: ['admin'], privileges: { fleet: ['agents.create', 'policy.set', 'registry.deploy', 'models.manage', 'registry.budget.set', 'agents.owners.set'] } };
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

// Ada as the walkthrough met her: version 1.0.0, a $5.00 daily budget and no monthly one.
const ada: AgentRecord = {
  id: 'ada', name: 'Ada', version: '1.0.0', state: 'PENDING_DEPLOY', model: 'test-small', createdFrom: 'configuration',
  owners: ['user:sam@example.com'], activeOwnerPrincipalId: 'user:sam@example.com',
  budgetUsd: { perDay: 5 }, spendLimitUsd: 5, currentSpendUsd: 0, currentSpendMonthlyUsd: 0,
  budget: { standing: 'ok', window: 'perDay', spentUsd: 0, limitUsd: 5 },
} as AgentRecord;
const readyAda: AgentRecord = { ...ada, state: 'SLEEPING' };

const postBody = JSON.stringify({ commentary: 'Ask her anything about the project.', visibility: 'PUBLIC', lifecycleState: 'PUBLISHED' });
const heldPost: ApprovalItem = {
  approvalId: 'held-ada-post', agentId: 'ada', runId: 'run-ada', route: 'linkedin', tool: 'POST /rest/posts', argsSha256: 'abc', state: 'pending',
  requestedAt: '2026-12-24T12:08:57.000Z', kind: 'held',
  request: { method: 'POST', path: '/rest/posts', headers: { 'content-type': 'application/json' }, body: postBody, bodyEncoding: 'utf8', preview: 'linkedin-post' },
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
type Call = { method: string; url: string; body?: any };
let routes: string[] = [];
let sent = false;
const factory = (c: Call): Response => {
  if (c.url.split('?')[0].endsWith('/agents/ada/policy') && c.method === 'GET') return json({ routes, budgetUsd: { perDay: 5 } });
  if (c.url.endsWith('/agents/ada/policy') && c.method === 'PUT') {
    routes = c.body.routes;
    return json(c.body);
  }
  if (c.url.endsWith('/agents/ada/models')) return json({ models: [], approvedModels: [], usesDefault: true, defaultModel: 'test-small' });
  if (c.url.endsWith('/agents/ada/config')) return json({ owners: ['user:sam@example.com'] });
  if (c.url.endsWith('/api/v1/models')) return json({ models: [{ name: 'test-small', id: 'test-small', provider: 'openai', vendorId: 'openai', price: { inputPerMTok: 1, outputPerMTok: 5 } }], default: 'test-small' });
  if (c.url.endsWith('/api/v1/systems')) return json({ systems: [] });
  if (c.url.endsWith('/subscriptions/spend')) return json({ month: '2026-12', agents: {}, connections: {} });
  if (c.url.endsWith('/registry/agents/ada/deploy')) return json({ ok: true });
  if (c.url.endsWith('/agents/ada/conversation-requests') && c.method === 'POST') return json({ ok: true, turnId: 'list-1' });
  if (c.url.includes('/agents/ada/replies')) return json({ replies: [{ seq: 7, turnId: 'list-1', runId: 'r1', content: JSON.stringify({ conversations: [] }), at: '2026-12-24T10:00:05.000Z', agentId: 'ada' }] });
  if (/\/approvals\/held-ada-post$/.test(c.url) && c.method === 'POST') return json({ ...heldPost, state: 'approved', delivered: 'run' });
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
const rerender = async (node: React.ReactElement) => act(async () => root!.render(node));

async function waitFor(check: () => boolean, what: string, ms = 4000) {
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
const words = () => document.body.textContent ?? '';
const button = (text: string | RegExp) =>
  [...document.querySelectorAll('button')].find((b) => (typeof text === 'string' ? (b.textContent ?? '').trim() === text : text.test(b.textContent ?? ''))) as HTMLButtonElement | undefined;
const clean = (where: string, html = document.body.innerHTML) => assert.deepEqual(offences(where, html), [], `banned terms on ${where}`);

/** The #1408 phrases, each gone from every screen here. */
const GONE = [
  /Complete unified view/, /system actors/, /standard program/, /register from code/, /Recorded as a new configuration version/,
  /approve anything except a hold/, /signed in with an API key/, /no outside access/, /\bv1\.0\.0\b/, /\bVendor\b/, /Edit Pricing/,
  /Factory Default Model/, /No monthly budget set/, /\b[Aa]sleep\b/,
];
const noneGone = (where: string, text: string) => {
  for (const re of GONE) assert.doesNotMatch(text, re, `${where} still says ${re}`);
};

/** Icon-only buttons in rendered HTML: buttons whose visible text is empty must carry an aria-label and a title. */
function unnamedIconButtons(html: string): string[] {
  const dom = new JSDOM(`<body>${html}</body>`);
  return [...dom.window.document.querySelectorAll('button')]
    .filter((b) => !(b.textContent ?? '').trim())
    .filter((b) => !b.getAttribute('aria-label') || !b.getAttribute('title'))
    .map((b) => b.outerHTML.slice(0, 120));
}

describe('d7 (GAP-452): the ready-and-idle state has one plain name', () => {
  it('every label for the stored and placed state reads "Ready, idle"', () => {
    assert.equal(READY_IDLE, 'Ready, idle');
    assert.equal(plainState('SLEEPING'), READY_IDLE);
    assert.equal(agentState(readyAda), READY_IDLE);
    assert.equal(PLACEMENT_STATE_LABELS.sleeping, READY_IDLE);
  });

  it('the Agents page: the pill reads "Ready, idle" in a calm colour, the summary names the daily budget, and every icon button has a name', () => {
    const html = renderToStaticMarkup(as(alex, <FleetView agents={[readyAda]} onSelectAgent={() => {}} onRefresh={() => {}} />));
    clean('Agents page', html);
    noneGone('Agents page', html);
    assert.match(html, /data-state-tone="calm"[^>]*>[\s\S]*?Ready, idle \(costs nothing\)/);
    assert.doesNotMatch(html.match(/data-state-tone="calm"[^>]*/)![0], /red|amber|emerald/, 'not an alarm colour');
    assert.match(html, /Ready, idle: 1 \(costs nothing\)/);
    assert.match(html, /Daily budgets: \$5\.00 a day/);
    assert.match(html, />Paused for safety</);
    assert.match(html, /Every agent in this factory/);
    assert.match(html, />Actions</);
    assert.deepEqual(unnamedIconButtons(html), [], 'every icon-only button has a name and a tooltip');
    assert.match(html, /aria-label="Open Ada"/);
  });

  it('the header: the bell, refresh and theme buttons have names and tooltips, and the sign-in line is plain', () => {
    const html = renderToStaticMarkup(as(alex, <Header onRefresh={() => {}} isRefreshing={false} onOpenUpdates={() => {}} updateCount={0} />));
    clean('header', html);
    noneGone('header', html);
    assert.deepEqual(unnamedIconButtons(html), []);
    for (const name of ['Agent updates', 'Refresh', 'Switch to (light|dark) mode']) assert.match(html, new RegExp(`aria-label="${name}"`));
    assert.match(html, /signed in with a sign-in key/);
  });

  it('Costs: one period word for a daily budget (today, since GAP-455), "Provider" and "Edit price"', async () => {
    await mount(as(alex, <FinOpsView agents={[readyAda]} onRefresh={() => {}} />));
    await waitFor(() => words().includes('test-small'), 'the model prices');
    clean('Costs');
    noneGone('Costs', words());
    // GAP-455 reversed GAP-452's period word: the factory counts a day by UTC calendar day, so a daily budget is "today".
    assert.match(words(), /left today/);
    assert.doesNotMatch(words(), /past 24 hours/, 'Costs never says "the past 24 hours" for the daily budget');
    assert.ok([...document.querySelectorAll('th')].some((th) => th.textContent === 'Provider'));
    assert.ok(button('Edit price'), 'the price button reads in sentence case');
  });
});

describe('d7 (GAP-452): the guard renders the round 3 screens', () => {
  it('Get started', () => {
    const html = screens['get-started']();
    assert.deepEqual(offences('Get started', html), []);
    noneGone('Get started', html);
  });

  it('the Rules tab with its warning, and its default model in sentence case', async () => {
    routes = [];
    await mount(as(alex, <PolicyEditor agent={ada} canEdit canDeploy />));
    await waitFor(() => q('[data-no-model-connection]') !== null, 'the warning');
    await act(async () => button('Save rules')!.click());
    await waitFor(() => q('[data-saved-without-models]') !== null, 'the warning after saving');
    clean('Rules tab (warning)');
    noneGone('Rules tab (warning)', words());
  });

  it('the agent page: the deploy message names "Ready, idle", the state is calm once ready, and the header shows no version', async () => {
    routes = ['models'];
    const page = (a: AgentRecord) => as(alex, <AgentWorkbench agent={a} agents={[a]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="status" unreadCount={0} />);
    await mount(page(ada));
    await act(async () => button(/^Deploy$/)!.click());
    await waitFor(() => q('[data-lifecycle-notice]') !== null, 'the deploy message');
    assert.match(q('[data-lifecycle-notice]')!.textContent ?? '', /Ada is being deployed\. It is ready when its state shows Ready, idle\./);
    clean('agent page (deploying)');
    noneGone('agent page (deploying)', words());
    await rerender(page(readyAda));
    // GAP-453 (d2): the progress message is replaced by the one plain message that Ada is deployed.
    await waitFor(() => (q('[data-lifecycle-notice]')?.textContent ?? '').startsWith('Ada is deployed and ready.'), 'the deployed message to replace it');
    assert.doesNotMatch(words(), /being deployed/);
    assert.equal(q('[data-agent-state="ada"]')!.textContent, READY_IDLE);
    assert.equal(q('[data-agent-state="ada"]')!.getAttribute('data-state-tone'), 'calm');
    assert.doesNotMatch(q('[data-agent-state="ada"]')!.className, /emerald|red|amber/);
    clean('agent page (ready)');
    noneGone('agent page (ready)', words());
  });

  it('the chat with My conversations', async () => {
    await mount(as(sam, <AgentWorkbench agent={{ ...readyAda, state: 'RUNNING' }} agents={[readyAda]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="terminal" />));
    await act(async () => button('My conversations')!.click());
    await waitFor(() => /Ada has no past conversations with you to list\./.test(words()), 'the conversations answer');
    clean('chat (My conversations)');
    noneGone('chat (My conversations)', words());
    assert.doesNotMatch(document.body.innerHTML, /v1\.0\.0/, 'the chat header shows no version number');
  });

  it('Approvals: nothing waiting is a neutral badge; approved, then sent, in plain words', async () => {
    sent = false;
    const loadAll = async () => [{ ...heldPost, state: sent ? ('consumed' as const) : ('approved' as const), decidedBy: sam.actor, decidedAt: '2026-12-24T12:10:00.000Z' }];
    await mount(as(sam, <ApprovalsPanel approvals={[heldPost]} onRefresh={() => {}} canDecide agents={[readyAda]} me={{ actor: sam.actor, name: 'Sam' }} loadAll={loadAll} recheckMs={40} />));
    assert.equal(q('[data-waiting-badge]')!.getAttribute('data-waiting-badge'), 'alert', 'one waiting is still called out');
    await act(async () => button('Approve and post')!.click());
    const confirm = [...document.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === 'Approve and post').pop()!;
    await act(async () => confirm.click());
    await waitFor(() => /^Approved\. The factory gives Ada your approval at once/.test(q('[data-decision-notice]')?.textContent ?? ''), 'the approved message');
    clean('Approvals (approved)');
    noneGone('Approvals (approved)', words());
    sent = true;
    await act(async () => [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === 'Decided')!.dispatchEvent(new window.Event('click', { bubbles: true })));
    await waitFor(() => /^Sent\. Ada sent it/.test(q('[data-decision-notice]')?.textContent ?? ''), 'the sent message');
    clean('Approvals (sent)');
    noneGone('Approvals (sent)', words());

    await rerender(as(sam, <ApprovalsPanel approvals={[]} onRefresh={() => {}} canDecide agents={[readyAda]} />));
    const badge = q('[data-waiting-badge]')!;
    assert.equal(badge.textContent?.trim(), '0 waiting');
    assert.equal(badge.getAttribute('data-waiting-badge'), 'neutral');
    assert.doesNotMatch(badge.className, /amber|orange|red/, '"0 waiting" is not an alert');
  });
});

/** Every non-test console source file under views, components, copy and auth, and App.tsx. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f) && p !== join(SRC, 'copy/screen-renders.tsx') ? [p] : [];
  });
}
function scanSources(read: (file: string) => string = (f) => readFileSync(f, 'utf8')): string[] {
  const files = [...['views', 'components', 'copy', 'auth'].flatMap((d) => sources(join(SRC, d))), join(SRC, 'App.tsx')];
  return files.flatMap((f) => sourceOffences(relative(SRC, f), read(f)));
}

describe('d7 (GAP-452): planting "Asleep" back fails the guard', () => {
  it('the console source names no "Asleep" and none of the #1408 phrases', () => {
    assert.deepEqual(scanSources(), []);
  });

  it('putting "Asleep" back as the state label fails, naming the file and line', () => {
    const file = join(SRC, 'copy/plain-state.ts');
    const original = readFileSync(file, 'utf8');
    assert.ok(original.includes('  SLEEPING: READY_IDLE,'), 'the plant site exists');
    const planted = original.replace('  SLEEPING: READY_IDLE,', "  SLEEPING: 'Asleep',");
    const line = planted.split('\n').findIndex((l) => l.includes("SLEEPING: 'Asleep'")) + 1;
    assert.deepEqual(scanSources((f) => (f === file ? planted : readFileSync(f, 'utf8'))), [`copy/plain-state.ts:${line}: old state word "Asleep"`]);
    // And on screen: a pill that says Asleep fails naming the screen.
    assert.deepEqual(offences('screen fleet', '<span>Asleep (costs nothing)</span>').map((f) => f.split(' in "')[0]), ['screen fleet: old state word "Asleep"']);
  });
});

// GAP-455 (TSK-550), d17 round 4 demo d5: the last unclear words go. The plain-language guard renders the round 4 screens
// (the chat header, the agent page, Get started, Approvals once approved and once decided, a daily budget on Costs, Agents
// and the agent page, the header and the AI models price table) and fails on any banned term, the #1414 phrases among them:
// "Logins ready", "Setting up", "Activity log: Not checked yet", "woken", "Decided shows it as", "not sent yet", the "Wake"
// button, "an admin or an operator", "Held by the factory", "past 24 hours", "does not check this yet" and "Active Model".
// A daily budget reads "$5.00 left today" and says the day resets at midnight UTC, because the factory counts spend by UTC
// calendar day (packages/budget/src/spend.ts). A screen that prices "per million tokens" also says what a token is. The
// Agents row's Pause and Open show their words. Planting "woken" back fails the guard naming the file. It runs in
// `npm test` and in scripts/conformance.sh.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { offences, sourceOffences, visibleText } from '@beercanlabs/factory-conformance/plain-language';
import type { AgentRecord, ApprovalItem } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { cannotReasons } from '../auth/privileges.js';
import { Header } from '../components/Header.js';
import { DAY_RESETS, TOKENS_EXPLAINED, budgetLines } from '../components/spend-model.js';
import { AgentWorkbench } from '../views/AgentWorkbench.js';
import { ApprovalsPanel } from '../views/ApprovalsView.js';
import { ExecutiveOfficeView } from '../views/ExecutiveOfficeView.js';
import { FinOpsView } from '../views/FinOpsView.js';
import { FleetView } from '../views/FleetView.js';
import { GetStartedPanel } from '../views/GetStartedView.js';
import { APPROVED_WAITING, EGRESS_PAGE_INTRO, decisionNotice, decisionResult, sendHint } from '../views/approvals-model.js';
import { defaultCandidate, getStartedRows, modelChoices } from '../views/get-started-model.js';
import { plainState } from './plain-state.js';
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

// Ada as the round 4 walkthrough met her: deployed, ready and idle, with a $5.00 daily budget and nothing spent today.
const ada: AgentRecord = {
  id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-small', createdFrom: 'configuration',
  owners: ['user:sam@example.com'], activeOwnerPrincipalId: 'user:sam@example.com',
  budgetUsd: { perDay: 5 }, spendLimitUsd: 5, currentSpendUsd: 0, currentSpendMonthlyUsd: 0,
  budget: { standing: 'ok', window: 'perDay', spentUsd: 0, limitUsd: 5 },
} as AgentRecord;
const manager = { ...ada, id: 'house-manager', name: 'Factory Manager', isBuiltin: true, category: 'builtin', owners: [], budgetUsd: undefined, spendLimitUsd: 0, budgetExempt: true } as unknown as AgentRecord;

const postBody = JSON.stringify({ commentary: 'Ask her anything about the project.', visibility: 'PUBLIC', lifecycleState: 'PUBLISHED' });
const heldPost: ApprovalItem = {
  approvalId: 'held-ada-post', agentId: 'ada', runId: 'run-ada', route: 'linkedin', tool: 'POST /rest/posts', argsSha256: 'abc', state: 'pending',
  requestedAt: '2026-12-25T12:08:57.000Z', kind: 'held',
  request: { method: 'POST', path: '/rest/posts', headers: { 'content-type': 'application/json' }, body: postBody, bodyEncoding: 'utf8', preview: 'linkedin-post' },
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const factory = (method: string, url: string): Response => {
  if (url.endsWith('/agents/ada/policy')) return json({ routes: ['models'], budgetUsd: { perDay: 5 } });
  if (url.endsWith('/agents/ada/models')) return json({ models: [], approvedModels: [], usesDefault: true, defaultModel: 'test-small' });
  if (url.endsWith('/agents/ada/config')) return json({ owners: ['user:sam@example.com'] });
  if (url.endsWith('/api/v1/models')) return json({ models: [{ name: 'test-small', id: 'test-small', provider: 'openai', vendorId: 'openai', price: { inputPerMTok: 1, outputPerMTok: 5 } }], default: 'test-small' });
  if (url.endsWith('/subscriptions/spend')) return json({ month: '2026-12', agents: {}, connections: {} });
  if (/\/approvals\/held-ada-post$/.test(url) && method === 'POST') return json({ ...heldPost, state: 'approved', delivered: 'run' });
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
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => factory(init?.method ?? 'GET', String(input))) as typeof fetch;
  root = createRoot(document.getElementById('root')!);
  await act(async () => root!.render(node));
}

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
const button = (text: string) => [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === text) as HTMLButtonElement | undefined;

/** The #1414 phrases, each gone from every screen here (the banned list holds them too). */
const GONE = [
  /Logins ready/, /\(Setting up\)/, /Activity log:/, /Not checked yet/, /\bwoken\b/, /Decided shows it as/, /not sent yet/, /\bWake\b/,
  /\ban operator\b/, /Held by the factory/, /past 24 hours/, /does not check this yet/, /\b[Aa]ctive [Mm]odel\b|ACTIVE MODEL/,
];

/** The guard on one rendered screen: no banned term, no #1414 phrase, and tokens explained wherever a price per million is. */
function guard(where: string, html: string) {
  assert.deepEqual(offences(where, html), [], `banned terms on ${where}`);
  const text = visibleText(html);
  for (const re of GONE) assert.doesNotMatch(text, re, `${where} still says ${re}`);
  if (/per million tokens/.test(text)) assert.match(text, /[Aa] token is (?:a small piece of text, )?about three quarters of a word/, `${where} prices per million tokens without saying what a token is`);
}

describe('d5 (GAP-455): the guard renders the round 4 screens', () => {
  it('the chat header (Sam, Ada ready and idle)', async () => {
    await mount(as(sam, <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="terminal" />));
    await waitFor(() => button('Send') !== undefined, 'the chat');
    guard('chat', document.body.innerHTML);
  });

  it('the agent page: a daily budget reads "today", and a house-staff reason names who may in plain words', async () => {
    await mount(as(alex, <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="status" unreadCount={0} />));
    await waitFor(() => /Ada/.test(words()), 'the agent page');
    guard('agent page', document.body.innerHTML);
    assert.match(words(), /\$0\.00 spent today/);
    const theirs = renderToStaticMarkup(as(sam, <AgentWorkbench agent={manager} agents={[manager]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="terminal" />));
    guard('Factory Manager chat (Sam)', theirs);
    assert.match(visibleText(theirs), /Only an admin or someone who runs every agent can chat with Factory Manager\./);
    assert.equal(cannotReasons(['wake'], ada), "Only an admin, someone who runs every agent, or Ada's owner can start Ada.");
  });

  it('Get started, with the model choice priced per million tokens and tokens explained', () => {
    const testSmall = { name: 'test-small', price: { inputPerMTok: 0.15, outputPerMTok: 0.6 } };
    const testBig = { name: 'test-big', price: { inputPerMTok: 3, outputPerMTok: 15 } };
    const rows = getStartedRows({}, [], 'no_default', { candidate: defaultCandidate([testBig, testSmall]), choices: modelChoices([testBig, testSmall]) });
    const html = renderToStaticMarkup(<GetStartedPanel rows={rows} onAct={() => {}} />);
    guard('Get started (model choice)', html);
    assert.match(visibleText(html), /per million tokens/);
    assert.ok(visibleText(html).includes(TOKENS_EXPLAINED));
    const checks = screens['get-started']();
    guard('Get started (checks)', checks);
    assert.match(visibleText(checks), /Backups: not on this list of checks yet, so check it yourself\./);
  });

  it('Approvals: approved says when the post goes and where to check, then Sent once the factory records it', async () => {
    assert.equal(decisionResult({ ...heldPost, state: 'approved' }).label, APPROVED_WAITING);
    assert.doesNotMatch(EGRESS_PAGE_INTRO, /Held by the factory/);
    for (const delivered of [undefined, 'mailbox', 'run', 'not_delivered']) {
      const line = decisionNotice({ decision: 'approve', approval: heldPost, decisionHold: false, who: 'Ada', delivered });
      // GAP-456: the banner is "Approved. " and the Decided card's one sentence (sendHint).
      assert.equal(line, `Approved. ${sendHint('Ada', delivered)}`, 'the banner says the card\'s sentence');
      assert.match(line, /the Decided tab checks every 10 seconds and shows Sent once it has gone\./, 'where to check');
      guard(`approve notice (${delivered})`, `<p>${line}</p>`);
    }
    assert.equal(
      sendHint('Ada'),
      'The factory gives Ada your approval at once, starting Ada if it is not working, and Ada sends it then. Until it has gone it shows as Approved, waiting to send; the Decided tab checks every 10 seconds and shows Sent once it has gone.',
    );

    let sent = false;
    const loadAll = async () => [{ ...heldPost, state: sent ? ('consumed' as const) : ('approved' as const), decidedBy: sam.actor, decidedAt: '2026-12-25T12:10:00.000Z' }];
    await mount(as(sam, <ApprovalsPanel approvals={[heldPost]} onRefresh={() => {}} canDecide agents={[ada]} me={{ actor: sam.actor, name: 'Sam' }} loadAll={loadAll} recheckMs={40} />));
    guard('Approvals (waiting)', document.body.innerHTML);
    await act(async () => button('Approve and post')!.click());
    const confirm = [...document.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === 'Approve and post').pop()!;
    await act(async () => confirm.click());
    await waitFor(() => /^Approved\. The factory gives Ada your approval at once/.test(q('[data-decision-notice]')?.textContent ?? ''), 'the approved message');
    guard('Approvals (approved)', document.body.innerHTML);
    await act(async () => [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === 'Decided')!.dispatchEvent(new window.Event('click', { bubbles: true })));
    await waitFor(() => q('[data-send-hint="held-ada-post"]') !== null, 'the where-to-check line on the Decided entry');
    assert.equal(q('[data-send-hint="held-ada-post"]')!.textContent, sendHint('Ada'));
    guard('Approvals (decided, waiting to send)', document.body.innerHTML);
    sent = true;
    await waitFor(() => q('[data-send-hint="held-ada-post"]') === null && /^Sent\. Ada sent it/.test(q('[data-decision-notice]')?.textContent ?? ''), 'Sent');
    guard('Approvals (sent)', document.body.innerHTML);
  });

  it('a daily budget on Costs reads "$5.00 left today" and says the day resets at midnight UTC', async () => {
    const [day] = budgetLines(ada);
    assert.equal(day.leftText, '$5.00 left today');
    assert.equal(DAY_RESETS, 'The day resets at midnight UTC.');
    await mount(as(alex, <FinOpsView agents={[ada]} onRefresh={() => {}} />));
    await waitFor(() => words().includes('test-small'), 'the model prices');
    guard('Costs', document.body.innerHTML);
    const cell = q('[data-headroom="ada"]')!.textContent ?? '';
    assert.match(cell, /\$5\.00 left today/);
    assert.match(cell, /The day resets at midnight UTC\./);
    assert.match(q('[data-testid="costs-day-total"]')!.textContent ?? '', /\$0\.00 today\. The day resets at midnight UTC\./);
  });

  it('Agents: plain row words, and Pause and Open show their words to a sighted reader', () => {
    const html = renderToStaticMarkup(as(alex, <FleetView agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} outstandingCredentials={{ ada: 0 }} />));
    guard('Agents', html);
    const dom = new JSDOM(`<body>${html}</body>`).window.document;
    for (const name of ['Pause Ada', 'Open Ada']) {
      const b = dom.querySelector(`button[aria-label="${name}"]`);
      assert.ok(b, `${name} button`);
      assert.equal((b!.textContent ?? '').trim(), name.split(' ')[0], `${name} shows its word`);
    }
    assert.ok([...dom.querySelectorAll('button')].some((b) => (b.textContent ?? '').trim() === 'Start now'), 'the ready agent offers Start now, not Wake');
    assert.ok([...dom.querySelectorAll('th')].some((th) => th.textContent === 'AI model'));
    assert.equal(plainState('DEPLOYING'), 'Being deployed');
    assert.equal(plainState('PENDING_BUDGET'), 'Not deployed');
  });

  it('the header: the activity log check in plain words', () => {
    const html = renderToStaticMarkup(as({ ...alex, privileges: { fleet: [...(alex.privileges?.fleet ?? []), 'ledger.read'] } }, <Header onRefresh={() => {}} isRefreshing={false} />));
    guard('header', html);
    assert.match(html, />Activity log</);
    assert.match(html, />not checked for changes</);
    assert.match(html, />Check for changes</);
  });

  it('AI models: the price table says what a token is', () => {
    const html = screens.models();
    guard('AI models', html);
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

describe('d5 (GAP-455): planting "woken" back fails the guard', () => {
  it('the console source names none of the #1414 phrases', () => {
    assert.deepEqual(scanSources(), []);
  });

  it('putting "woken" back in the approval message fails, naming the file and line', () => {
    const file = join(SRC, 'views/approvals-model.ts');
    const original = readFileSync(file, 'utf8');
    const site = '? `${who} was started to send it`';
    assert.ok(original.includes(site), 'the plant site exists');
    const planted = original.replace(site, '? `${who} was woken with it`');
    const line = planted.split('\n').findIndex((l) => l.includes('was woken with it')) + 1;
    assert.deepEqual(scanSources((f) => (f === file ? planted : readFileSync(f, 'utf8'))), [`views/approvals-model.ts:${line}: last words "woken"`]);
    // And on screen: an approval banner that says woken fails naming the screen.
    assert.deepEqual(offences('screen approvals', '<p>Approved. Ada will send it; Ada was woken with it.</p>').map((f) => f.split(' in "')[0]), ['screen approvals: last words "woken"']);
  });
});

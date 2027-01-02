// GAP-459 (TSK-554), d17 round 5 demo d6: the last unclear words go. The plain-language guard renders the round 5 screens
// (Agents with the factory's own test agents shown, the agent Status tab, Get started, Costs and the Add an agent form) and
// fails on any banned term, the #1419 phrases among them: "allows only what an admin granted; it never holds the real
// keys", "Show test fixtures", "made in the console", "Connect Slack, Discord or Buzz" and "Budget (USD), needed to work".
// Chuck Finley keeps his job label "Cloud FinOps" (Dale chose it) with a plain line of what he does; Buzz is named as one
// of the chat apps the factory supports; the machine id shows only to people who run the factory, labelled "ID"; Costs
// gives a rough price for one chat message beside the prices per million tokens; and the Add an agent form says what
// happens when the budget is left empty. Planting "test fixtures" back fails the guard naming the file. It runs in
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
import type { AgentRecord } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { MESSAGE_ESTIMATE_NOTE, perMessageText } from '../components/spend-model.js';
import { AgentWorkbench } from '../views/AgentWorkbench.js';
import { FinOpsView } from '../views/FinOpsView.js';
import { FleetView } from '../views/FleetView.js';
import { GetStartedPanel } from '../views/GetStartedView.js';
import { getStartedRows } from '../views/get-started-model.js';
import { FINLEY_ABOUT } from './plain-state.js';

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

// Ada as the round 4 walkthrough met her: made from settings in the console, deployed, ready and idle, $5.00 a day.
const ada: AgentRecord = {
  id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-small', createdFrom: 'configuration',
  owners: ['user:sam@example.com'], activeOwnerPrincipalId: 'user:sam@example.com',
  budgetUsd: { perDay: 5 }, spendLimitUsd: 5, currentSpendUsd: 0, currentSpendMonthlyUsd: 0,
  budget: { standing: 'ok', window: 'perDay', spentUsd: 0, limitUsd: 5 },
} as AgentRecord;
const echo = { ...ada, id: 'echo-agent', name: 'Echo Agent', fixture: true, owners: [], createdFrom: undefined } as unknown as AgentRecord;
const summarizer = { ...echo, id: 'llm-summarizer', name: 'LLM Summarizer' } as AgentRecord;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
// The factory's real shapes: GET /api/v1/models lists each model with its price per million tokens (inputPerMTok).
const factory = (url: string): Response => {
  if (url.endsWith('/agents/ada/policy')) return json({ routes: ['models'], budgetUsd: { perDay: 5 } });
  if (url.endsWith('/agents/ada/models')) return json({ models: [], approvedModels: [], usesDefault: true, defaultModel: 'test-small' });
  if (url.endsWith('/agents/ada/config')) return json({ owners: ['user:sam@example.com'] });
  if (url.endsWith('/api/v1/models'))
    return json({
      models: [
        { name: 'test-small', id: 'test-small', provider: 'openai', vendorId: 'openai', price: { inputPerMTok: 1, outputPerMTok: 5 } },
        { name: 'test-big', id: 'test-big', provider: 'openai', vendorId: 'openai', price: { inputPerMTok: 15, outputPerMTok: 75 } },
      ],
      default: 'test-small',
    });
  if (url.endsWith('/subscriptions/spend')) return json({ month: '2026-12', agents: {}, connections: {} });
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
  globalThis.fetch = (async (input: RequestInfo | URL) => factory(String(input))) as typeof fetch;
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

/** The #1419 phrases, each gone from every screen here (the banned list holds them too). */
const GONE = [/admin granted/, /the real keys/, /test fixtures/i, /made in the console/, /Connect Slack, Discord or Buzz/, /needed to work/];

/** The guard on one rendered screen: no banned term and no #1419 phrase. */
function guard(where: string, html: string) {
  assert.deepEqual(offences(where, html), [], `banned terms on ${where}`);
  const text = visibleText(html);
  for (const re of GONE) assert.doesNotMatch(text, re, `${where} still says ${re}`);
}

describe('d6 (GAP-459): the guard renders the round 5 screens', () => {
  it('Agents with the test agents shown: plain toggle and chip, the machine id labelled and only for people who run the factory', () => {
    const fleet = (w: Whoami) => renderToStaticMarkup(as(w, <FleetView agents={[ada, echo, summarizer]} onSelectAgent={() => {}} onRefresh={() => {}} showFixtures onShowFixturesChange={() => {}} />));
    const admin = fleet(alex);
    guard('Agents (Alex)', admin);
    const text = visibleText(admin);
    assert.match(text, /Show built-in test agents \(2\)/);
    assert.match(text, /Built here/);
    assert.match(text, /ID:\s+ada\b/);
    const member = fleet(sam);
    guard('Agents (Sam)', member);
    assert.doesNotMatch(visibleText(member), /ID: |\bhouse-manager\b/, 'a member sees no machine ids');
  });

  it('the agent Status tab says in plain words what Ada may reach and who keeps the keys', async () => {
    await mount(as(alex, <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="status" unreadCount={0} />));
    await waitFor(() => /keeps the passwords and keys/.test(words()), 'the Status tab');
    guard('agent Status tab', document.body.innerHTML);
    assert.match(words(), /It can reach only the outside services an admin allows on its Rules tab, always through the factory\. The factory keeps the passwords and keys for those services, so the agent never sees them\./);
  });

  it('Get started: Chuck Finley keeps his job label with a plain line, and Buzz is named as a chat app', () => {
    const html = renderToStaticMarkup(<GetStartedPanel rows={getStartedRows({}, [], 'no_model')} onAct={() => {}} />);
    guard('Get started', html);
    const text = visibleText(html);
    assert.match(text, /Turn on Chuck Finley, Cloud FinOps/);
    assert.ok(text.includes(FINLEY_ABOUT), 'what Chuck does, beside his name');
    assert.match(FINLEY_ABOUT, /keeps an eye on cloud costs/);
    assert.match(text, /Connect a chat app: Slack, Discord or Buzz/);
  });

  it('Costs: each model price has a rough price for one chat message beside it', async () => {
    assert.equal(perMessageText({ inputPerMTok: 1, outputPerMTok: 5 }), 'Less than 1 cent');
    assert.equal(perMessageText({ inputPerMTok: 15, outputPerMTok: 75 }), 'About $0.07');
    assert.equal(perMessageText(undefined), 'No price set');
    await mount(as(sam, <FinOpsView agents={[ada]} onRefresh={() => {}} />));
    await waitFor(() => q('[data-per-message="test-big"]') !== null, 'the model prices');
    guard('Costs', document.body.innerHTML);
    assert.ok([...document.querySelectorAll('th')].some((th) => th.textContent === 'One chat message, roughly'));
    assert.equal(q('[data-per-message="test-small"]')!.textContent, 'Less than 1 cent');
    assert.equal(q('[data-per-message="test-big"]')!.textContent, 'About $0.07');
    assert.ok(words().includes(MESSAGE_ESTIMATE_NOTE));
  });

  it('the Add an agent form says what happens when the budget is left empty', async () => {
    await mount(as(alex, <FleetView agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} />));
    await act(async () => button('Add an agent')!.click());
    await waitFor(() => q('#add-agent-budget') !== null, 'the budget field');
    guard('Add an agent', document.body.innerHTML);
    assert.equal(q('label[for="add-agent-budget"]')!.textContent, 'Budget (USD)');
    assert.equal(
      q('[data-add-agent-budget-needed]')!.textContent,
      'The agent needs a budget to work. Left empty, it is added with no budget: it shows No budget yet and waits, doing nothing, until someone sets one on its page.',
    );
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

describe('d6 (GAP-459): planting "test fixtures" back fails the guard', () => {
  it('the console source names none of the #1419 phrases', () => {
    assert.deepEqual(scanSources(), []);
  });

  it('putting "Show test fixtures" back on Agents fails, naming the file and line', () => {
    const file = join(SRC, 'views/FleetView.tsx');
    const original = readFileSync(file, 'utf8');
    const site = '<span>Show built-in test agents ({fixtureCount})</span>';
    assert.ok(original.includes(site), 'the plant site exists');
    const planted = original.replace(site, '<span>Show test fixtures ({fixtureCount})</span>');
    const line = planted.split('\n').findIndex((l) => l.includes('<span>Show test fixtures')) + 1;
    assert.deepEqual(scanSources((f) => (f === file ? planted : readFileSync(f, 'utf8'))), [`views/FleetView.tsx:${line}: round 5 words "test fixtures"`]);
    // And on screen: an Agents page that says it fails naming the screen.
    assert.deepEqual(offences('screen Agents', '<label>Show test fixtures (2)</label>').map((f) => f.split(' in "')[0]), ['screen Agents: round 5 words "test fixtures"']);
  });
});

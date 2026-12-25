// GAP-453 (TSK-548), d17 round 4 demos d1 and d2 (issue #1412). d1: after the agent replies, the chat header reads the
// agent again and keeps reading it while it shows Working, so it says Ready, idle with Agents within a few seconds, with
// no reload and without leaving the chat. d2: right after Save owners the header says "Owned by Sam", even while the
// sign-in still carries the owner grant the save moved; a finished deploy leaves one plain message in the page's one
// notice, which goes when dismissed or replaced by the next action. Driven through the real components, with the
// page's fleet read (App's loadData) played by a parent that reads /registry/agents from a fetch stub.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act, useState } from 'react';
import type { Root } from 'react-dom/client';
import type { AgentRecord, ConsoleReplyItem } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { factoryApi } from '../api/client.js';
import { READY_IDLE } from '../copy/plain-state.js';
import { AgentWorkbench, deployedText, STATE_REREAD_MS } from './AgentWorkbench.js';
import { FleetView } from './FleetView.js';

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
const button = (text: string | RegExp) =>
  [...document.querySelectorAll('button')].find((b) => (typeof text === 'string' ? (b.textContent ?? '').includes(text) : text.test(b.textContent ?? ''))) as HTMLButtonElement | undefined;
function type(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

/** App's part: one fleet read feeds the agent page and Agents; onRefresh reads it again, as loadData does. */
const Page: React.FC<{ start: AgentRecord; who: Whoami; name: string; role: 'admin' | 'viewer'; tab?: 'terminal' | 'owners' | 'status'; withAgents?: boolean }> = ({ start, who, name, role, tab, withAgents }) => {
  const [agents, setAgents] = useState<AgentRecord[]>([start]);
  const onRefresh = () => void factoryApi.listAgents().then(setAgents);
  const agent = agents.find((a) => a.id === start.id) ?? start;
  return (
    <AuthContext.Provider value={auth(who, name, role)}>
      <AgentWorkbench agent={agent} agents={agents} onSelectAgent={() => {}} onRefresh={onRefresh} initialTab={tab} unreadCount={0} />
      {withAgents && (
        <div data-agents-list>
          <FleetView agents={agents} onSelectAgent={() => {}} onRefresh={onRefresh} initialCategory="ALL" />
        </div>
      )}
    </AuthContext.Provider>
  );
};

const sam: Whoami = { actor: 'user:sam', roles: ['viewer'], privileges: { fleet: ['agents.read'], agents: { ada: ['agents.converse'] } } as never };

describe('d1: the chat header follows the agent', () => {
  it('after Ada replies it reads her again while she shows Working, and says Ready, idle with Agents, with no reload', async () => {
    // The factory: Ada answers while still Working, and goes back to Ready, idle a few seconds later (as the compose factory does).
    let state: AgentRecord['state'] = 'SLEEPING';
    let fleetReads = 0;
    let replied = false;
    const record = (): AgentRecord => ({ id: 'ada', name: 'Ada', version: '1', state, model: 'test-big', activeOwnerPrincipalId: 'user:sam' } as AgentRecord);
    const reply: ConsoleReplyItem = { seq: 1, at: new Date().toISOString(), content: 'Tokens are counted.', turnId: 't1', agentId: 'ada' } as ConsoleReplyItem;
    const calls = await mount(<Page start={record()} who={sam} name="Sam" role="viewer" tab="terminal" withAgents />, (c) => {
      if (c.url.endsWith('/agents/ada/conversation') && c.method === 'POST') {
        state = 'WORKING';
        return json({ ok: true, woke: true, turnId: 't1', runId: 'r1' });
      }
      if (c.url.includes('/agents/ada/replies')) {
        if (state === 'WORKING' && !replied) {
          replied = true;
          return json({ replies: [reply] });
        }
        return json({ replies: [] });
      }
      if (c.url.endsWith('/registry/agents')) {
        fleetReads += 1;
        // The read right after the reply still says Working; she is Ready, idle by the next one.
        if (replied && fleetReads > 2) state = 'SLEEPING';
        return json([record()]);
      }
      return undefined;
    });
    const header = () => q('[data-entry-kind="info"]')?.textContent ?? '';
    const agentsSays = () => q('[data-agents-list]')?.textContent ?? '';

    const input = q('input[placeholder^="Message "]') as HTMLInputElement;
    await act(async () => type(input, 'hello'));
    await act(async () => input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    await waitFor(() => header().includes('Ada: Working.'), 'the header to say Working');
    await waitFor(() => (document.body.textContent ?? '').includes('Tokens are counted.'), 'her reply');
    assert.ok(header().includes('Ada: Working.'), 'she is still Working when the reply lands');

    // No reload, still on the chat: within a few seconds both say Ready, idle.
    await waitFor(() => header().includes(`Ada: ${READY_IDLE}.`), 'the header to say Ready, idle', STATE_REREAD_MS * 3);
    assert.ok(agentsSays().includes(`${READY_IDLE} (costs nothing)`), 'Agents agrees');
    assert.ok(agentsSays().includes('Working now0'), 'Agents counts nobody Working');
    assert.ok(q('[data-chat-panel="ada"]'), 'never left the chat');
    const reads = calls.filter((c) => c.url.endsWith('/registry/agents')).length;
    assert.ok(reads >= 3, `read again after the reply and while Working (${reads} reads)`);

    // Ready, idle: it stops reading again.
    await act(async () => new Promise((r) => setTimeout(r, STATE_REREAD_MS + 500)));
    assert.equal(calls.filter((c) => c.url.endsWith('/registry/agents')).length, reads, 'no more reads once she is Ready, idle');
  });
});

describe('d2: the agent page shows saved changes at once', () => {
  // Alex added Ada, so the factory gave him her owner grant; his sign-in still carries it after the save moves it to Sam.
  const alexWho: Whoami = {
    actor: 'user:alex',
    principal: 'user:alex',
    roles: ['admin'],
    grants: [
      { role: 'admin', scope: { kind: 'fleet' } },
      { role: 'content-owner', scope: { kind: 'agent', id: 'ada' } },
    ],
    privileges: { fleet: ['agents.create', 'policy.set', 'registry.deploy', 'registry.budget.set', 'agents.owners.set'] },
  } as Whoami;

  it('the header says "Owned by Sam" right after Save owners, though the sign-in still holds the old owner grant', async () => {
    // As the factory lists her: no owners list, the active owner only.
    let active = 'user:alex';
    let owners = ['user:alex'];
    const record = (): AgentRecord => ({ id: 'ada', name: 'Ada', version: '1', state: 'PENDING_DEPLOY', kind: 'personal', activeOwnerPrincipalId: active } as AgentRecord);
    let staleEvents = 0;
    await mount(<Page start={record()} who={alexWho} name="Alex" role="admin" tab="owners" />, (c) => {
      if (c.url.endsWith('/agents/ada/config')) return json({ owners });
      if (c.url.endsWith('/agents/ada/owners') && c.method === 'PUT') {
        owners = c.body.owners;
        active = owners[0];
        return json({ owners });
      }
      if (c.url.endsWith('/registry/agents')) return json([record()]);
      return undefined;
    });
    window.addEventListener('factory-grants-stale', () => (staleEvents += 1));
    await waitFor(() => !!button('Save owners'), 'the owners');
    assert.equal(q('[data-owner-label="ada"]')!.textContent, 'Your agent');

    await act(async () => (q('button[aria-label="Remove alex"]') as HTMLButtonElement).click());
    await act(async () => type(q('[aria-label="Owner\'s email or user name"]') as HTMLInputElement, 'sam'));
    await act(async () => button(/^Add$/)!.click());
    await act(async () => button('Save owners')!.click());
    await waitFor(() => q('[data-owner-label="ada"]')!.textContent === 'Owned by Sam', 'the header to say Owned by Sam', 1000);
    assert.equal(staleEvents, 1, 'the sign-in is read again, so Agents follows too');
    // Still true once the fleet read lands.
    await act(async () => new Promise((r) => setTimeout(r, 100)));
    assert.equal(q('[data-owner-label="ada"]')!.textContent, 'Owned by Sam');
  });

  it('deploying ends with one plain message that Ada is deployed and ready; it goes when dismissed or replaced', async () => {
    let state: AgentRecord['state'] = 'PENDING_DEPLOY';
    let deployedAt = 0;
    const record = (): AgentRecord =>
      ({ id: 'ada', name: 'Ada', version: '1', state, kind: 'personal', activeOwnerPrincipalId: 'user:sam', budgetUsd: { perDay: 5 }, spendLimitUsd: 5, budget: { standing: 'ok', window: 'perDay', spentUsd: 0, limitUsd: 5 } } as AgentRecord);
    await mount(<Page start={record()} who={alexWho} name="Alex" role="admin" tab="status" />, (c) => {
      if (c.url.endsWith('/registry/agents/ada/deploy')) {
        state = 'DEPLOYING';
        deployedAt = Date.now();
        return json({ ok: true });
      }
      if (c.url.endsWith('/registry/agents')) {
        // The factory finishes the deploy a moment later; the page reads it again by itself.
        if (state === 'DEPLOYING' && Date.now() - deployedAt > 500) state = 'SLEEPING';
        return json([record()]);
      }
      return undefined;
    });
    const notices = () => [...document.querySelectorAll('[data-lifecycle-notice]')].map((n) => n.textContent ?? '');
    await act(async () => button(/^Deploy$/)!.click());
    await waitFor(() => notices().some((t) => /being deployed/.test(t)), 'the progress message');

    await waitFor(() => notices().some((t) => t.includes(deployedText('Ada'))), 'the deployed message', STATE_REREAD_MS * 3);
    assert.equal(deployedText('Ada'), 'Ada is deployed and ready.');
    assert.equal(notices().length, 1, 'one message');
    assert.doesNotMatch(document.body.textContent ?? '', /being deployed/);
    assert.equal(q('[data-agent-state="ada"]')!.textContent, READY_IDLE);

    // Read: dismissed, it goes.
    await act(async () => (q('[data-lifecycle-notice] button[aria-label="Dismiss"]') as HTMLButtonElement).click());
    assert.equal(notices().length, 0);
  });

  it('the deployed message goes when the next action replaces it', async () => {
    const start = { id: 'ada', name: 'Ada', version: '1', state: 'DEPLOYING', kind: 'personal', activeOwnerPrincipalId: 'user:sam', budgetUsd: { perDay: 5 }, spendLimitUsd: 5, budget: { standing: 'ok', window: 'perDay', spentUsd: 0, limitUsd: 5 } } as AgentRecord;
    const view = (agent: AgentRecord) => (
      <AuthContext.Provider value={auth(alexWho, 'Alex', 'admin')}>
        <AgentWorkbench agent={agent} agents={[agent]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="owners" unreadCount={0} />
      </AuthContext.Provider>
    );
    let owners = ['user:sam'];
    await mount(view(start), (c) => {
      if (c.url.endsWith('/agents/ada/config')) return json({ owners });
      if (c.url.endsWith('/agents/ada/owners') && c.method === 'PUT') {
        owners = c.body.owners;
        return json({ owners });
      }
      return undefined;
    });
    await act(async () => root!.render(view({ ...start, state: 'SLEEPING' })));
    await waitFor(() => (q('[data-lifecycle-notice]')?.textContent ?? '').includes(deployedText('Ada')), 'the deployed message');

    await waitFor(() => !!q('[aria-label="Owner\'s email or user name"]'), 'the owners');
    await act(async () => type(q('[aria-label="Owner\'s email or user name"]') as HTMLInputElement, 'pat'));
    await act(async () => button(/^Add$/)!.click());
    await act(async () => button('Save owners')!.click());
    await waitFor(() => q('[data-owners-saved]') !== null, 'the owners saved message');
    assert.equal(q('[data-lifecycle-notice]'), null, 'the next action replaced it');
  });
});

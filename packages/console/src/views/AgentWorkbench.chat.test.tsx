// #1329 / #1330: chat send and hand-back behaviour in a live DOM.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import type { AgentRecord, ConsoleReplyItem } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import { AgentWorkbench } from './AgentWorkbench.js';

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
  const assign = (key: string, value: unknown) => {
    try {
      (globalThis as Record<string, unknown>)[key] = value;
    } catch {
      Object.defineProperty(globalThis, key, { value, configurable: true });
    }
  };
  for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Event', 'KeyboardEvent', 'MutationObserver', 'sessionStorage', 'localStorage'] as const) {
    assign(key, dom.window[key]);
  }
  assign('navigator', dom.window.navigator);
  assign('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

async function waitFor(check: () => boolean, what: string, ms = 5000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
  assert.fail(`timed out waiting for ${what}`);
}

function chatInput(): HTMLInputElement {
  const input = document.querySelector('input[placeholder^="Message "]');
  assert.ok(input, 'expected the chat input');
  return input as HTMLInputElement;
}

async function typeAndEnter(text: string) {
  const input = chatInput();
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
}

function bubbles(kind: string): string[] {
  return [...document.querySelectorAll(`[data-entry-kind="${kind}"]`)].map((el) => el.textContent ?? '');
}

// React DOM decides at load time whether the `input` event exists, so the DOM goes in before it is imported.
installDom();
const { createRoot } = await import('react-dom/client');

const desk: AgentRecord = { id: 'desk', name: 'Front Desk', version: '1.0.0', state: 'RUNNING', model: 'test-model' };
const finley: AgentRecord = { id: 'finley', name: 'Ledger Lead', version: '1.0.0', state: 'RUNNING', model: 'test-model' };

const operatorAuth = {
  user: { roles: ['operator'] } as never,
  activeRole: 'operator' as const,
  setActiveRole: () => {},
  isLoading: false,
  hasRole: () => true,
  actAs: null,
  setActAs: () => {},
};

type Handler = (url: string, init?: RequestInit) => Promise<Response> | Response;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('#1329 / #1330 chat send and hand-back', () => {
  let root: Root | undefined;
  let originalFetch: typeof fetch | undefined;

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = undefined;
    if (originalFetch) globalThis.fetch = originalFetch;
  });

  function mount(handler: Handler, props: Partial<React.ComponentProps<typeof AgentWorkbench>> = {}) {
    installDom();
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
    root = createRoot(document.getElementById('root')!);
    act(() => {
      root!.render(
        <AuthContext.Provider value={operatorAuth}>
          <AgentWorkbench agent={desk} agents={[desk, finley]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="terminal" {...props} />
        </AuthContext.Provider>,
      );
    });
  }

  it('clears the input at send time, ignores Enter while a send is in flight, and restores the text on failure', async () => {
    let release: (() => void) | undefined;
    let converseCalls = 0;
    mount(async (url, init) => {
      if (url.includes('/conversation') && init?.method === 'POST') {
        converseCalls += 1;
        await new Promise<void>((r) => (release = r));
        return jsonResponse({ error: 'boom' }, 500);
      }
      if (url.includes('/replies')) return jsonResponse({ replies: [] });
      return jsonResponse({});
    });

    await typeAndEnter('first question');
    await waitFor(() => converseCalls === 1, 'the first send');
    assert.equal(chatInput().value, '', 'input is cleared as soon as the message is sent');
    assert.deepEqual(bubbles('operator').map((t) => t.includes('first question')), [true]);

    await typeAndEnter('second question');
    assert.equal(converseCalls, 1, 'Enter is ignored while the first send is in flight');

    await act(async () => {
      release!();
    });
    await waitFor(() => bubbles('error').length === 1, 'the delivery error');
    // The person typed something new meanwhile, so it is kept rather than overwritten.
    assert.equal(chatInput().value, 'second question');
  });

  it('restores the sent text when delivery fails and the input is still empty', async () => {
    mount((url, init) => {
      if (url.includes('/conversation') && init?.method === 'POST') return jsonResponse({ error: 'boom' }, 500);
      if (url.includes('/replies')) return jsonResponse({ replies: [] });
      return jsonResponse({});
    });
    await typeAndEnter('lost words');
    await waitFor(() => bubbles('error').length === 1, 'the delivery error');
    assert.equal(chatInput().value, 'lost words');
  });

  it('Return names the front door, posts its handback, and keeps local bubbles', async () => {
    const calls: string[] = [];
    let handedBack = false;
    const replies: ConsoleReplyItem[] = [
      { seq: 3, turnId: 'turn-1', runId: 'r1', content: 'Holder answer', at: '2026-12-21T16:51:00.000Z', agentId: 'finley' },
    ];
    mount(
      (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.includes('/conversation') && init?.method === 'POST') return jsonResponse({ ok: true, turnId: 'turn-1' });
        if (url.includes('/handback')) {
          handedBack = true;
          return jsonResponse({ ok: true, returnedTo: 'desk', cleared: true });
        }
        if (url.includes('/replies')) {
          return jsonResponse({
            replies: handedBack ? replies : [],
            handoff: handedBack ? null : { holder: 'finley', frontDoor: 'desk', handedAt: '2026-12-21T16:50:00.000Z' },
          });
        }
        return jsonResponse({});
      },
      { initialHandoff: { holder: 'finley', frontDoor: 'desk' } },
    );

    await typeAndEnter('what is the budget?');
    await waitFor(() => document.querySelector('[data-chat-waiting="desk"]') !== null, 'the typing indicator');

    const button = [...document.querySelectorAll('[data-handoff-banner] button')][0] as HTMLButtonElement | undefined;
    assert.ok(button, 'expected the Return button');
    assert.equal(button.textContent, 'Return to Front Desk');
    await act(async () => {
      button.click();
    });
    await waitFor(() => document.querySelector('[data-handoff-banner]') === null, 'the banner to clear');

    assert.ok(calls.includes('POST /api/v1/agents/desk/handback'), `handback goes to the front door: ${calls.join(', ')}`);
    await waitFor(() => bubbles('reply').length === 1, 'the merged reply');
    assert.ok(bubbles('operator').some((t) => t.includes('what is the budget?')), 'the sent bubble survives the hand-back');
    assert.equal(document.querySelector('[data-chat-waiting="desk"]'), null, 'no longer shown as typing');
  });
});

describe('GAP-435 (d17 rehearsal): an agent owner chats on a per-agent grant', () => {
  it('Send is on for a viewer who holds agents.converse on this agent, and off for one who does not', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { asRole, memberWhoami, ada } = await import('../copy/screen-renders.js');
    const sendButton = (html: string) => html.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*<span>Send<\/span>/)?.[0] ?? '';
    const owner = { ...memberWhoami, privileges: { fleet: [], agents: { [ada.id]: ['agents.converse', 'agents.wake'] } } };
    const page = (w: typeof memberWhoami) => asRole(w, <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} />);
    assert.ok(sendButton(page(owner)).includes("<span>Send</span>"));
    assert.doesNotMatch(sendButton(page(owner)), /\sdisabled=""/);
    assert.match(sendButton(page(memberWhoami)), /\sdisabled=""/);
  });
});

describe('GAP-439 (d6, d7): one agent state, and a chat that replies or says why', () => {
  let root: Root | undefined;
  let originalFetch: typeof fetch | undefined;
  const realNow = Date.now;

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = undefined;
    if (originalFetch) globalThis.fetch = originalFetch;
    Date.now = realNow;
  });

  const ada: AgentRecord = { id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-model' };

  function render(agent: AgentRecord, onRefresh: () => void = () => {}) {
    act(() => {
      root!.render(
        <AuthContext.Provider value={operatorAuth}>
          <AgentWorkbench agent={agent} agents={[agent]} onSelectAgent={() => {}} onRefresh={onRefresh} initialTab="terminal" />
        </AuthContext.Provider>,
      );
    });
  }

  function mountAda(handler: Handler, agent: AgentRecord = ada, onRefresh: () => void = () => {}) {
    installDom();
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
    root = createRoot(document.getElementById('root')!);
    render(agent, onRefresh);
  }

  const shownStates = () => [...document.querySelectorAll('[data-agent-state="ada"]')].map((el) => el.textContent ?? '');
  const headerState = () => (document.querySelector('[data-entry-kind="info"]')?.textContent ?? '').split('.')[0];
  const waking = () => bubbles('system').filter((t) => t.startsWith('Waking'));

  it('the chat header, the agent page and Agents read one agent state, and move together', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { FleetView } = await import('./FleetView.js');
    const { agentState } = await import('../copy/plain-state.js');
    const fleetState = (a: AgentRecord) => {
      const html = renderToStaticMarkup(<FleetView agents={[a]} onSelectAgent={() => {}} onRefresh={() => {}} />);
      const cell = html.match(/data-agent-state="ada"[^>]*>([\s\S]*?)<\/td>/)?.[1] ?? '';
      return cell.replace(/<[^>]+>/g, '').trim();
    };
    mountAda(() => jsonResponse({ replies: [] }));
    const records: Array<[AgentRecord, string]> = [
      [ada, 'Ready, idle'],
      [{ ...ada, state: 'RUNNING' }, 'Working'],
      [{ ...ada, state: 'SLEEPING' }, 'Ready, idle'],
      [{ ...ada, state: 'PENDING_DEPLOY' }, 'Not deployed'],
      [{ ...ada, state: 'PENDING_BUDGET', budget: { standing: 'exhausted', window: 'perDay', spentUsd: 5, limitUsd: 5 } }, 'Out of budget'],
      [{ ...ada, state: 'RUNNING', placement: { state: 'out_of_budget', building: 'b', presence: 'p' } }, 'Out of budget'],
    ];
    for (const [record, expected] of records) {
      render(record);
      assert.equal(agentState(record), expected);
      assert.equal(headerState(), `Ada: ${expected}`, 'chat header');
      assert.deepEqual(shownStates().filter((t) => !t.startsWith('Ada:')), [expected], 'agent page state');
      assert.ok(fleetState(record).startsWith(expected), `Agents shows "${fleetState(record)}" for ${expected}`);
    }
  });

  it('clears Waking on the first reply, shows the reply as a reply, reads on from it, and refreshes the agent state', async () => {
    const afters: string[] = [];
    let answered = false;
    let refreshes = 0;
    mountAda(
      (url, init) => {
        if (url.includes('/conversation') && init?.method === 'POST') return jsonResponse({ ok: true, woke: true, turnId: 't1', runId: 'r1' });
        if (url.includes('/replies')) {
          afters.push(new URL(url, 'http://console.test').searchParams.get('after') ?? '');
          return jsonResponse({ replies: answered ? [{ seq: 7, turnId: 't1', runId: 'r1', content: 'Tokens are counted.', at: new Date().toISOString() }].filter((r) => r.seq > Number(afters.at(-1))) : [] });
        }
        return jsonResponse({});
      },
      ada,
      () => {
        refreshes += 1;
      },
    );
    await typeAndEnter('Hello Ada');
    await waitFor(() => waking().length === 1, 'the Waking line');
    const refreshesAfterSend = refreshes;
    answered = true;
    await waitFor(() => bubbles('reply').length === 1, 'the reply', 5000);
    assert.deepEqual(waking(), [], 'Waking goes as soon as the reply arrives');
    assert.match(bubbles('reply')[0], /Ada.*Tokens are counted\./, 'the reply is a reply bubble with the speaker');
    assert.ok(!bubbles('system').some((t) => t.includes('Tokens are counted')), 'never shown as status text');
    assert.equal(document.querySelector('[data-chat-waiting="ada"]'), null, 'no longer typing');
    assert.ok(refreshes > refreshesAfterSend, 'the agent state is read again when the reply lands');
    await waitFor(() => afters.includes('7'), 'the next poll reads on from the reply', 5000);
  });

  it('says plainly why when no reply comes within 60 seconds, and stops waiting', async () => {
    let offset = 0;
    Date.now = () => realNow() + offset;
    mountAda((url, init) => {
      if (url.includes('/conversation') && init?.method === 'POST') return jsonResponse({ ok: true, woke: true, turnId: 't1', runId: 'r1' });
      if (url.includes('/runs/r1')) return jsonResponse({ runId: 'r1', state: 'FAILED', error: 'model provider unreachable (502)' });
      if (url.includes('/replies')) return jsonResponse({ replies: [] });
      return jsonResponse({});
    });
    await typeAndEnter('Hello Ada');
    await waitFor(() => document.querySelector('[data-chat-waiting="ada"]') !== null, 'the typing indicator');
    offset = 61_000;
    await waitFor(() => bubbles('error').length === 1, 'the plain reason', 6000);
    assert.equal(bubbles('error')[0], 'Ada could not answer: its AI model could not be reached. Open Status to check it, then send again.');
    assert.deepEqual(waking(), [], 'no Waking line left');
    assert.equal(document.querySelector('[data-chat-waiting="ada"]'), null, 'no longer typing');
  });

  it('never polls in a tight loop, however often the page re-renders', async () => {
    let calls = 0;
    mountAda((url) => {
      if (url.includes('/replies')) calls += 1;
      return jsonResponse({ replies: [] });
    });
    for (let i = 0; i < 40; i++) render({ ...ada, state: i % 2 ? 'RUNNING' : 'SLEEPING' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    assert.ok(calls <= 1, `40 re-renders in 300 ms made ${calls} replies calls`);
  });
});

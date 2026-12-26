// GAP-451 (TSK-546), d17 round 3 demos d5 and d6. d5: a member's own sent messages stay on screen after leaving the
// chat and coming back, in order with the agent's replies, and My conversations always shows a list or a plain
// sentence. d6: after approving a held post, the message and the Decided badge agree, "Approved. Ada will send it" and
// "Approved, waiting to send", and both become Sent only once the factory records the send.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { offences } from '@beercanlabs/factory-conformance/plain-language';
import type { AgentRecord, ApprovalItem, ConsoleReplyItem } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { conversationsAnswerFrom, conversationsLine } from '../components/chat-model.js';
import { forgetOwnTurn, loadOwnTurns, ownTurnsKey, rememberOwnTurn, withOwnTurns } from '../components/own-turns.js';
import type { ConversationEntry } from '../components/unread-dm-model.js';
import { awaitingSend, decisionNotice, decisionResult } from './approvals-model.js';
import { AgentWorkbench } from './AgentWorkbench.js';
import { ApprovalsPanel } from './ApprovalsView.js';

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
  const assign = (key: string, value: unknown) => {
    try {
      (globalThis as Record<string, unknown>)[key] = value;
    } catch {
      Object.defineProperty(globalThis, key, { value, configurable: true });
    }
  };
  for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'Event', 'KeyboardEvent', 'MutationObserver', 'sessionStorage', 'localStorage'] as const) {
    assign(key, dom.window[key]);
  }
  assign('navigator', dom.window.navigator);
  assign('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

// React DOM decides at load time whether the `input` event exists, so the DOM goes in before it is imported.
installDom();
const { createRoot } = await import('react-dom/client');

const sam: Whoami = { actor: 'user:sam@example.com', roles: ['viewer'], privileges: { fleet: ['agents.read'], agents: { ada: ['agents.converse'] } } as never };
const pat: Whoami = { ...sam, actor: 'user:pat@example.com' };
const as = (w: Whoami, node: React.ReactNode) => (
  <AuthContext.Provider
    value={{
      user: { email: w.actor!.slice(5), name: 'Sam', actor: w.actor, roles: (w.roles ?? []) as never, provider: 'API key' },
      activeRole: 'viewer',
      setActiveRole: () => {},
      isLoading: false,
      hasRole: (r) => r === 'viewer',
      whoami: w,
      actAs: null,
      setActAs: () => {},
    }}
  >
    {node}
  </AuthContext.Provider>
);

const ada: AgentRecord = { id: 'ada', name: 'Ada', version: '1.0.0', state: 'RUNNING', model: 'test-small', owners: ['user:sam@example.com'] } as AgentRecord;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

let root: Root | undefined;
let originalFetch: typeof fetch | undefined;

function setFetch(handler: Handler) {
  if (!originalFetch) originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
}

async function render(node: React.ReactElement) {
  root = createRoot(document.getElementById('root')!);
  await act(async () => root!.render(node));
}

async function leave() {
  await act(async () => root?.unmount());
  root = undefined;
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

const words = () => document.body.textContent ?? '';
const chatLines = () => [...document.querySelectorAll('[data-entry-kind]')].map((el) => `${el.getAttribute('data-entry-kind')}: ${(el.textContent ?? '').trim()}`);

async function typeAndEnter(text: string) {
  const input = document.querySelector('input[placeholder^="Message "]') as HTMLInputElement;
  assert.ok(input, 'expected the chat input');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
}

const button = (label: string) => [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === label) as HTMLButtonElement | undefined;

afterEach(async () => {
  await leave();
  if (originalFetch) globalThis.fetch = originalFetch;
  originalFetch = undefined;
});

describe('GAP-451 (d5): the person keeps their own side of the chat', () => {
  beforeEach(() => {
    installDom();
  });

  it('keeps sent messages per person and agent, and forgets one that was not delivered', () => {
    rememberOwnTurn(sam.actor, 'ada', { id: 'op-1', text: 'Hi Ada', at: '2026-12-24T10:00:00.000Z', orderSeq: 0 });
    rememberOwnTurn(sam.actor, 'ada', { id: 'op-1', text: 'Hi Ada', at: '2026-12-24T10:00:00.000Z', orderSeq: 0, turnId: 't1' });
    rememberOwnTurn(sam.actor, 'ada', { id: 'op-2', text: 'lost', at: '2026-12-24T10:01:00.000Z', orderSeq: 1 });
    forgetOwnTurn(sam.actor, 'ada', 'op-2');
    assert.deepEqual(loadOwnTurns(sam.actor, 'ada'), [{ id: 'op-1', kind: 'operator', text: 'Hi Ada', at: '2026-12-24T10:00:00.000Z', orderSeq: 0, turnId: 't1' }]);
    assert.deepEqual(loadOwnTurns(pat.actor, 'ada'), [], 'another person in the same tab sees none of them');
    assert.deepEqual(loadOwnTurns(sam.actor, 'finley'), [], 'nor does another agent');
    assert.deepEqual(loadOwnTurns(undefined, 'ada'), [], 'nothing is kept or read before sign-in');
    sessionStorage.setItem(ownTurnsKey(sam.actor!, 'ada'), 'not json');
    assert.deepEqual(loadOwnTurns(sam.actor, 'ada'), [], 'a damaged store reads as nothing, not an error');
  });

  it('places kept messages in the order they were sent, each before the reply to it', () => {
    const entries: ConversationEntry[] = [
      { id: 'info-ada', kind: 'info', text: 'Ada', at: '2026-12-24T11:00:00.000Z' },
      { id: 'dm-1', kind: 'dm', agentName: 'Ada', text: 'Good morning', at: '2026-12-24T09:00:00.000Z', seq: 1 },
      { id: 'reply-2', kind: 'reply', agentName: 'Ada', text: 'Hello Sam', at: '2026-12-24T10:00:05.000Z', seq: 2, turnId: 't1' },
      { id: 'reply-3', kind: 'reply', agentName: 'Ada', text: 'It is sunny', at: '2026-12-24T10:02:05.000Z', seq: 3, turnId: 't2' },
    ];
    const kept = [
      { id: 'op-2', kind: 'operator' as const, text: 'Weather?', at: '2026-12-24T10:02:00.000Z', orderSeq: 2, turnId: 't2' },
      { id: 'op-1', kind: 'operator' as const, text: 'Hi Ada', at: '2026-12-24T10:00:00.000Z', orderSeq: 1, turnId: 't1' },
    ];
    assert.deepEqual(withOwnTurns(entries, kept).map((e) => e.id), ['info-ada', 'dm-1', 'op-1', 'reply-2', 'op-2', 'reply-3']);
    const once = withOwnTurns(entries, kept);
    assert.equal(withOwnTurns(once, kept).length, once.length, 'a message already on screen is not added twice');
  });

  it('Sam sends "Hi Ada", leaves and returns: his message and Ada\'s reply are both there, in order', async () => {
    let answered = false;
    setFetch((url, init) => {
      if (url.endsWith('/agents/ada/conversation') && init?.method === 'POST') {
        answered = true;
        return json({ ok: true, turnId: 't1', runId: 'r1' });
      }
      if (url.includes('/agents/ada/replies')) {
        return json({ replies: answered ? [{ seq: 1, turnId: 't1', runId: 'r1', content: 'Hello Sam, how can I help?', at: '2026-12-24T10:00:05.000Z', agentId: 'ada' } satisfies ConsoleReplyItem] : [] });
      }
      return json({});
    });
    await render(as(sam, <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="terminal" />));
    await typeAndEnter('Hi Ada');
    await waitFor(() => chatLines().some((l) => l.startsWith('reply:') && l.includes('Hello Sam')), 'Ada\'s reply');

    await leave(); // Sam opens Agents
    await render(as(sam, <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="terminal" />));
    await waitFor(() => chatLines().some((l) => l.startsWith('reply:')), 'the reply after returning');
    const lines = chatLines().filter((l) => l.startsWith('operator:') || l.startsWith('reply:'));
    assert.equal(lines.length, 2, lines.join(' | '));
    assert.match(lines[0], /^operator: .*Hi Ada/, 'his own message first');
    assert.match(lines[1], /^reply: .*Hello Sam/, 'then Ada\'s reply');
  });

  it('a message the factory refused does not come back after leaving', async () => {
    setFetch((url, init) => {
      if (url.endsWith('/agents/ada/conversation') && init?.method === 'POST') return json({ error: 'boom' }, 500);
      if (url.includes('/agents/ada/replies')) return json({ replies: [] });
      return json({});
    });
    await render(as(sam, <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="terminal" />));
    await typeAndEnter('never delivered');
    await waitFor(() => chatLines().some((l) => l.startsWith('error:')), 'the delivery error');
    await leave();
    await render(as(sam, <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="terminal" />));
    assert.equal(chatLines().some((l) => l.includes('never delivered')), false);
  });

  it('My conversations reads as a list or a plain sentence', () => {
    assert.deepEqual(conversationsAnswerFrom({ conversations: [{ id: 'c1', name: 'Project notes', turn_count: 4 }] }), { status: 'listed', items: [{ id: 'c1', name: 'Project notes', turn_count: 4 }] });
    assert.deepEqual(conversationsAnswerFrom({ conversations: [] }), { status: 'none' });
    assert.deepEqual(conversationsAnswerFrom({ conversations: [{ nope: true }] }), { status: 'none' });
    assert.deepEqual(conversationsAnswerFrom({}), { status: 'unanswered' });
    assert.deepEqual(conversationsAnswerFrom(null), { status: 'unanswered' });
    assert.equal(conversationsLine('Ada', { status: 'none' }), 'Ada has no past conversations with you to list.');
    assert.equal(conversationsLine('Ada', { status: 'unanswered' }), 'Ada did not send a list of your conversations, so there are none to show here.');
    assert.equal(conversationsLine('Ada', { status: 'asking' }), 'Asking Ada for your conversations…');
    assert.equal(conversationsLine('Ada', { status: 'listed', items: [] }), '');
  });

  for (const [what, reply, expected] of [
    ['an empty list', { status: 200, content: JSON.stringify({ conversations: [] }) }, /Ada has no past conversations with you to list\./],
    ['an answer it cannot read', { status: 200, content: 'I keep no list' }, /Ada did not send a list of your conversations/],
    ['a failed request', { status: 500 }, /Ada did not send a list of your conversations/],
    ['a list', { status: 200, content: JSON.stringify({ conversations: [{ id: 'c1', name: 'Project notes' }] }) }, /Project notes/],
  ] as const) {
    it(`My conversations shows something for ${what}`, async () => {
      let asked = false;
      setFetch((url, init) => {
        if (url.endsWith('/agents/ada/conversation-requests') && init?.method === 'POST') {
          asked = true;
          return reply.status === 200 ? json({ ok: true, turnId: 'list-1' }) : json({ error: 'boom' }, 500);
        }
        if (url.includes('/agents/ada/replies')) {
          return json({ replies: asked && 'content' in reply ? [{ seq: 7, turnId: 'list-1', runId: 'r1', content: reply.content, at: '2026-12-24T10:00:05.000Z', agentId: 'ada' }] : [] });
        }
        return json({});
      });
      await render(as(sam, <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="terminal" />));
      await act(async () => button('My conversations')!.click());
      await waitFor(() => expected.test(words()), `the answer to ${what}`);
      assert.equal(chatLines().some((l) => l.includes('conversations')), false, 'the answer is beside the button, not in the chat');
      assert.deepEqual(offences(`My conversations (${what})`, document.body.innerHTML), []);
    });
  }
});

const postBody = JSON.stringify({ commentary: 'Ask her anything about the project.', visibility: 'PUBLIC', lifecycleState: 'PUBLISHED' });
const heldPost: ApprovalItem = {
  approvalId: 'held-ada-post', agentId: 'ada', runId: 'run-ada', route: 'linkedin', tool: 'POST /rest/posts', argsSha256: 'abc', state: 'pending',
  requestedAt: '2026-12-24T12:08:57.000Z', kind: 'held',
  request: { method: 'POST', path: '/rest/posts', headers: { 'content-type': 'application/json' }, body: postBody, bodyEncoding: 'utf8', preview: 'linkedin-post' },
};

describe('GAP-451 (d6): an approved post says what happened', () => {
  beforeEach(() => {
    installDom();
  });

  it('the approve message never claims a send, and uses the badge\'s words', () => {
    for (const delivered of [undefined, 'mailbox', 'run', 'not_delivered']) {
      const line = decisionNotice({ decision: 'approve', approval: heldPost, decisionHold: false, who: 'Ada', delivered });
      assert.match(line, /^Approved\. /);
      // GAP-456: "Sent" appears only as where the badge will say it ("shows Sent once it has gone"), never as done.
      assert.doesNotMatch(line.replace('shows Sent once it has gone', ''), /sends it now|was sent|has been sent|\bSent\b/);
      assert.ok(line.includes(decisionResult({ ...heldPost, state: 'approved' }).label), 'the message names the badge');
    }
    assert.equal(decisionResult({ ...heldPost, state: 'approved' }).label, 'Approved, waiting to send');
    assert.equal(decisionResult({ ...heldPost, state: 'consumed' }).label, 'Sent');
    assert.equal(awaitingSend({ ...heldPost, state: 'approved' }), true);
    assert.equal(awaitingSend({ ...heldPost, state: 'consumed' }), false);
    assert.equal(decisionNotice({ decision: 'reject', approval: heldPost, decisionHold: false, who: 'Ada' }), 'Rejected. Nothing was sent.');
  });

  it('Sam approves: the banner and the Decided card say one sentence and "Approved, waiting to send", then both say Sent once the send is recorded', async () => {
    let sendRecorded = false;
    let reads = 0;
    setFetch((url, init) => {
      if (/\/approvals\/held-ada-post$/.test(url) && init?.method === 'POST') return json({ ...heldPost, state: 'approved', delivered: 'run' });
      return json({});
    });
    const loadAll = async () => {
      reads += 1;
      return [{ ...heldPost, state: sendRecorded ? ('consumed' as const) : ('approved' as const), decidedBy: sam.actor, decidedAt: '2026-12-24T12:10:00.000Z' }];
    };
    const notice = () => document.querySelector('[data-decision-notice]')?.textContent ?? '';
    const badge = () => [...document.querySelectorAll('[data-testid="decided-entry"] span')].map((s) => s.textContent ?? '').find((t) => /^(Approved, waiting to send|Sent)$/.test(t)) ?? '';
    await render(as(sam, <ApprovalsPanel approvals={[heldPost]} onRefresh={() => {}} canDecide agents={[ada]} me={{ actor: sam.actor, name: 'Sam' }} loadAll={loadAll} recheckMs={40} />));

    await act(async () => button('Approve and post')!.click());
    const confirm = [...document.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === 'Approve and post').pop()!;
    await act(async () => confirm.click());
    await waitFor(() => /^Approved\. The factory gives Ada your approval at once/.test(notice()), 'the approved message');
    assert.doesNotMatch(words(), /sends it now/);

    await act(async () => [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === 'Decided')!.dispatchEvent(new window.Event('click', { bubbles: true })));
    await waitFor(() => badge() === 'Approved, waiting to send', 'the not-sent badge');
    // GAP-456 (d17 r5 d2): the banner and the Decided card say the same sentence about when it goes and where it shows Sent.
    const hint = document.querySelector('[data-send-hint="held-ada-post"]')?.textContent ?? '';
    assert.ok(hint, 'the Decided card says when it goes');
    assert.equal(notice(), `Approved. ${hint}`, 'banner and card agree');
    assert.doesNotMatch(words(), /starting now|next time it runs/);
    assert.ok(notice().includes(badge()), 'the message and the badge use the same words');
    const before = reads;
    await waitFor(() => reads > before + 1, 'the page reading the decided list again');
    assert.equal(badge(), 'Approved, waiting to send', 'no screen says Sent before the factory records it');

    sendRecorded = true;
    await waitFor(() => badge() === 'Sent', 'the Sent badge');
    await waitFor(() => /^Sent\. Ada sent it/.test(notice()), 'the sent message');
    assert.doesNotMatch(words(), /sends it then|waiting to send/, 'the message no longer says it is still to come');
    assert.deepEqual(offences('Approvals (sent)', document.body.innerHTML), []);
    const settled = reads;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    assert.equal(reads, settled, 'once sent, the page stops reading again');
  });
});

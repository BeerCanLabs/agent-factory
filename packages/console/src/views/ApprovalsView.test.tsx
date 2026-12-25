// #520: the Approvals page renders a decision hold (with and without a budget) and leaves egress cards alone.
import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ApprovalItem, HeldRequestCopy } from '../api/types.js';
import { DECIDED_PAGE_INTRO, DECISION_PAGE_INTRO, EGRESS_PAGE_INTRO, NOTHING_WAITING_INTRO, STORIES_NOT_FILED } from './approvals-model.js';
import { ApprovalsPanel, ApprovalsView } from './ApprovalsView.js';

const requestedAt = '2026-11-19T08:46:57.000Z';

function decision(over: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    approvalId: '5443d34c-aadd-4f3f-9ecc-5e38f2367c52',
    agentId: 'beercanlabs-conductor',
    runId: '2121516d-6817-402d-ad2a-9318445fcb7a',
    route: 'decision',
    tool: 'plan-budget: Budget for plan Add subtract(a, b)',
    argsSha256: 'abc123',
    state: 'pending',
    requestedAt,
    kind: 'decision',
    hold: {
      requestKey: 'plan-budget:getdraft/draftsman#371@16d3c4e7237c',
      kind: 'plan-budget',
      title: 'Budget for plan Add subtract(a, b) to the sandbox arithmetic utilities',
      summary: 'Nothing goes to the story-breaker until you approve.',
      link: 'https://github.com/getdraft/draftsman/pull/371',
      requiresCap: true,
      approvers: ['dsackr'],
      payload: {
        budget: {
          total_expected_usd: 12.5,
          total_p90_usd: 16.63,
          by_agent: [{ stage: 'build', role: 'implementer', model: 'claude-sonnet', cost_usd: 9.25 }],
        },
      },
    },
    ...over,
  };
}

const linkedinBody = JSON.stringify({
  commentary: 'Hello team',
  visibility: 'PUBLIC',
  lifecycleState: 'PUBLISHED',
});

const heldRequest: HeldRequestCopy = {
  method: 'POST',
  path: '/rest/posts',
  headers: { 'content-type': 'application/json' },
  body: linkedinBody,
  bodyEncoding: 'utf8',
  preview: 'linkedin-post',
};

const linkedin: ApprovalItem = {
  approvalId: 'held-1',
  agentId: 'castle',
  runId: 'run-held',
  route: 'linkedin',
  tool: 'POST /rest/posts',
  argsSha256: 'deadbeef',
  state: 'pending',
  requestedAt,
  kind: 'held',
  request: heldRequest,
};

const toolCall: ApprovalItem = {
  approvalId: 'tool-1',
  agentId: 'echo',
  runId: 'run-tool',
  route: 'mcp',
  tool: 'shell.exec',
  argsSha256: 'abc123',
  state: 'pending',
  requestedAt,
};

function html(node: ReactElement): string {
  return renderToStaticMarkup(node);
}

function buttons(markup: string): string[] {
  return markup.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
}

function buttonLabeled(markup: string, label: string): string {
  const found = buttons(markup).find((b) => b.endsWith(`${label}</button>`));
  assert.ok(found, `no button labeled ${label}`);
  return found;
}

function isDisabled(button: string): boolean {
  const open = button.slice(0, button.indexOf('>'));
  return /(?:\s)disabled(?:[\s=/>]|$)/.test(open);
}

function capValue(markup: string): string | undefined {
  const tag = markup.match(/<input\b[^>]*id="approval-cap"[^>]*>/);
  if (!tag) return undefined;
  const value = tag[0].match(/\bvalue="([^"]*)"/);
  return value ? value[1] : '';
}

it('#520: a plan-budget hold shows the estimate, the role table, and a cap defaulting to P90', () => {
  const markup = html(<ApprovalsPanel approvals={[decision()]} onRefresh={() => {}} canDecide />);
  assert.match(markup, new RegExp(DECISION_PAGE_INTRO.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(markup.includes(EGRESS_PAGE_INTRO), false);
  assert.match(markup, /Budget for plan Add subtract\(a, b\)/);
  assert.match(markup, /story-breaker until you approve/);
  assert.match(markup, /href="https:\/\/github.com\/getdraft\/draftsman\/pull\/371"/);
  assert.match(markup, /Plan pull request/);
  assert.match(markup, /beercanlabs-conductor/);
  assert.match(markup, /2121516d-6817-402d-ad2a-9318445fcb7a/);
  assert.match(markup, /The run is not paused/);
  assert.match(markup, /Expected/);
  assert.match(markup, /\$12\.50/);
  assert.match(markup, /P90/);
  assert.match(markup, /\$16\.63/);
  assert.match(markup, /implementer/);
  assert.match(markup, /claude-sonnet/);
  assert.match(markup, /\$9\.25/);
  assert.match(markup, /Approvers: dsackr/);
  assert.match(markup, new RegExp(STORIES_NOT_FILED));
  assert.equal(capValue(markup), '16.63');
  assert.match(markup, /Defaults to the P90 estimate/);
  assert.equal(isDisabled(buttonLabeled(markup, 'Approve')), false);
  assert.equal(isDisabled(buttonLabeled(markup, 'Reject')), false);
  assert.equal(markup.includes('Tool call'), false);
  assert.equal(markup.includes('paused until you decide'), false);
  assert.equal(markup.includes('arguments sha256'), false);
  assert.equal(markup.includes('Approving sends exactly what you see'), false);
});

it('#520: without a budget payload the card still names the plan and blocks Approve until a cap is entered', () => {
  const item = decision({
    hold: {
      requestKey: 'plan-budget:BeerCanLabs/sdlc-sandbox#4@30355c1e26e4',
      kind: 'plan-budget',
      title: 'Budget for plan Add subtract(a, b)',
      summary: 'Nothing goes to the story-breaker until you approve.',
      link: 'https://github.com/BeerCanLabs/sdlc-sandbox/pull/4',
      requiresCap: true,
      approvers: ['dsackr'],
    },
  });
  const markup = html(<ApprovalsPanel approvals={[item]} onRefresh={() => {}} canDecide />);
  assert.match(markup, /Budget for plan Add subtract\(a, b\)/);
  assert.match(markup, /href="https:\/\/github.com\/BeerCanLabs\/sdlc-sandbox\/pull\/4"/);
  assert.match(markup, /beercanlabs-conductor/);
  assert.match(markup, /asked in run/);
  assert.match(markup, new RegExp(STORIES_NOT_FILED));
  assert.equal(markup.includes('Expected'), false);
  assert.equal(markup.includes('P90'), false);
  assert.equal(capValue(markup), '');
  assert.equal(isDisabled(buttonLabeled(markup, 'Approve')), true);
  assert.equal(isDisabled(buttonLabeled(markup, 'Reject')), false);
  assert.match(markup, /Enter a dollar amount/);
});

it('#520: story and DoR rows replace the not-filed line', () => {
  const item = decision({
    hold: {
      ...decision().hold!,
      payload: {
        stories: [{ title: 'Add subtract(a, b)', dor_status: 'ready', dod_status: 'not started' }],
        budget: { total_expected_usd: 8, total_p90_usd: 10.33 },
      },
    },
  });
  const markup = html(<ApprovalsPanel approvals={[item]} onRefresh={() => {}} canDecide />);
  assert.match(markup, /Add subtract\(a, b\)/);
  assert.match(markup, />ready</);
  assert.match(markup, /not started/);
  assert.equal(markup.includes(STORIES_NOT_FILED), false);
  assert.equal(capValue(markup), '10.33');
  assert.equal(isDisabled(buttonLabeled(markup, 'Approve')), false);
});

it('#520: an empty or invalid cap blocks Approve and leaves Reject available', () => {
  const empty = html(<ApprovalsPanel approvals={[decision()]} onRefresh={() => {}} canDecide initialCap="" />);
  assert.equal(capValue(empty), '');
  assert.equal(isDisabled(buttonLabeled(empty, 'Approve')), true);
  assert.equal(isDisabled(buttonLabeled(empty, 'Reject')), false);

  const invalid = html(<ApprovalsPanel approvals={[decision()]} onRefresh={() => {}} canDecide initialCap="lots" />);
  assert.equal(capValue(invalid), 'lots');
  assert.equal(isDisabled(buttonLabeled(invalid, 'Approve')), true);
  assert.match(invalid, /Enter a dollar amount/);
});

it('#520: a decision that does not require a cap has no cap field', () => {
  const item = decision({ hold: { ...decision().hold!, requiresCap: false } });
  const markup = html(<ApprovalsPanel approvals={[item]} onRefresh={() => {}} canDecide />);
  assert.equal(capValue(markup), undefined);
  assert.equal(markup.includes('Spending cap'), false);
  assert.equal(isDisabled(buttonLabeled(markup, 'Approve')), false);
  assert.match(markup, /The run is not paused/);
  assert.equal(markup.includes(EGRESS_PAGE_INTRO), false);
});

it('#520: a held LinkedIn post still renders the egress card', () => {
  const markup = html(<ApprovalsPanel approvals={[linkedin]} onRefresh={() => {}} canDecide />);
  assert.match(markup, new RegExp(EGRESS_PAGE_INTRO.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(markup, /Your LinkedIn profile/);
  assert.match(markup, /Hello team/);
  assert.match(markup, /Drafted by/);
  assert.match(markup, /castle/);
  assert.match(markup, /Publishes when approved/);
  assert.equal(buttonLabeled(markup, 'Approve and post').includes('Approve and post'), true);
  assert.match(markup, /Send back with notes/);
  assert.match(markup, /Technical details/);
  assert.doesNotMatch(markup, /data-raw-request/, "the exact request stays behind Technical details");
  assert.equal(markup.includes(STORIES_NOT_FILED), false);
  assert.equal(markup.includes('Spending cap'), false);
  assert.equal(markup.includes('The run is not paused'), false);
  assert.equal(markup.includes(DECISION_PAGE_INTRO), false);
  assert.equal(markup.includes('paused until you decide'), false);
});

it('d10 (GAP-441): an approval names its agent by display name and its connection by plain name, not "via route"', () => {
  const agents = [{ id: 'castle', name: 'Castle Keeper' }];
  const markup = html(<ApprovalsPanel approvals={[{ ...linkedin, request: undefined, approvalId: 'held-2' }]} onRefresh={() => {}} canDecide agents={agents} />);
  assert.match(markup, /From <strong[^>]*>Castle Keeper<\/strong>/);
  assert.match(markup, /From Castle Keeper, through LinkedIn/);
  assert.match(markup, /Request to LinkedIn/);
  assert.match(markup, /Notes for Castle Keeper/);
  assert.doesNotMatch(markup, /via route|>castle</);
});

it('#520: a tool-call approval still says the run is paused and shows the arguments hash', () => {
  const markup = html(<ApprovalsPanel approvals={[toolCall]} onRefresh={() => {}} canDecide />);
  assert.match(markup, new RegExp(EGRESS_PAGE_INTRO.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  // GAP-448: plain words by default; the tool's code name and arguments hash sit behind Technical details.
  assert.match(markup, /echo wants to use one of its tools/);
  assert.match(markup, /shell\.exec/);
  assert.match(markup, /Its run is paused until you decide/);
  assert.match(markup, /Technical details/);
  assert.doesNotMatch(markup, /abc123/);
  assert.match(markup, /From echo, through the factory(&#x27;|')s tools/);
  assert.doesNotMatch(markup, /via route/);
  assert.match(markup, /run-tool/);
  assert.equal(capValue(markup), undefined);
  assert.equal(markup.includes(STORIES_NOT_FILED), false);
  assert.equal(markup.includes('The run is not paused'), false);
  assert.equal(markup.includes('Spending cap'), false);
  assert.equal(isDisabled(buttonLabeled(markup, 'Approve')), false);
});

it('#520: the signed-out Approvals view still shows the decision and keeps Approve off', () => {
  const markup = html(<ApprovalsView approvals={[decision()]} onRefresh={() => {}} />);
  assert.match(markup, /\$16\.63/);
  assert.match(markup, /Only the people named on this hold can decide it: dsackr/);
  assert.equal(isDisabled(buttonLabeled(markup, 'Approve')), true);
});

it('#520, d7 (GAP-446): an empty queue says nothing is waiting, never "nothing here has been sent"', () => {
  const markup = html(<ApprovalsPanel approvals={[]} onRefresh={() => {}} canDecide />);
  assert.match(markup, /Nothing waiting for you/);
  assert.match(markup, /Posts and other actions an agent takes in your name/);
  assert.match(markup, new RegExp(`<p[^>]*>${NOTHING_WAITING_INTRO.replace('.', '\\.')}</p>`));
  assert.equal(markup.includes(EGRESS_PAGE_INTRO), false);
  assert.equal(markup.includes('nothing here has been sent'), false);
  assert.match(markup, /Waiting \(0\)/);
  assert.match(markup, />Decided</);
});

it('#784: renders privacy change requests in ApprovalsView without claiming tool call pause', () => {
  const privacyChange = {
    approvalId: 'chg-privacy-1',
    agentId: 'donna',
    runId: 'r-priv',
    route: 'config',
    tool: 'change:privacy-unprotect',
    argsSha256: '',
    state: 'pending',
    requestedAt,
    kind: 'change',
    expiresAt: '2026-12-31T00:00:00.000Z',
    change: { type: 'privacy-unprotect', source: 'gmail:church@example.org' },
  } as ApprovalItem;
  const markup = html(<ApprovalsPanel approvals={[privacyChange]} onRefresh={() => {}} canDecide />);
  assert.match(markup, /Unprotect source gmail:church@example\.org/);
  assert.match(markup, /gmail:church@example\.org/);
  assert.match(markup, /Does not pause the run/i);
  assert.equal(markup.includes('Tool call'), false);
});

// d7 (GAP-446, #1383): Approvals keep a record of what was decided.
const adaPost: ApprovalItem = {
  ...linkedin,
  approvalId: 'held-ada',
  agentId: 'ada',
  request: { ...heldRequest, body: JSON.stringify({ commentary: 'Ask her anything about the project.', visibility: 'PUBLIC', lifecycleState: 'PUBLISHED' }) },
};
const ada = [{ id: 'ada', name: 'Ada' }];
const sam = { actor: 'user:sam@example.com', name: 'Sam' };

it('d7: the Decided tab lists what was held with its preview, the agent by name, who decided, when and the result', () => {
  const decidedAt = '2026-12-24T09:15:00.000Z';
  const sent: ApprovalItem = { ...adaPost, state: 'consumed', decidedBy: sam.actor, decidedAt };
  const rejected: ApprovalItem = { ...toolCall, approvalId: 'tool-r', state: 'rejected', decidedBy: 'user:alex@example.com', decidedAt: '2026-12-23T09:00:00.000Z' };
  const markup = html(<ApprovalsPanel approvals={[]} onRefresh={() => {}} canDecide agents={ada} me={sam} initialTab="decided" decided={[sent, rejected]} />);
  assert.match(markup, new RegExp(DECIDED_PAGE_INTRO));
  assert.equal(markup.includes(NOTHING_WAITING_INTRO), false);
  assert.match(markup, /aria-selected="true"[^>]*>Decided</);
  const entries = markup.split('data-testid="decided-entry"').slice(1);
  assert.equal(entries.length, 2);
  assert.match(entries[0], /LinkedIn post/);
  assert.match(entries[0], /Ask her anything about the project\./, 'a LinkedIn post shows its text');
  assert.match(entries[0], /From <strong[^>]*>Ada<\/strong>/);
  assert.match(entries[0], /Approved by <strong[^>]*>Sam \(you\)<\/strong>/);
  assert.ok(entries[0].includes(new Date(decidedAt).toLocaleString()), 'when it was decided');
  assert.match(entries[0], />Sent</);
  assert.equal(entries[0].includes('Publishes when approved'), false);
  assert.match(entries[1], /Rejected by <strong[^>]*>alex@example\.com<\/strong>/);
  assert.match(entries[1], />Rejected</);
  assert.doesNotMatch(markup, />ada</);
});

it('d7: the Decided tab says so when nothing was decided yet', () => {
  const markup = html(<ApprovalsPanel approvals={[]} onRefresh={() => {}} canDecide initialTab="decided" decided={[]} />);
  assert.match(markup, /No decisions yet/);
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

it('d7: Sam approves Ada\'s post; the confirm names Ada, the heading says nothing is waiting, and Decided shows it sent', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
  for (const key of ['window', 'document', 'HTMLElement', 'Node', 'Event', 'KeyboardEvent', 'MutationObserver'] as const) {
    Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const React = await import('react');
  const { act } = React;
  const { createRoot } = await import('react-dom/client');

  const decidedAt = '2026-12-24T09:15:00.000Z';
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input).replace(/^.*\/api\/v1/, '');
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    const body =
      method === 'POST'
        ? { ...adaPost, state: 'approved', decidedBy: sam.actor, decidedAt, delivered: 'run' }
        : [{ ...adaPost, state: 'consumed', decidedBy: sam.actor, decidedAt }, { ...toolCall, approvalId: 'still-pending' }];
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const root = createRoot(document.getElementById('root')!);
  const render = (approvals: ApprovalItem[]) =>
    act(async () => {
      root.render(<ApprovalsPanel approvals={approvals} onRefresh={() => {}} canDecide agents={ada} me={sam} />);
    });
  const buttonNamed = (text: string) => [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === text) as HTMLButtonElement;
  const click = (el: HTMLElement) => act(async () => el.click());
  const settle = () => act(async () => new Promise((r) => setTimeout(r, 20)));

  await render([adaPost]);
  await click(buttonNamed('Approve and post'));
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.match(dialog.textContent ?? '', /Ada will send exactly what you reviewed, once/);
  assert.doesNotMatch(dialog.textContent ?? '', /\bada will send/);
  await click([...dialog.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Approve and post') as HTMLButtonElement);
  await settle();
  // GAP-451 (d6): approving a held post reads the decided list at once, to say Sent only when the factory records it.
  assert.deepEqual(calls, ['POST /approvals/held-ada', 'GET /approvals']);
  assert.match(document.body.textContent ?? '', /Sent\. Ada sent it/, 'the factory already recorded the send');

  // The app reloads the waiting list; it is empty now.
  await render([]);
  const text = () => document.body.textContent ?? '';
  assert.match(text(), /Nothing waiting for you\./);
  assert.doesNotMatch(text(), /nothing here has been sent/);

  await click(buttonNamed('Decided'));
  await settle();
  assert.equal(calls[2], 'GET /approvals', 'Decided reads the same list without the pending filter');
  const entries = [...document.querySelectorAll('[data-testid="decided-entry"]')];
  assert.equal(entries.length, 1, 'only decided approvals are listed');
  const entry = entries[0].textContent ?? '';
  assert.match(entry, /LinkedIn post/);
  assert.match(entry, /Ask her anything about the project\./);
  assert.match(entry, /From Ada/);
  assert.match(entry, /Approved by Sam \(you\)/);
  assert.ok(entry.includes(new Date(decidedAt).toLocaleString()));
  assert.match(entry, /Sent/);
  await act(async () => root.unmount());
});

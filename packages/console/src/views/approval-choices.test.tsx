// Demo approval-choices (#1463): a decision hold leads with the question and labeled choices.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ApprovalItem } from '../api/types.js';
import { ApprovalsPanel } from './ApprovalsView.js';
import { FEATURE_BRIEF, FEATURE_TEXT, PLAN_BUDGET_BRIEF, PLAN_BUDGET_TEXT } from './decision-brief-fixtures.js';

const requestedAt = '2026-12-19T22:39:39.000Z';

const plan: ApprovalItem = {
  approvalId: 'plan-report',
  agentId: 'flow',
  runId: '2aa3ccbf-38ae-42b7-a1b7-d7969bb18748',
  route: 'decision',
  tool: FEATURE_BRIEF.title,
  argsSha256: 'abc',
  state: 'pending',
  requestedAt,
  kind: 'decision',
  hold: {
    requestKey: 'plan:report',
    kind: 'plan-request',
    title: FEATURE_BRIEF.title,
    summary: FEATURE_TEXT,
    payload: { brief: FEATURE_BRIEF },
  },
};

function html(item: ApprovalItem, extra: Partial<ApprovalItem> = {}): string {
  return renderToStaticMarkup(<ApprovalsPanel approvals={[{ ...item, ...extra }]} onRefresh={() => {}} canDecide />);
}

it('approval-choices: a Plan this request card leads with the question, why now, and labeled choices', () => {
  const markup = html(plan);
  assert.match(markup, /Should the architect draft a plan for this request\?/);
  assert.match(markup, /The request is too big to build as one story, so it only moves if you say yes\./);
  const lead = markup.split('data-decision-brief="readable"')[1]?.split('data-approval-actions')[0] ?? '';
  assert.doesNotMatch(lead, /Otherwise it sits/);
  assert.match(markup, /Accept and plan it/);
  assert.match(markup, /Recommended/);
  assert.match(markup, /Reject and close it/);
  const approveAt = markup.indexOf('Accept and plan it');
  const rejectAt = markup.indexOf('Reject and close it');
  assert.ok(approveAt >= 0 && rejectAt > approveAt, 'approve comes before reject');
  assert.match(markup, /data-approval-details/);
  assert.match(markup, /<details[^>]*data-approval-details/);
  assert.doesNotMatch(markup, /<details[^>]*data-approval-details[^>]*\sopen/);
  assert.match(markup, /YOUR OPTIONS/);
  assert.match(markup, /Known: The request is called/);
  const actions = markup.match(/data-approval-actions[\s\S]*?<\/div>/)?.[0] ?? '';
  assert.doesNotMatch(actions, /To choose/);
  assert.match(actions, /Accept and plan it/);
  assert.match(actions, /Reject and close it/);
});

it('approval-choices: a budget hold keeps the spending cap on the recommended approve path', () => {
  const budget: ApprovalItem = {
    ...plan,
    tool: PLAN_BUDGET_BRIEF.title,
    hold: {
      ...plan.hold!,
      title: PLAN_BUDGET_BRIEF.title,
      summary: PLAN_BUDGET_TEXT,
      requiresCap: true,
      payload: { brief: PLAN_BUDGET_BRIEF, budget: { total_p90_usd: 16.63 } },
    },
  };
  const markup = html(budget);
  assert.match(markup, /Spending cap/);
  assert.match(markup, /Approve with a cap/);
  assert.match(markup, /Do not approve/);
  assert.match(markup, /id="approval-cap"/);
});

it('approval-choices: an unreadable brief falls back to Approve and Reject with the text under Details', () => {
  const markup = html({
    ...plan,
    hold: { ...plan.hold!, summary: 'Nothing goes to the story-breaker until you approve.', payload: undefined },
  });
  assert.match(markup, /data-decision-brief="fallback"/);
  assert.match(markup, /Approve/);
  assert.match(markup, /Reject/);
  assert.match(markup, /story-breaker until you approve/);
  assert.match(markup, /data-approval-details/);
});

it('approval-choices: a held request still shows Approve and Reject', () => {
  const held: ApprovalItem = {
    approvalId: 'held-1',
    agentId: 'castle',
    runId: 'run-held',
    route: 'linkedin',
    tool: 'POST /rest/posts',
    argsSha256: 'deadbeef',
    state: 'pending',
    requestedAt,
    kind: 'held',
    request: {
      method: 'POST',
      path: '/rest/posts',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commentary: 'Hello team', visibility: 'PUBLIC', lifecycleState: 'PUBLISHED' }),
      bodyEncoding: 'utf8',
      preview: 'linkedin-post',
    },
  };
  const markup = html(held);
  assert.match(markup, /Approve and post/);
  assert.match(markup, /Reject/);
  assert.match(markup, /Hello team/);
});

it('approval-choices: clicking a choice opens the confirm dialog naming that choice, and confirming records approve', async () => {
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
  const calls: Array<{ url: string; body: unknown }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify({ ...plan, state: 'approved' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const root = createRoot(document.getElementById('root')!);
  await act(async () => {
    root.render(<ApprovalsPanel approvals={[plan]} onRefresh={() => {}} canDecide />);
  });
  const choice = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Accept and plan it')) as HTMLButtonElement;
  await act(async () => choice.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.match(dialog.textContent ?? '', /Accept and plan it/);
  const confirm = [...dialog.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Approve') as HTMLButtonElement;
  await act(async () => confirm.click());
  await act(async () => new Promise((r) => setTimeout(r, 20)));
  assert.equal(calls[0]?.url.includes('/approvals/plan-report'), true);
  assert.equal((calls[0]?.body as { decision?: string }).decision, 'approve');
  globalThis.fetch = realFetch;
  await act(async () => root.unmount());
});

// Demo skill-review-queue (#1463): pending skill versions and adoption requests on Skills and Approvals.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ApprovalItem } from '../api/types.js';
import { ApprovalsPanel } from './ApprovalsView.js';
import { SkillCard } from './skills/SkillCard.js';
import { SkillReviewQueue } from './skills/SkillReviewQueue.js';
import { skillReviewItems } from './skills/skills-model.js';
import { approvedSkillList, pendingSkillList, skillVersionRecords } from './skill-list-fixtures.js';

const pendingSkill = pendingSkillList;
const approvedSkill = approvedSkillList;

function skillFetch(calls: string[] = []) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    const version = url.match(/\/skills\/([^/]+)\/versions\/([^/?]+)/);
    if (version) {
      const record = skillVersionRecords[`${decodeURIComponent(version[1])}@${decodeURIComponent(version[2])}`];
      return new Response(JSON.stringify(record ?? { error: 'not_found' }), { status: record ? 200 : 404, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/approve') || url.includes('/reject')) {
      return new Response(JSON.stringify(skillVersionRecords['agent-connect@1.0.4']), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
}

it('skill-review-queue: the queue lists a pending version and an adoption, with Approve and Reject', () => {
  const markup = renderToStaticMarkup(<SkillReviewQueue skills={[pendingSkill]} canDecide onChanged={() => {}} />);
  assert.match(markup, /Agent connect 1.0.4/);
  assert.match(markup, /rosie: Agent connect/);
  assert.match(markup, /Registered by/);
  assert.match(markup, /Checks passed/);
  assert.match(markup, /Talk to another agent/);
  assert.match(markup, /Loading the version record/);
  assert.doesNotMatch(markup, /New version/);
  assert.doesNotMatch(markup, /lucide-clock/);
  assert.match(markup, /Approve/);
  assert.match(markup, /Reject/);
  assert.match(markup, /data-skill-details/);
  assert.doesNotMatch(markup, /<details[^>]*data-skill-details[^>]*\sopen/);
  assert.match(markup, /Versions 1/);
  assert.match(markup, /Adoptions 1/);
});

it('skill-review-queue: a non-admin sees no decisions', () => {
  const markup = renderToStaticMarkup(<SkillReviewQueue skills={[pendingSkill]} canDecide={false} onChanged={() => {}} />);
  assert.match(markup, /Only admins review/);
  assert.doesNotMatch(markup, /data-skill-review-actions/);
});

it('skill-review-queue: Approvals lists skill items for an admin and hides them otherwise', () => {
  const approval: ApprovalItem = {
    approvalId: 'plan-1',
    agentId: 'flow',
    runId: 'run-1',
    route: 'decision',
    tool: 'Plan this request',
    argsSha256: 'x',
    state: 'pending',
    requestedAt: '2026-12-19T22:39:39.000Z',
    kind: 'decision',
    hold: { requestKey: 'k', kind: 'plan', title: 'Plan this request', summary: 'Please decide.' },
  };
  const admin = renderToStaticMarkup(
    <ApprovalsPanel approvals={[approval]} onRefresh={() => {}} canDecide skills={[pendingSkill]} canDecideSkills />,
  );
  assert.match(admin, /Skill version/);
  assert.match(admin, /Skill adoption/);
  assert.match(admin, /Waiting \(3\)/);

  const member = renderToStaticMarkup(<ApprovalsPanel approvals={[approval]} onRefresh={() => {}} canDecide skills={[pendingSkill]} canDecideSkills={false} />);
  assert.doesNotMatch(member, /Skill version/);
  assert.doesNotMatch(member, /data-skill-item/);
  assert.match(member, /Waiting \(1\)/);
});

it('skill-review-queue: an expanded approved skill keeps manage and history closed', () => {
  const markup = renderToStaticMarkup(
    <SkillCard
      summary={approvedSkill}
      expanded
      onToggle={() => {}}
      canDecide
      canRetireSkills
      following={new Set()}
      onDecide={() => {}}
      onRerun={() => {}}
      onAdoption={() => {}}
      onRetire={() => {}}
    />,
  );
  assert.match(markup, /Manage and history/);
  assert.match(markup, /<details[^>]*data-manage-history/);
  assert.doesNotMatch(markup, /<details[^>]*data-manage-history[^>]*\sopen/);
  assert.match(markup, /Adopters/);
  assert.match(markup, /Retire this skill/);
  assert.match(markup, /Revoke/);
});

it('skill-review-queue: a selected skill item on Approvals does not use the decision-hold subtitle', () => {
  const markup = renderToStaticMarkup(
    <ApprovalsPanel approvals={[]} onRefresh={() => {}} canDecide skills={[pendingSkill]} canDecideSkills />,
  );
  assert.match(markup, /A skill version or adoption waiting for an admin/);
  assert.doesNotMatch(markup, /The run is not paused, and approving sends nothing/);
  const approveAt = markup.indexOf('Approve');
  const rejectAt = markup.indexOf('Reject');
  assert.ok(approveAt >= 0 && rejectAt > approveAt, 'approve comes before reject');
});

it('skill-review-queue: queue items come from the existing skill list, with no extra API', () => {
  const items = skillReviewItems([pendingSkill]);
  assert.equal(items.length, 2);
  assert.equal(items[0].versionRecord?.id, 'agent-connect');
  assert.equal(items[0].requires, undefined);
  assert.equal(pendingSkill.versions[1] && 'id' in pendingSkill.versions[1], false);
  assert.equal(pendingSkill.versions[1] && 'manifest' in pendingSkill.versions[1], false);
});

it('skill-review-queue: the selected version loads its own record, not the latest approved requirements', async () => {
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
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = skillFetch(calls);
  const { SkillReviewQueue } = await import('./skills/SkillReviewQueue.js');
  const root = createRoot(document.getElementById('root')!);
  await act(async () => {
    root.render(<SkillReviewQueue skills={[pendingSkill]} canDecide onChanged={() => {}} />);
  });
  await act(async () => new Promise((r) => setTimeout(r, 30)));
  const text = document.body.textContent ?? '';
  assert.ok(calls.some((c) => c.includes('/skills/agent-connect/versions/1.0.4')), calls.join('\n'));
  assert.doesNotMatch(calls.join('\n'), /undefined/);
  assert.match(text, /Needs github connection and github route/);
  assert.doesNotMatch(text, /Needs a factory connection/);
  assert.match(text, /2 actions; ask waits for a person/);
  globalThis.fetch = realFetch;
  await act(async () => root.unmount());
});

it('skill-review-queue: Approve on a version calls the existing skill approve endpoint', async () => {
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
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = skillFetch(calls);
  const { SkillReviewQueue } = await import('./skills/SkillReviewQueue.js');
  const root = createRoot(document.getElementById('root')!);
  await act(async () => {
    root.render(<SkillReviewQueue skills={[pendingSkill]} canDecide onChanged={() => {}} />);
  });
  await act(async () => new Promise((r) => setTimeout(r, 30)));
  const approve = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Approve') && !(b.textContent ?? '').includes('Needs')) as HTMLButtonElement;
  await act(async () => approve.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.doesNotMatch(dialog.textContent ?? '', /Loading actions/);
  const continueBtn = [...dialog.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Continue') as HTMLButtonElement;
  await act(async () => continueBtn.click());
  const confirm = [...document.querySelectorAll('[role="dialog"] button')].find((b) => (b.textContent ?? '').includes('Approve 1.0.4')) as HTMLButtonElement;
  await act(async () => confirm.click());
  await act(async () => new Promise((r) => setTimeout(r, 30)));
  assert.ok(calls.some((c) => c.includes('POST') && c.includes('/registry/skills/agent-connect/versions/1.0.4/approve')), calls.join('\n'));
  globalThis.fetch = realFetch;
  await act(async () => root.unmount());
});

it('skill-review-queue: deciding a skill item on Approvals selects the next skill request', async () => {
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
  const realFetch = globalThis.fetch;
  globalThis.fetch = skillFetch();
  const root = createRoot(document.getElementById('root')!);
  await act(async () => {
    root.render(<ApprovalsPanel approvals={[]} onRefresh={() => {}} canDecide skills={[pendingSkill]} canDecideSkills />);
  });
  await act(async () => new Promise((r) => setTimeout(r, 30)));
  assert.match(document.body.textContent ?? '', /Agent connect 1.0.4/);
  const reject = [...document.querySelectorAll('[data-skill-review-actions] button')].find((b) => (b.textContent ?? '').includes('Reject')) as HTMLButtonElement;
  await act(async () => reject.click());
  const reason = document.querySelector('[role="dialog"] textarea') as HTMLTextAreaElement;
  assert.ok(reason, document.body.textContent ?? '');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(reason, 'not ready');
    reason.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    reason.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  const confirm = [...document.querySelectorAll('[role="dialog"] button')].find((b) => (b.textContent ?? '').includes('Reject 1.0.4')) as HTMLButtonElement;
  assert.ok(confirm, document.querySelector('[role="dialog"]')?.textContent ?? 'no dialog');
  await act(async () => confirm.click());
  await act(async () => new Promise((r) => setTimeout(r, 40)));
  assert.match(document.querySelector('[data-skill-review-detail]')?.getAttribute('data-skill-review-detail') ?? '', /adoption:rosie:agent-connect/);
  globalThis.fetch = realFetch;
  await act(async () => root.unmount());
});

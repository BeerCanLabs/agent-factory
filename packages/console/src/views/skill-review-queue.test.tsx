// Demo skill-review-queue (#1463): pending skill versions and adoption requests on Skills and Approvals.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ApprovalItem, SkillSummary, SkillVersion } from '../api/types.js';
import { ApprovalsPanel } from './ApprovalsView.js';
import { SkillCard } from './skills/SkillCard.js';
import { SkillReviewQueue } from './skills/SkillReviewQueue.js';
import { skillReviewItems } from './skills/skills-model.js';

const version = (over: Partial<SkillVersion> = {}): SkillVersion => ({
  id: 'agent-connect',
  version: '1.0.4',
  repo: 'https://github.com/example/skills',
  path: '.',
  commit: 'a'.repeat(40),
  status: 'pending',
  tests: 'passed',
  registeredBy: 'user:dale',
  registeredAt: '2026-12-19T20:00:00.000Z',
  manifest: {
    id: 'agent-connect',
    version: '1.0.4',
    name: 'Agent connect',
    description: 'Talk to another agent.',
    language: 'python',
    entry: 'connect',
    requires: { routes: [], connections: [{ provider: 'factory', scopes: [] }], credentials: [], models: [] },
    actions: [
      { id: 'ask', route: 'factory', method: 'POST', path: '/ask', hold: true },
      { id: 'ping', route: 'factory', method: 'GET', path: '/ping', hold: false },
    ],
  },
  ...over,
});

const pendingSkill: SkillSummary = {
  id: 'agent-connect',
  name: 'Agent connect',
  description: 'Talk to another agent.',
  latestApproved: '1.0.3',
  requires: { routes: [], connections: [{ provider: 'factory', scopes: [] }], credentials: [], models: [] },
  versions: [version({ version: '1.0.3', status: 'approved', decidedBy: 'user:dale', decidedAt: '2026-11-19T20:45:00.000Z', reason: 'ok' }), version()],
  adopters: [{ agentId: 'rosie', version: '1.0.3', state: 'requested', requestedBy: 'user:sam' }],
};

const approvedSkill: SkillSummary = {
  id: 'factory-schedules',
  name: 'Factory schedules',
  description: 'Manage schedules.',
  latestApproved: '1.0.0',
  defaultVersion: '1.0.0',
  requires: { routes: [], connections: [], credentials: [], models: [] },
  versions: [version({ id: 'factory-schedules', version: '1.0.0', status: 'approved', decidedBy: 'user:dale', decidedAt: '2026-11-19T20:00:00.000Z' })],
  adopters: [{ agentId: 'rosie', version: '1.0.0', state: 'approved' }],
};

it('skill-review-queue: the queue lists a pending version and an adoption, with Approve and Reject', () => {
  const markup = renderToStaticMarkup(<SkillReviewQueue skills={[pendingSkill]} canDecide onChanged={() => {}} />);
  assert.match(markup, /Agent connect 1.0.4/);
  assert.match(markup, /rosie: Agent connect/);
  assert.match(markup, /Registered by/);
  assert.match(markup, /Checks passed/);
  assert.match(markup, /Talk to another agent/);
  assert.match(markup, /Needs a factory connection/);
  assert.match(markup, /2 actions; ask waits for a person/);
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
  assert.equal(skillReviewItems([pendingSkill]).length, 2);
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
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
    return new Response(JSON.stringify(version({ status: 'approved' })), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const { SkillReviewQueue } = await import('./skills/SkillReviewQueue.js');
  const root = createRoot(document.getElementById('root')!);
  await act(async () => {
    root.render(<SkillReviewQueue skills={[pendingSkill]} canDecide onChanged={() => {}} />);
  });
  const approve = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Approve') && !(b.textContent ?? '').includes('Needs')) as HTMLButtonElement;
  await act(async () => approve.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  const continueBtn = [...dialog.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Continue') as HTMLButtonElement;
  await act(async () => continueBtn.click());
  const confirm = [...document.querySelectorAll('[role="dialog"] button')].find((b) => (b.textContent ?? '').includes('Approve 1.0.4')) as HTMLButtonElement;
  await act(async () => confirm.click());
  await act(async () => new Promise((r) => setTimeout(r, 30)));
  assert.ok(calls.some((c) => c.includes('POST') && c.includes('/registry/skills/agent-connect/versions/1.0.4/approve')), calls.join('\n'));
  globalThis.fetch = realFetch;
  await act(async () => root.unmount());
});

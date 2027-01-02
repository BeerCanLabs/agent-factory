import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BANNED_ON_SCREEN } from '@beercanlabs/factory-conformance/plain-language';
import type { AgentModelAccess, ApprovalItem } from '../api/types.js';
import {
  RESTRICT_LABEL,
  approvedAgentsLine,
  approvedForLine,
  canChooseModel,
  needsApprovalLine,
  replacedNoticeText,
  requestSentLine,
  restrictConfirm,
  restrictResultLine,
  restrictedBadge,
  restrictedStatus,
  revokeConfirm,
  useCaseProblem,
} from './model-access-model.js';
import { approveConfirm, changeSummary, rejectConfirm } from './approvals-model.js';
import { canDecideApproval, whoCanDecide } from '../auth/decide-model.js';

const access: AgentModelAccess = {
  agentId: 'ada',
  restrictedModels: ['fable', 'opus'],
  access: [{ agentId: 'ada', model: 'fable', useCase: 'Long contract reviews', requestedBy: 'u', approvedBy: 'a', approvedAt: '2026-12-26T00:00:00Z' }],
  pending: [{ approvalId: 'p1', model: 'opus', useCase: 'x', requestedAt: '2026-12-26T00:00:00Z' }],
  notices: [],
};

const request: ApprovalItem = {
  approvalId: 'p1',
  agentId: 'ada',
  runId: '',
  route: 'config',
  tool: 'change:model-access',
  argsSha256: '',
  state: 'pending',
  requestedAt: '2026-12-26T00:00:00Z',
  kind: 'change',
  change: { type: 'model-access', model: 'fable', useCase: 'Long contract reviews', requestedBy: 'cloudflare:sam@example.com' },
};

describe('M6 models kept for approved agents: console words', () => {
  it('M6 where an agent stands with a model, and whether the owner may choose it', () => {
    assert.equal(restrictedStatus({ name: 'haiku' }, access), 'open');
    assert.equal(restrictedStatus({ name: 'fable', restricted: true }, access), 'approved');
    assert.equal(restrictedStatus({ name: 'opus', restricted: true }, access), 'waiting');
    assert.equal(restrictedStatus({ name: 'zeta', restricted: true }, access), 'needs-approval');
    assert.equal(restrictedStatus({ name: 'zeta', restricted: true }, null), 'needs-approval');
    assert.equal(canChooseModel('open'), true);
    assert.equal(canChooseModel('approved'), true);
    assert.equal(canChooseModel('waiting'), false);
    assert.equal(canChooseModel('needs-approval'), false);
    assert.equal(restrictedBadge('open'), '');
    assert.equal(restrictedBadge('needs-approval'), 'Needs approval');
    assert.equal(restrictedBadge('waiting'), 'Waiting for an admin');
  });

  it('M6 a use case is needed before asking', () => {
    assert.ok(useCaseProblem('  '));
    assert.ok(useCaseProblem('x'.repeat(2001)));
    assert.equal(useCaseProblem('Reviewing long contracts'), null);
  });

  it('M6 the owner is warned in plain words when the factory moved the agent', () => {
    assert.equal(
      replacedNoticeText({ model: 'fable', replacedBy: 'haiku', reason: 'restricted' }, 'Ada'),
      'fable is now kept for agents an admin has approved, so Ada now uses haiku instead. Ask for access to use fable again.',
    );
    assert.match(replacedNoticeText({ model: 'fable', replacedBy: 'haiku', reason: 'access-revoked' }, 'Ada'), /An admin took away Ada's access to fable/);
    assert.match(replacedNoticeText({ model: 'fable', reason: 'restricted' }, 'Ada'), /no longer uses it/);
  });

  it('M6 Approvals shows the request with its use case, and only an admin decides it', () => {
    const summary = changeSummary(request);
    assert.equal(summary?.heading, 'Use fable');
    assert.equal(summary?.detail, 'Use: Long contract reviews');
    assert.match(approveConfirm(request, { agentName: 'Ada' }), /^Ada may then use fable/);
    assert.match(rejectConfirm(request, '', 'Ada'), /^Ada cannot use fable/);
    const owner = { privileges: { agents: { ada: ['agents.roles.assign', 'approvals.decide'] } } } as any;
    assert.equal(canDecideApproval(owner, request), false, 'an owner never approves their own access');
    assert.equal(canDecideApproval({ roles: ['admin'], privileges: {} } as any, request), true);
    assert.equal(whoCanDecide(request), 'Only an admin can decide this.');
    const hidden = { ...request, change: undefined };
    assert.equal(changeSummary(hidden)?.heading, 'Use a model kept for approved agents');
  });

  it('M6 every line on these screens passes the plain-language list', () => {
    const lines = [
      RESTRICT_LABEL,
      restrictedBadge('approved'),
      restrictedBadge('waiting'),
      restrictedBadge('needs-approval'),
      needsApprovalLine('fable'),
      requestSentLine('fable'),
      approvedForLine({ useCase: 'contracts' }),
      replacedNoticeText({ model: 'fable', replacedBy: 'haiku', reason: 'restricted' }, 'Ada'),
      replacedNoticeText({ model: 'fable', reason: 'access-revoked' }, 'Ada'),
      restrictConfirm('fable', true, 'haiku'),
      restrictConfirm('fable', true, null),
      restrictConfirm('fable', false, 'haiku'),
      restrictResultLine('fable', true, ['ada', 'bea']),
      restrictResultLine('fable', true, []),
      restrictResultLine('fable', false, []),
      approvedAgentsLine(0),
      approvedAgentsLine(1),
      approvedAgentsLine(3),
      revokeConfirm('fable', 'Ada'),
      changeSummary(request)!.heading,
      changeSummary(request)!.detail,
      approveConfirm(request, { agentName: 'Ada' }),
      rejectConfirm(request, 'n', 'Ada'),
      whoCanDecide(request),
    ];
    const bad: string[] = [];
    for (const line of lines) for (const [what, re] of BANNED_ON_SCREEN) if (re.test(line)) bad.push(`${what}: ${line}`);
    assert.deepEqual(bad, []);
  });
});

import React from 'react';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { AdoptersPanel } from './AdoptersPanel.js';
import { VersionRow } from './VersionRow.js';
import type { SkillSummary, SkillVersion } from '../../api/types.js';

describe('skill screens show a legacy cloudflare: principal as user:', () => {
  it('the adopters panel renders requester and approver in canonical form', () => {
    const skill = {
      id: 's',
      visibility: 'public',
      versions: [],
      adopters: [
        { agentId: 'a1', version: '1.0.0', state: 'requested', requestedBy: 'cloudflare:x@example.com' },
        { agentId: 'a2', version: '1.0.0', state: 'approved', approvedBy: 'cloudflare:y@example.com' },
      ],
    } as unknown as SkillSummary;
    const html = renderToStaticMarkup(<AdoptersPanel skill={skill} canDecide={false} onAct={() => {}} />);
    assert.match(html, /asked by user:x@example\.com/);
    assert.match(html, /approved by user:y@example\.com/);
    assert.doesNotMatch(html, /cloudflare:/);
  });
  it('RT8 the version row and the approval show which tools may run at the same time, and nothing when there are none', () => {
    const skill = { id: 's', visibility: 'public', versions: [], adopters: [] } as unknown as SkillSummary;
    const row = (parallelTools?: string[]) => {
      const version = { version: '1.0.0', repo: 'https://example.com/org/repo', commit: 'abcdef1234567', path: '.', status: 'pending', tests: 'passed', registeredBy: 'user:r@example.com', registeredAt: '2026-01-01T00:00:00Z', manifest: { requires: { routes: [], connections: [], credentials: [], models: [] }, actions: [], parallelTools } } as unknown as SkillVersion;
      return renderToStaticMarkup(<VersionRow skill={skill} version={version} isLatestApproved={false} canDecide following={false} onDecide={() => {}} onRerun={() => {}} />);
    };
    assert.match(row(['find_event', 'find_free']), /may run at the same time.*find_event, find_free/);
    assert.doesNotMatch(row(), /at the same time/);
  });
  it('the version row renders a retirer and an approver in canonical form', () => {
    const skill = { id: 's', visibility: 'public', versions: [], adopters: [] } as unknown as SkillSummary;
    const version = {
      version: '1.0.0',
      repo: 'https://example.com/org/repo',
      commit: 'abcdef1234567',
      path: '.',
      status: 'approved',
      tests: 'passed',
      registeredBy: 'user:r@example.com',
      registeredAt: '2026-01-01T00:00:00Z',
      decidedBy: 'cloudflare:a@example.com',
      decidedAt: '2026-01-02T00:00:00Z',
      retired: true,
      retiredBy: 'cloudflare:b@example.com',
      retiredAt: '2026-01-03T00:00:00Z',
    } as unknown as SkillVersion;
    const html = renderToStaticMarkup(
      <VersionRow skill={skill} version={version} isLatestApproved={false} canDecide={false} following={false} onDecide={() => {}} onRerun={() => {}} />,
    );
    assert.match(html, /user:a@example\.com/);
    assert.match(html, /user:b@example\.com/);
    assert.doesNotMatch(html, /cloudflare:/);
  });
});

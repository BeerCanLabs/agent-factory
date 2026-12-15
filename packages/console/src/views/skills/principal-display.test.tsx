import React from 'react';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { AdoptersPanel } from './AdoptersPanel.js';
import type { SkillSummary } from '../../api/types.js';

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
});

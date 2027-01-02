// E11 (GAP-070): the report of actions agents tried that nobody approved, for an admin.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { offences, visibleText } from '@beercanlabs/factory-conformance/plain-language';
import { UndeclaredActionsTable } from './UndeclaredActionsView.js';
import type { UndeclaredAction } from '../api/types.js';
import { adminWhoami, memberWhoami, securityTab } from '../copy/screen-renders.js';

const at = '2026-12-24T10:00:00.000Z';
const actions: UndeclaredAction[] = [
  { agentId: 'ada', system: 'mail', method: 'POST', path: '/me/messages/{}/send', count: 3, lastSeen: at, outcome: 'refused' },
  { agentId: 'ada', system: 'mail', count: 1, lastSeen: at, outcome: 'recorded' },
];

describe('E11: the undeclared actions report in the console', () => {
  it('shows each agent, service, action, count and what happened, in plain words', () => {
    const html = renderToStaticMarkup(<UndeclaredActionsTable actions={actions} days={7} labelledBy="h" />);
    const text = visibleText(html);
    assert.match(text, /ada\s+mail\s+Send something \(POST\)\s+\/me\/messages\/\{\}\/send\s+3/);
    assert.match(text, /Refused/);
    assert.match(text, /Not recorded[\s\S]*Sent, only recorded/);
    assert.deepEqual(offences('undeclared actions', html), []);
  });
  it('says so when there is nothing', () => {
    assert.match(renderToStaticMarkup(<UndeclaredActionsTable actions={[]} days={7} labelledBy="h" />), /Nothing in the last 7 days/);
  });
  it('is an admin tab', () => {
    assert.match(securityTab(adminWhoami, 'not-approved'), /Actions not approved<\/h2>/);
    assert.match(securityTab(memberWhoami, 'not-approved'), /You don&#x27;t have access to this page/);
  });
});

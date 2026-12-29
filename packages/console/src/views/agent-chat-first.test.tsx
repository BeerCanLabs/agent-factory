// Demo agent-chat-first: factory helper permissions sit on Status; Chat is the first panel.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRecord } from '../api/types.js';
import { AgentWorkbench } from './AgentWorkbench.js';

const helper: AgentRecord = {
  id: 'agent-builder',
  name: 'Agent Builder',
  version: '1.0.0',
  state: 'SLEEPING',
  model: 'test-model',
  houseStaff: true,
  budgetExempt: true,
  houseStaffPrivileges: ['agents.read', 'agents.create', 'mcp.use'],
};

const ordinary: AgentRecord = {
  id: 'donna',
  name: 'Donna',
  version: '1.0.0',
  state: 'SLEEPING',
  model: 'test-model',
};

describe('agent page opens on chat', () => {
  it('a factory helper page keeps the Factory helper badge and puts the permissions list on Status only', () => {
    const chat = renderToStaticMarkup(
      <AgentWorkbench agent={helper} agents={[helper]} onSelectAgent={() => {}} onRefresh={() => {}} />,
    );
    assert.match(chat, /data-owner-label="agent-builder"[^>]*>Factory helper</);
    assert.match(chat, /Chat with Agent Builder/);
    assert.doesNotMatch(chat, /data-house-staff="agent-builder"/);
    assert.doesNotMatch(chat, /factory helper, fixed permissions, no budget/);

    const status = renderToStaticMarkup(
      <AgentWorkbench agent={helper} agents={[helper]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="status" />,
    );
    assert.match(status, /data-house-staff="agent-builder"/);
    assert.match(status, /factory helper, fixed permissions, no budget/);
    assert.match(status, /see the agents/);
  });

  it('an ordinary agent page still opens on chat and has no helper permissions panel', () => {
    const html = renderToStaticMarkup(
      <AgentWorkbench agent={ordinary} agents={[ordinary]} onSelectAgent={() => {}} onRefresh={() => {}} />,
    );
    assert.match(html, /Chat with Donna/);
    assert.doesNotMatch(html, /data-house-staff=/);
  });

  it('budget alerts still appear above the tabs', () => {
    const broke: AgentRecord = {
      ...ordinary,
      budget: { standing: 'exhausted', window: 'perDay', spentUsd: 5, limitUsd: 5 },
      currentSpendUsd: 5,
      spendLimitUsd: 5,
    };
    const html = renderToStaticMarkup(
      <AgentWorkbench agent={broke} agents={[broke]} onSelectAgent={() => {}} onRefresh={() => {}} />,
    );
    const banner = html.indexOf('is out of budget');
    const tabs = html.indexOf('data-tab="terminal"');
    assert.ok(banner !== -1 && tabs !== -1 && banner < tabs, 'out-of-budget alert sits above the tabs');
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRecord, ConsoleReplyItem } from '../api/types.js';
import { AgentWorkbench } from './AgentWorkbench.js';

const donna: AgentRecord = {
  id: 'donna',
  name: 'Donna',
  version: '1.0.0',
  state: 'SLEEPING',
  model: 'test-model',
};

describe('#782 AgentWorkbench conversation DMs', () => {
  it('AC 2: renders unprompted console DMs in seq order with the "sent to you" label', () => {
    const replies: ConsoleReplyItem[] = [
      { seq: 100, turnId: 't1', runId: 'r1', content: 'Normal reply text', at: '2026-12-07T00:00:01Z' },
      { seq: 150, runId: 'r2', content: 'Private follow-up DM', at: '2026-12-07T00:00:02Z', kind: 'dm', unprompted: true, unread: false },
      { seq: 200, turnId: 't2', runId: 'r3', content: 'Second normal reply', at: '2026-12-07T00:00:03Z' },
    ];
    const html = renderToStaticMarkup(
      <AgentWorkbench
        agent={donna}
        agents={[donna]}
        onSelectAgent={() => {}}
        onRefresh={() => {}}
        initialTab="terminal"
        initialReplies={replies}
        unreadCount={0}
      />,
    );

    const firstIdx = html.indexOf('Normal reply text');
    const dmIdx = html.indexOf('Private follow-up DM');
    const thirdIdx = html.indexOf('Second normal reply');
    assert.ok(firstIdx !== -1 && dmIdx !== -1 && thirdIdx !== -1, 'expected all replies and DMs in output');
    assert.ok(firstIdx < dmIdx && dmIdx < thirdIdx, 'expected reply -> DM -> reply chronological order');

    // Only the DM entry gets the "sent to you" label.
    const sentToYouMatches = html.match(/>sent to you</g) ?? [];
    assert.equal(sentToYouMatches.length, 1);
    assert.match(html, /data-entry-kind="dm"[\s\S]*?>sent to you<[\s\S]*?Private follow-up DM/);
    assert.doesNotMatch(html, /replies are not shown in the console yet/);
    // AC 4: zero unread shows no unread badge on the tab.
    assert.doesNotMatch(html, /data-unread-badge=/);
  });

  it('AC 1 & AC 2: opening with unreadCount > 0 defaults straight to the conversation tab with no stale badge', () => {
    const replies: ConsoleReplyItem[] = [
      { seq: 10, runId: 'r1', content: 'Waiting DM for you', at: '2026-12-07T00:00:01Z', kind: 'dm', unprompted: true, unread: false },
    ];
    const html = renderToStaticMarkup(
      <AgentWorkbench
        agent={donna}
        agents={[donna]}
        onSelectAgent={() => {}}
        onRefresh={() => {}}
        unreadCount={1}
        initialReplies={replies}
      />,
    );
    assert.match(html, /Waiting DM for you/);
    assert.match(html, />sent to you</);
    // Because it opened straight onto 'terminal', no unread tab badge lingers on 'terminal'.
    assert.doesNotMatch(html, /data-unread-badge=/);
  });

  it('AC 1: shows accessible unread badge on the terminal tab when viewing another tab', () => {
    const html = renderToStaticMarkup(
      <AgentWorkbench
        agent={donna}
        agents={[donna]}
        onSelectAgent={() => {}}
        onRefresh={() => {}}
        unreadCount={2}
        initialTab="runtime"
      />,
    );
    assert.match(html, /data-unread-badge="donna"/);
    assert.match(html, /2 unread messages from Donna/);
  });
});

describe('out-of-budget banner on the agent detail', () => {
  const render = (agent: AgentRecord) =>
    renderToStaticMarkup(<AgentWorkbench agent={agent} agents={[agent]} onSelectAgent={() => {}} onRefresh={() => {}} unreadCount={0} />);
  it('shows a banner with the used-up window when the factory says the agent is out of budget', () => {
    const html = render({ ...donna, state: 'ERROR', budget: { standing: 'exhausted', window: 'perMonth', spentUsd: 30.41, limitUsd: 30 } });
    assert.match(html, /data-budget-banner="donna"/);
    assert.match(html, /Donna is out of budget\./);
    assert.match(html, /spent \$30\.41 of its \$30\.00 monthly budget/);
  });
  it('shows no banner for an agent in good standing', () => {
    const html = render({ ...donna, budget: { standing: 'ok', window: null, spentUsd: 1, limitUsd: 30 } });
    assert.doesNotMatch(html, /data-budget-banner/);
  });
});

describe('E1-S2 no submind wording in the workbench', () => {
  it('renders no text or attribute containing submind in any case', () => {
    const a: AgentRecord = { id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-model' };
    const html = renderToStaticMarkup(
      <AgentWorkbench agent={a} agents={[a]} onSelectAgent={() => {}} onRefresh={() => {}} unreadCount={0} />,
    );
    assert.doesNotMatch(html, /submind/i);
  });
});

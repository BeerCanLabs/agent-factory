import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRecord, ConsoleReplyCause, ConsoleReplyItem } from '../api/types.js';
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
        initialTab="status"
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

describe('E5-S2 conversation tab names why no reply can arrive', () => {
  const render = (cause?: ConsoleReplyCause) =>
    renderToStaticMarkup(
      <AgentWorkbench
        agent={donna}
        agents={[donna]}
        onSelectAgent={() => {}}
        onRefresh={() => {}}
        initialTab="terminal"
        {...(cause ? { initialCause: cause } : {})}
      />,
    );

  it('AC a: no agent running shows that sentence and a next action', () => {
    const html = render('no_agent_running');
    assert.match(html, /data-reply-cause="no_agent_running"/);
    assert.match(html, /No agent is running/);
    assert.match(html, /Open Status to see why it is not running/);
    assert.doesNotMatch(html, /deploy or start/i);
  });

  it('AC a: a PENDING_BUDGET agent points to the budget notice, not Status', () => {
    const budget: AgentRecord = { ...donna, state: 'PENDING_BUDGET' };
    const html = renderToStaticMarkup(
      <AgentWorkbench agent={budget} agents={[budget]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="terminal" initialCause="no_agent_running" />,
    );
    assert.match(html, /an admin uses Set budget at the top of this page/);
    assert.doesNotMatch(html, /Open Status/);
  });

  it('AC b: no model route shows that sentence and a next action', () => {
    const html = render('no_model_route');
    assert.match(html, /data-reply-cause="no_model_route"/);
    assert.match(html, /has no AI model to use/i);
    assert.match(html, /Models/);
  });

  it('AC c: an agent that does not answer shows the unreachable sentence', () => {
    const html = render('agent_unreachable');
    assert.match(html, /data-reply-cause="agent_unreachable"/);
    assert.match(html, /unreachable/i);
  });

  it('AC d: a healthy fixture shows no cause banner', () => {
    assert.doesNotMatch(render(), /data-reply-cause=/);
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

describe('X1207 (#1207) house staff detail', () => {
  it('shows the fixed privilege set and "No budget applies"', () => {
    const staff: AgentRecord = { ...donna, id: 'agent-builder', name: 'Agent Builder', budgetExempt: true, houseStaff: true, houseStaffPrivileges: ['agents.create', 'agents.settings.set'], houseStaffNote: 'House staff do only their own job. No role, group or skill widens them.' };
    const chat = renderToStaticMarkup(<AgentWorkbench agent={staff} agents={[staff]} onSelectAgent={() => {}} onRefresh={() => {}} />);
    assert.doesNotMatch(chat, /data-house-staff="agent-builder"/);
    const html = renderToStaticMarkup(<AgentWorkbench agent={staff} agents={[staff]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="status" />);
    assert.match(html, /data-house-staff="agent-builder"/);
    assert.match(html, /create agents/);
    assert.match(html, /change agents(&#x27;|')? settings/);
    assert.doesNotMatch(html, /agents\.create|agents\.settings\.set/);
    assert.match(html, /No budget applies/);
    assert.match(html, /no role, group, skill or setting adds to it/);
  });
});

describe('#1329 readable web chat', () => {
  const desk: AgentRecord = { id: 'desk', name: 'Front Desk', version: '1.0.0', state: 'SLEEPING', model: 'test-model' };
  const finley: AgentRecord = { id: 'finley', name: 'Chuck Finley', version: '1.0.0', state: 'SLEEPING', model: 'test-model' };

  it('renders a Chat tab, message bubbles, Markdown, and a human placeholder', () => {
    const replies: ConsoleReplyItem[] = [
      {
        seq: 1,
        turnId: 't1',
        runId: 'r1',
        content: '# Plan\n\n| Item | State |\n| --- | --- |\n| Chat | Ready |\n\n- keep tables\n\nHello **Donna**\n[no tools called]',
        footnote: '[no tools called]',
        at: '2026-12-21T16:50:10.605Z',
      },
    ];
    const html = renderToStaticMarkup(
      <AgentWorkbench agent={donna} agents={[donna]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="terminal" initialReplies={replies} />,
    );
    assert.match(html, />Chat</);
    assert.doesNotMatch(html, /Live Mailbox &amp; Terminal/);
    assert.match(html, /placeholder="Message Donna\.\.\."/);
    assert.doesNotMatch(html, /Inject follow-up turn into warm container mailbox/);
    assert.match(html, /data-entry-kind="reply"/);
    assert.match(html, /<h1[^>]*>Plan<\/h1>/);
    assert.match(html, /<table[\s\S]*Chat[\s\S]*Ready/);
    assert.match(html, /<strong>Donna<\/strong>/);
    assert.doesNotMatch(html, /\[no tools called\]/);
    assert.doesNotMatch(html, /\[2026-12-21T16:50:10\.605Z\]/);
    assert.match(html, /<time dateTime="2026-12-21T16:50:10.605Z">[^<]+<\/time>/);
    assert.doesNotMatch(html, /Agent &gt;&gt;/);
  });

  it('labels a holder reply as speaking for the open agent', () => {
    const replies: ConsoleReplyItem[] = [
      { seq: 2, turnId: 't2', runId: 'r2', content: 'Budget is on track.', at: '2026-12-21T16:51:00.000Z', agentId: 'finley' },
    ];
    const html = renderToStaticMarkup(
      <AgentWorkbench
        agent={desk}
        agents={[desk, finley]}
        onSelectAgent={() => {}}
        onRefresh={() => {}}
        initialTab="terminal"
        initialReplies={replies}
      />,
    );
    assert.match(html, /Chuck Finley \(for Front Desk\)/);
  });

  it('shows a hand-off banner with Return to the open agent', () => {
    const html = renderToStaticMarkup(
      <AgentWorkbench
        agent={desk}
        agents={[desk, finley]}
        onSelectAgent={() => {}}
        onRefresh={() => {}}
        initialTab="terminal"
        initialHandoff={{ holder: 'finley', frontDoor: 'desk' }}
      />,
    );
    assert.match(html, /data-handoff-banner="desk"/);
    assert.match(html, /You(?:'|&#x27;)re talking with Chuck Finley/);
    assert.match(html, /Return to Front Desk/);
  });
});

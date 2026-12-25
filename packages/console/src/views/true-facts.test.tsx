// GAP-425 (console map demo d1): screens state only true facts. Each view is rendered with fixtures and must carry none
// of the hard-coded infrastructure claims it used to print, and the agent page shows the factory's own values.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRecord } from '../api/types.js';
import { AgentWorkbench } from './AgentWorkbench.js';
import { FleetView } from './FleetView.js';
import { TriageView } from './TriageView.js';
import { LedgerView } from './LedgerView.js';
import { StudioView } from './StudioView.js';
import { Header } from '../components/Header.js';
import { Sidebar } from '../components/Sidebar.js';
import { memorySizeLabel } from '../components/agent-facts.js';
import { offences } from '@beercanlabs/factory-conformance/plain-language';

/** What the factory returns today for an agent it has not measured: a made-up bucket path and a zero size. */
const ada: AgentRecord = {
  id: 'ada',
  name: 'Ada',
  version: '1.0.0',
  state: 'SLEEPING',
  model: 'test-model',
  lastStateChange: '2026-12-01T10:00:00.000Z',
  mindPrefix: 's3://beercanlabs-minds/ada/',
  sqliteSizeKb: 0,
};


const tabs = ['status', 'retire'] as const;
const screens: Record<string, string> = {
  ...Object.fromEntries(
    tabs.map((tab) => [
      `agent page (${tab})`,
      renderToStaticMarkup(
        <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab={tab} unreadCount={0} />,
      ),
    ]),
  ),
  'agent list': renderToStaticMarkup(<FleetView agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} />),
  Problems: renderToStaticMarkup(<TriageView />),
  'Activity log': renderToStaticMarkup(<LedgerView />),
  Studio: renderToStaticMarkup(<StudioView onRefresh={() => {}} />),
  header: renderToStaticMarkup(<Header onRefresh={() => {}} isRefreshing={false} />),
  sidebar: renderToStaticMarkup(
    <Sidebar currentScreen="fleet" onSelectScreen={() => {}} pendingApprovalsCount={0} activeAgentsCount={1} />,
  ),
};

describe('GAP-425 d1: screens state only true facts', () => {
  for (const [name, html] of Object.entries(screens)) {
    it(`${name} carries no hard-coded cloud, storage or org claim`, () => {
      // The shared banned-terms list (GAP-435) holds the cloud literals and false claims this screen used to print.
      assert.deepEqual(offences(name, html), []);
    });
  }

  it('the agent Status tab shows only the values the factory returned (slice 4: Runtime and Memory in one tab)', () => {
    const status = screens['agent page (status)'];
    assert.match(status, /data-status-facts="ada"/);
    assert.match(status, />Ready, idle</);
    assert.match(status, />test-model</);
    // No warm-down and no memory size were reported, so neither row is shown, and nothing is invented.
    assert.doesNotMatch(status, /Goes to sleep|Memory<\/dt>|Not reported/);
    const reported = renderToStaticMarkup(
      <AgentWorkbench agent={{ ...ada, warmDownSeconds: 300, sqliteSizeKb: 2355 }} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="status" unreadCount={0} />,
    );
    assert.match(reported, /after 300 seconds with no work/);
    assert.match(reported, />2\.3 MB saved</);
  });

  it('a reported memory size is shown; zero or missing reads "Not reported"', () => {
    assert.equal(memorySizeLabel(2048), '2.0 MB');
    assert.equal(memorySizeLabel(12), '12 KB');
    assert.equal(memorySizeLabel(0), 'Not reported');
    assert.equal(memorySizeLabel(undefined), 'Not reported');
  });

  it('the header ledger badge starts as "not checked for changes"', () => {
    assert.match(screens.header, /data-ledger-badge="not-checked"[^>]*>not checked for changes</);
  });

  it('the agent list shows no version the factory did not report', () => {
    assert.doesNotMatch(screens['agent list'], />v\d/);
    const versioned = renderToStaticMarkup(
      <FleetView agents={[{ ...ada, installedVersion: '2.3.4' }]} onSelectAgent={() => {}} onRefresh={() => {}} />,
    );
    assert.match(versioned, />v2\.3\.4</);
  });
});

describe('GAP-436: the Agents page and header in plain, true words', () => {
  it('the cost card names a monthly budget only when one is set', () => {
    const none = renderToStaticMarkup(<FleetView agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} />);
    assert.match(none, /Spent this month/);
    assert.match(none, /No budget set/);
    assert.doesNotMatch(none, /No monthly budget set/);
    // GAP-452: daily budgets are named, never "No monthly budget set".
    const daily = renderToStaticMarkup(<FleetView agents={[{ ...ada, spendLimitUsd: 5, budgetUsd: { perDay: 5 } }]} onSelectAgent={() => {}} onRefresh={() => {}} />);
    assert.match(daily, /Daily budgets: \$5\.00 a day/);
    assert.doesNotMatch(daily, /No monthly budget set|No budget set/);
    const set = renderToStaticMarkup(<FleetView agents={[{ ...ada, spendLimitMonthlyUsd: 20 }]} onSelectAgent={() => {}} onRefresh={() => {}} />);
    assert.match(set, /of \$20\.00 monthly budget/);
    assert.match(set, /Budget \$20\.00 a month/);
  });

  it('the spend line says "No budget set" for an agent with no limit, and counts working and asleep agents', () => {
    const html = screens['agent list'];
    assert.match(html, /No budget set/);
    assert.match(html, /Working now/);
    assert.match(html, /Ready, idle: 1 \(costs nothing\)/);
  });

  it('the header says "Activity log" with a Check for changes button', () => {
    assert.match(screens.header, />Activity log</);
    assert.match(screens.header, />Check for changes</);
  });
});

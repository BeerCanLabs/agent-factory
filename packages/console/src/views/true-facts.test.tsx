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

const BANNED = [
  'AWS ECS Fargate',
  'ECS task',
  'vpc-factory-private',
  'factory-gatekeeper-egress:3001',
  'Recently',
  'SQLite',
  'PRAGMA WAL',
  'S3 WAL',
  'S3 Remote Mind Vault',
  'beercanlabs-minds',
  'EventBridge',
  'Object Lock',
  'Secrets Manager',
  'IAM Task Role',
  '123456789012',
  'dkr.ecr',
  'BeerCanLabs Engine',
  'v0.1.0',
  'Cryptographically Sealed',
  // GAP-436: internal or never-reported text on the Agents page and the header.
  'Perimeter Isolation',
  'No Public IPs',
  'gatekeeper-egress',
  'Active Containers',
  'Cold / Sleeping',
  'allocated budget',
  'Persistence',
  'Department',
  'Ledger WORM',
  'Pending Verify',
  'Pre-Flight Passed',
];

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
      for (const banned of BANNED) assert.ok(!html.includes(banned), `${name} shows "${banned}"`);
    });
  }

  it('the agent Status tab shows only the values the factory returned (slice 4: Runtime and Memory in one tab)', () => {
    const status = screens['agent page (status)'];
    assert.match(status, /data-status-facts="ada"/);
    assert.match(status, />Asleep</);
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

  it('the header ledger badge starts as "Not checked yet"', () => {
    assert.match(screens.header, /data-ledger-badge="not-checked"[^>]*>Not checked yet</);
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
    assert.match(none, /No monthly budget set/);
    const set = renderToStaticMarkup(<FleetView agents={[{ ...ada, spendLimitMonthlyUsd: 20 }]} onSelectAgent={() => {}} onRefresh={() => {}} />);
    assert.match(set, /of \$20\.00 monthly budget/);
    assert.match(set, /Limit \$20\/month/);
  });

  it('the spend line says "No budget set" for an agent with no limit, and counts working and asleep agents', () => {
    const html = screens['agent list'];
    assert.match(html, /No budget set/);
    assert.match(html, /Working now/);
    assert.match(html, /1 asleep \(costs nothing\)/);
  });

  it('the header says "Activity log" with a Check button', () => {
    assert.match(screens.header, /Activity log:/);
    assert.match(screens.header, />Check</);
  });
});

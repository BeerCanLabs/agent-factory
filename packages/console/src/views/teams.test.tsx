// RT9: the Teams tab says who works for whom, and warns an admin before a limit is reached, in plain words.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { offences } from '@beercanlabs/factory-conformance/plain-language';
import type { AddonSetup, AgentRecord, Team } from '../api/types.js';
import { TeamsPanel } from './TeamsView.js';
import { capacityLine, listOf, teamIdFrom, teamWork } from './teams-model.js';

const teams: Team[] = [
  { id: 'east', name: 'East', members: ['user:ann'], channels: ['discord:1'], agents: ['coder'] },
  { id: 'west', name: 'West', members: [], channels: [], agents: [] },
];
const agents = [
  { id: 'coder', name: 'Coder', teams: ['east', 'west'], jobs: [{ teamId: 'east', running: 20, waiting: 1 }] },
  { id: 'solo', name: 'Solo' },
] as unknown as AgentRecord[];

describe('RT9 the Teams tab', () => {
  it('shows each agent’s running and waiting jobs by team, idle teams too', () => {
    assert.deepEqual(teamWork(teams, agents).map((w) => [w.agent, w.team, w.running, w.waiting]), [['Coder', 'East', 20, 1], ['Coder', 'West', 0, 0]]);
  });

  it('is in plain words, with the warning and the account’s limit', () => {
    const warning = 'The number of running jobs is close to the limit of your cloud account. Ask your cloud provider to raise it before jobs have to wait.';
    const html = renderToStaticMarkup(<TeamsPanel teams={teams} agents={agents} capacity={{ running: 20, waiting: 1, accountLimit: 25, warnings: [{ kind: 'cloud_tasks_near_limit', at: '2026-01-01T00:00:00Z', message: warning }] }} onSave={() => {}} onDelete={() => {}} onServe={() => {}} />);
    assert.ok(html.includes(warning));
    assert.ok(html.includes('Your cloud account can run 25 at once.'));
    assert.deepEqual(offences('teams', html), []);
  });

  it('shows an add-on that adds teams, and says when it is paused (AS7)', () => {
    const setup = { addon: 'fleet', approval: { teamPrefix: 'fleet-', agents: [{ agent: 'coder' }], approvedBy: 'user:root', approvedAt: '2026-12-31T10:00:00Z' }, newTeams: { perDay: 20, addedLast24Hours: 3, paused: false, pausedSince: null }, teamsUsed: 7 };
    const show = (addons?: AddonSetup[]) => renderToStaticMarkup(<TeamsPanel teams={teams} agents={agents} addons={addons} onSave={() => {}} onDelete={() => {}} onServe={() => {}} />);
    assert.doesNotMatch(show(), /Add-ons that add teams/);
    const working = show([setup]);
    assert.match(working, /7 teams, 3 new in the last 24 hours\..*Approved by user:root .* for Coder\./);
    assert.doesNotMatch(working, /Paused/);
    const paused = show([{ ...setup, newTeams: { ...setup.newTeams, addedLast24Hours: 20, paused: true, pausedSince: '2026-12-31T12:00:00Z' } }]);
    assert.match(paused, /role="status"[^>]*>Paused since .*It adds no new team until an admin switches it back on.*resume-setup fleet/);
    assert.match(show([{ ...setup, approval: null }]), /Its approval was withdrawn/);
    assert.deepEqual(offences('teams', working + paused), []);
  });

  it('reads what the admin types', () => {
    assert.deepEqual(listOf('user:a\n user:b, user:a\n\n'), ['user:a', 'user:b']);
    assert.equal(teamIdFrom(' Claims — East 2 '), 'claims-east-2');
    assert.equal(teamIdFrom('---'), '');
    assert.equal(capacityLine({ running: 1, waiting: 0, warnings: [] }), '1 job running, 0 waiting.');
  });
});

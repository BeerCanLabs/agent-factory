import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addonSetupApproval } from './addon-setup.js';

const AGENT = { agent: 'acme-tessa', serveTeams: true, workflows: ['fleet-tessa.yml'] };
const GOOD = { teamPrefix: 'fleet-', newTeamsPerDay: 5, agents: [AGENT, { agent: 'acme-thanos', serveTeams: false, workflows: ['fleet-thanos.yml'] }] };

describe('AS7: what an admin may approve for an add-on that sets up products', () => {
  it('accepts exact agents, exact workflow files, a prefix and a number', () => {
    assert.deepEqual(addonSetupApproval(GOOD), { ok: true, value: GOOD });
    const { newTeamsPerDay: _n, ...rest } = GOOD;
    assert.deepEqual(addonSetupApproval(rest), { ok: true, value: { ...GOOD, newTeamsPerDay: 20 } });
    assert.deepEqual(addonSetupApproval({ ...GOOD, agents: [{ ...AGENT, hookTeams: true, workspace: true }] }), { ok: true, value: { ...GOOD, agents: [{ ...AGENT, hookTeams: true, workspace: true }] } });
    assert.deepEqual(addonSetupApproval({ ...GOOD, agents: [{ ...AGENT, hookTeams: false, workspace: false }] }), { ok: true, value: { ...GOOD, agents: [AGENT] } });
  });
  it('refuses anything open-ended, unknown, repeated or empty', () => {
    for (const bad of [
      null, [], {}, { ...GOOD, routes: ['github'] }, { ...GOOD, budgetUsd: {} },
      { ...GOOD, teamPrefix: '' }, { ...GOOD, teamPrefix: '-' }, { ...GOOD, teamPrefix: 'fleet' }, { ...GOOD, teamPrefix: '*-' }, { ...GOOD, teamPrefix: 'Fleet-' },
      { ...GOOD, newTeamsPerDay: 0 }, { ...GOOD, newTeamsPerDay: 501 }, { ...GOOD, newTeamsPerDay: 1.5 }, { ...GOOD, newTeamsPerDay: '3' }, { ...GOOD, newTeamsPerDay: null },
      { ...GOOD, maxTeams: 300 }, { ...GOOD, maxTeamsPerPerson: 5 },
      { ...GOOD, agents: [] }, { ...GOOD, agents: '*' }, { ...GOOD, agents: [AGENT, AGENT] },
      ...[{ agent: '*' }, { agent: '' }, { serveTeams: undefined }, { serveTeams: 'yes' }, { workflows: undefined }, { workflows: ['*'] }, { workflows: ['*.yml'] }, { workflows: ['a/b.yml'] }, { workflows: ['a.yml', 'a.yml'] }, { serveTeams: false, workflows: [] }, { ref: 'dev' }, { hookTeams: 'yes' }, { hookTeams: null }, { hookTeams: true, serveTeams: false }, { workspace: ['acme/app'] }, { workspace: true, serveTeams: false }].map((x) => ({ ...GOOD, agents: [{ ...AGENT, ...x }] })),
    ]) assert.equal(addonSetupApproval(bad).ok, false, JSON.stringify(bad));
  });
});

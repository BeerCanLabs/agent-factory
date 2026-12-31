import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addonSetupApproval } from './addon-setup.js';

const AGENT = { agent: 'acme-tessa', serveTeams: true, workflows: ['fleet-tessa.yml'] };
const GOOD = { teamPrefix: 'fleet-', maxTeams: 300, agents: [AGENT, { agent: 'acme-thanos', serveTeams: false, workflows: ['fleet-thanos.yml'] }] };

describe('AS7: what an admin may approve for an add-on that sets up products', () => {
  it('accepts exact agents, exact workflow files, a prefix and a number', () => {
    assert.deepEqual(addonSetupApproval(GOOD), { ok: true, value: GOOD });
    assert.deepEqual(addonSetupApproval({ ...GOOD, maxTeamsPerPerson: 5 }), { ok: true, value: { ...GOOD, maxTeamsPerPerson: 5 } });
  });
  it('refuses anything open-ended, unknown, repeated or empty', () => {
    for (const bad of [
      null, [], {}, { ...GOOD, routes: ['github'] }, { ...GOOD, budgetUsd: {} },
      { ...GOOD, teamPrefix: '' }, { ...GOOD, teamPrefix: '-' }, { ...GOOD, teamPrefix: 'fleet' }, { ...GOOD, teamPrefix: '*-' }, { ...GOOD, teamPrefix: 'Fleet-' },
      { ...GOOD, maxTeams: 0 }, { ...GOOD, maxTeams: 501 }, { ...GOOD, maxTeams: 1.5 }, { ...GOOD, maxTeams: '3' }, { ...GOOD, maxTeams: undefined },
      { ...GOOD, maxTeamsPerPerson: 0 }, { ...GOOD, maxTeamsPerPerson: 501 }, { ...GOOD, maxTeamsPerPerson: '5' }, { ...GOOD, maxTeamsPerPerson: null },
      { ...GOOD, agents: [] }, { ...GOOD, agents: '*' }, { ...GOOD, agents: [AGENT, AGENT] },
      ...[{ agent: '*' }, { agent: '' }, { serveTeams: undefined }, { serveTeams: 'yes' }, { workflows: undefined }, { workflows: ['*'] }, { workflows: ['*.yml'] }, { workflows: ['a/b.yml'] }, { workflows: ['a.yml', 'a.yml'] }, { serveTeams: false, workflows: [] }, { ref: 'dev' }].map((x) => ({ ...GOOD, agents: [{ ...AGENT, ...x }] })),
    ]) assert.equal(addonSetupApproval(bad).ok, false, JSON.stringify(bad));
  });
});

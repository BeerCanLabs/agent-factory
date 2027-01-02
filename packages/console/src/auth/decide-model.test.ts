import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { canDecideApproval, decideSummary, roleLine, whoCanDecide } from './decide-model.js';

const admin = { actor: 'user:dale', roles: ['admin'], privileges: { fleet: ['approvals.decide'] }, grants: [{ role: 'admin', source: 'direct', scope: { kind: 'fleet' } }] };
const operator = { actor: 'user:op', roles: ['operator'], privileges: { fleet: [], agents: { a: ['approvals.decide', 'agents.wake'], b: ['agents.wake'] } }, grants: [{ role: 'operator', source: 'group', scope: { kind: 'fleet' } }] };
const stranger = { actor: 'user:op2', roles: ['operator'], privileges: { fleet: [], agents: {} }, grants: [] };
const oldApprover = { actor: 'user:old', roles: ['approver'], privileges: { fleet: [], agents: {} }, grants: [{ role: 'approver', source: 'direct', scope: { kind: 'fleet' } }] };

describe('X1203 decide model', () => {
  it('an operator who owns no agent cannot decide another agent\'s approval, and is told who can', () => {
    const a = { kind: 'tool', agentId: 'zed' };
    assert.equal(canDecideApproval(stranger, a), false);
    assert.match(whoCanDecide(a), /admin or an owner of zed/);
  });
  it('an agent owner decides their agent\'s approval', () => {
    assert.equal(canDecideApproval(operator, { kind: 'tool', agentId: 'a' }), true);
    assert.equal(canDecideApproval(operator, { kind: 'tool', agentId: 'b' }), false);
  });
  it('a person named on a decision hold decides it; nobody else does', () => {
    const hold = { kind: 'decision', agentId: 'zed', hold: { approvers: ['Dsackr'] } };
    assert.equal(canDecideApproval({ ...stranger, githubLogin: 'dsackr' }, hold), true);
    assert.equal(canDecideApproval(stranger, hold), false);
    assert.equal(canDecideApproval(admin, hold), false);
    assert.match(whoCanDecide(hold), /named on this hold/);
  });
  it('a [bot] login never decides a hold, as on the server, and the line says one non-bot login is needed', () => {
    const hold = { kind: 'decision', agentId: 'zed', hold: { approvers: ['ci[bot]'] } };
    assert.equal(canDecideApproval({ ...stranger, githubLogin: 'ci[bot]' }, hold), false);
    assert.match(whoCanDecide(hold), /exactly one linked GitHub login/);
  });
  it('an old fleet approver grant decides nothing it does not own or is not named on', () => {
    assert.equal(canDecideApproval(oldApprover, { kind: 'tool', agentId: 'a' }), false);
    assert.equal(canDecideApproval(oldApprover, { kind: 'decision', agentId: 'a', hold: { approvers: ['x'] } }), false);
  });
  it('a change approval needs agents.roles.assign on that agent, not approvals.decide', () => {
    const teamMember = { ...stranger, privileges: { fleet: [], agents: { a: ['approvals.decide'] } } };
    const lead = { ...stranger, privileges: { fleet: [], agents: { a: ['agents.roles.assign'] } } };
    assert.equal(canDecideApproval(teamMember, { kind: 'change', agentId: 'a' }), false);
    assert.equal(canDecideApproval(lead, { kind: 'change', agentId: 'a' }), true);
    assert.equal(canDecideApproval(lead, { kind: 'tool', agentId: 'a' }), false);
    assert.equal(canDecideApproval(admin, { kind: 'change', agentId: 'a' }), true);
  });
  it('the header line says in plain words what the person can run and approve (GAP-436)', () => {
    assert.equal(decideSummary(admin), 'Admin: can change everything, and decide any approval except one that names another person');
    assert.equal(decideSummary(operator), 'Operator: can run every agent and approve what a asks for');
    assert.doesNotMatch(decideSummary(admin) + decideSummary(operator), /grant|identity-provider|decision holds/);
  });
  it('GAP-438 (d4): a fleet viewer who owns one agent is the owner of that agent, by name', () => {
    const sam = { actor: 'user:sam', roles: ['viewer'], privileges: { fleet: ['agents.read'], agents: { ada: ['agents.converse', 'agents.wake', 'approvals.decide'] } } };
    assert.equal(decideSummary(sam, { ada: 'Ada' }), 'Owner of Ada: can chat with Ada and approve what Ada asks for');
    assert.deepEqual(roleLine(sam, { ada: 'Ada' }), { title: 'Owner of Ada', detail: 'can chat with Ada and approve what Ada asks for' });
    assert.doesNotMatch(decideSummary(sam), /whole factory|Real role|Agent owner|viewer/i);
    const member = { actor: 'user:steph', roles: [], privileges: { fleet: [], agents: { donna: ['agents.converse', 'agents.wake'] } } };
    assert.equal(decideSummary(member, { donna: 'Donna' }), 'Can chat with Donna and approve holds that name you');
    assert.equal(decideSummary({ actor: 'user:v', roles: ['viewer'], privileges: { fleet: ['agents.read'], agents: {} } }), 'Viewer: can look at agents, costs and approvals, and approve holds that name you');
  });
});

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { NO_ROLE_LABEL, filterAccess, grantsToCreate, groupGrants, clearRetiredSubject } from './people-model.js';

const principals = [{ id: 'user:dale', displayName: 'Dale' }, { id: 'user:ada', displayName: 'Ada' }];
const grants = [
  { id: 'g1', subject: 'user:dale', role: 'admin', scope: { kind: 'fleet' } },
  { id: 'g2', subject: 'user:ada', role: 'member', scope: { kind: 'agent', id: 'donna' } },
  { id: 'g3', subject: 'user:ada', role: 'member', scope: { kind: 'agent', id: 'archie' } },
  { id: 'g4', subject: 'user:ada', role: 'accountable-lead', scope: { kind: 'agent', id: 'donna' } },
  { id: 'g5', subject: 'user:ada', role: 'viewer', scope: { kind: 'fleet' }, state: 'revoked' },
];

it('#436: grants group per person by role and scope, with friendly names, active grants only', () => {
  const rows = groupGrants(principals, grants, { donna: 'Donna', archie: 'Archie' });
  assert.deepEqual(rows.map((r) => r.name), ['Ada', 'Dale']);
  const ada = rows[0];
  assert.deepEqual(ada.fleet, [], 'revoked grants are not shown');
  assert.deepEqual(ada.agents.map((r) => [r.role, r.items.map((i) => i.name)]), [['accountable-lead', ['Donna']], ['member', ['Archie', 'Donna']]]);
  assert.deepEqual(rows[1].fleet, [{ role: 'admin', grantId: 'g1' }]);
});

it('#436: search matches names, ids, roles and agents', () => {
  const rows = groupGrants(principals, grants, { donna: 'Donna' });
  assert.deepEqual(filterAccess(rows, 'donna').map((r) => r.subject), ['user:ada']);
  assert.deepEqual(filterAccess(rows, 'ADMIN').map((r) => r.subject), ['user:dale']);
  assert.equal(filterAccess(rows, '').length, 2);
});

it('#436: granting is person → role → scope (fleet, or one grant per chosen agent)', () => {
  assert.deepEqual(grantsToCreate('user:ada', 'operator', 'fleet', []), [{ subject: 'user:ada', role: 'operator', scope: { kind: 'fleet' } }]);
  assert.deepEqual(grantsToCreate('user:ada', 'member', 'agents', ['donna', 'archie', 'donna']).map((g) => g.scope), [{ kind: 'agent', id: 'donna' }, { kind: 'agent', id: 'archie' }]);
  assert.deepEqual(grantsToCreate('user:ada', 'member', 'fleet', []), [], 'agent roles are not fleet roles');
  assert.deepEqual(grantsToCreate('', 'viewer', 'fleet', []), []);
});

it('E2-S5 AC1: a person who signed in and holds no role is listed with the label No role', () => {
  const withNew = [...principals, { id: 'user:newhire', displayName: 'newhire@example.com' }];
  const rows = groupGrants(withNew, grants);
  const hire = rows.find((r) => r.subject === 'user:newhire')!;
  assert.equal(hire.roleLabel, NO_ROLE_LABEL);
  assert.equal(NO_ROLE_LABEL, 'No role');
  assert.equal(hire.noRole, true);
  assert.deepEqual(filterAccess(rows, 'no role').map((r) => r.subject), ['user:newhire']);
  const ada = rows.find((r) => r.subject === 'user:ada')!;
  assert.equal(ada.noRole, false, 'a person with only revoked fleet grants but live agent grants has a role');
});

it('E2-S5 AC2: once granted, the list shows the real role (highest fleet role first) instead of No role', () => {
  const withNew = [...principals, { id: 'user:newhire', displayName: 'newhire@example.com' }];
  const after = [...grants, { id: 'g9', subject: 'user:newhire', role: 'viewer', scope: { kind: 'fleet' } }, { id: 'g10', subject: 'user:newhire', role: 'operator', scope: { kind: 'fleet' } }];
  const hire = groupGrants(withNew, after).find((r) => r.subject === 'user:newhire')!;
  assert.equal(hire.roleLabel, 'operator');
  assert.equal(hire.noRole, false);
  assert.equal(groupGrants(principals, grants).find((r) => r.subject === 'user:dale')!.roleLabel, 'admin');
});

it('groupGrants with no principals and no grants returns no rows (the admin-only 403 itself is proved in the control-plane e2e)', () => {
  // A refused principals load leaves both inputs empty, so nobody is listed.
  assert.deepEqual(groupGrants([], []), []);
});

it('a person who holds access only through a domain grant is not shown as No role and gets no Grant a role offer', () => {
  const ps = [{ id: 'user:dana', displayName: 'dana@partner.example.com', emails: ['Dana@Partner.Example.com'] }, { id: 'user:eli', displayName: 'eli@other.example.com', emails: ['eli@other.example.com'] }];
  const gs = [{ id: 'd1', subject: 'domain:partner.example.com', role: 'viewer', scope: { kind: 'fleet' } }];
  const rows = groupGrants(ps, gs);
  const dana = rows.find((r) => r.subject === 'user:dana')!;
  assert.equal(dana.noRole, false);
  assert.notEqual(dana.roleLabel, NO_ROLE_LABEL);
  assert.equal(rows.find((r) => r.subject === 'user:eli')!.noRole, true, 'another domain is unaffected');
});

// #1196: retire and restore in the console.
import type { PrincipalView } from '../api/client.js';
import { pickerPrincipals, retireConfirmCopy, retireErrorMessage, retiredSelf, retiredSelfMessage, visibleAccess, visiblePrincipals } from './people-model.js';
const withRetired: PrincipalView[] = [...principals, { id: 'user:old', displayName: 'Old', retiredAt: '2026-12-01T00:00:00.000Z', retiredBy: 'user:dale' }];

it('#1196: retired people are hidden by default and listed with who and when under Show retired', () => {
  assert.deepEqual(visiblePrincipals(withRetired, false).map((p) => p.id), ['user:dale', 'user:ada']);
  assert.equal(visiblePrincipals(withRetired, true).length, 3);
  const rows = groupGrants(withRetired, grants);
  assert.deepEqual(visibleAccess(rows, false).map((r) => r.subject), ['user:ada', 'user:dale']);
  const old = visibleAccess(rows, true).find((r) => r.subject === 'user:old');
  assert.deepEqual(old?.retired, { at: '2026-12-01T00:00:00.000Z', by: 'user:dale' });
});

it('#1196: the person picker excludes retired people', () => {
  assert.deepEqual(pickerPrincipals(withRetired).map((p) => p.id), ['user:dale', 'user:ada']);
});

it('#1196: the confirm card says all access is revoked and that it is recorded', () => {
  const t = retireConfirmCopy('Ada', 'user:ada');
  assert.match(t, /revokes all of their access/);
  assert.match(t, /recorded in the ledger/);
});

it('#1196: the last-admin refusal and a taken email are shown in plain words', () => {
  const lastAdmin = Object.assign(new Error('last_admin'), { status: 409, body: { error: 'last_admin', message: "refused: 'user:dale' is the last active admin. Grant admin to someone else first." } });
  const msg = retireErrorMessage(lastAdmin);
  assert.match(msg, /last active admin/);
  assert.doesNotMatch(msg, /^last_admin$/);
  const taken = Object.assign(new Error('duplicate_email'), { status: 409, body: { error: 'duplicate_email', message: "cannot restore 'user:old': a@example.com now belongs to user:new" } });
  assert.match(retireErrorMessage(taken), /now belongs to user:new/);
});

it('#1196: a retired person gets no role label from a domain grant', () => {
  const ps = [{ id: 'user:dana', displayName: 'Dana', emails: ['dana@partner.example.com'], retiredAt: '2026-12-01T00:00:00.000Z', retiredBy: 'user:dale' }];
  const gs = [{ id: 'd1', subject: 'domain:partner.example.com', role: 'viewer', scope: { kind: 'fleet' } }];
  const dana = groupGrants(ps, gs).find((r) => r.subject === 'user:dana')!;
  assert.equal(dana.roleLabel, NO_ROLE_LABEL);
  assert.equal(dana.noRole, true);
  assert.ok(dana.retired);
});

it('#1196: retiring your own account is recognised and explained instead of a raw sign-in error', () => {
  assert.equal(retiredSelf('user:dale', 'user:dale'), true);
  assert.equal(retiredSelf('user:dale', 'user:ada'), false);
  assert.equal(retiredSelf(undefined, 'user:ada'), false);
  assert.match(retiredSelfMessage(), /retired your own account/);
});

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { NO_ROLE_LABEL, filterAccess, grantsToCreate, groupGrants } from './people-model.js';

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

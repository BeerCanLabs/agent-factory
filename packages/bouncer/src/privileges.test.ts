import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { Principal, Role } from '@beercanlabs/factory-auth';
import { PRIVILEGES, authorize, type Privilege } from './index.js';
import { DERIVED_ROLE_PRIVILEGES, FLEET_GRANT_ROLE_PRIVILEGES, ROLE_PRIVILEGES } from './privileges.js';

const ROLES: readonly Role[] = ['viewer', 'operator', 'approver', 'ingest', 'gatekeeper-egress', 'gatekeeper-ingress', 'admin'];

// The census in DESIGN_AUTHORITY.md: the role each route names today. A literal copy, so this proof does not depend on `auth`.
const CENSUS: Record<string, Role> = {
  'agents.read': 'viewer',
  'policy.read': 'viewer',
  'config.read': 'viewer',
  'runs.read': 'viewer',
  'ledger.read': 'viewer',
  'models.read': 'viewer',
  'metrics.read': 'viewer',
  'triage.read': 'viewer',
  'spend.read': 'viewer',
  'approvals.read': 'viewer',
  'skills.read': 'viewer',
  'skills.register': 'admin',
  'systems.read': 'viewer',
  'systems.propose': 'viewer',
  'connections.read': 'viewer',
  'credentials.provider.read': 'viewer',
  'events.subscribe': 'viewer',
  'schedules.read': 'viewer',
  'mcp.use': 'viewer',
  'agents.wake': 'operator',
  'agents.pause': 'operator',
  'agents.resume': 'operator',
  'agents.reset': 'operator',
  'agents.isolate': 'operator',
  'runs.cancel': 'operator',
  'agents.converse': 'operator',
  'schedules.write': 'operator',
  'runs.attest-requester': 'gatekeeper-ingress',
  'approvals.channel': 'gatekeeper-ingress',
  // TSK-387: `required` is the first service role in ROLE_ORDER; the ingress holds it too (see below).
  'buzz.sign': 'gatekeeper-egress',
  'buzz.provision': 'admin',
  // S4, D27, D29: run-time hold clearance left the approver role; it is admin (and content-side derived roles) only.
  'approvals.decide': 'admin',
  'ledger.ingest': 'ingest',
  'ledger.attest-run-actor': 'gatekeeper-egress',
  'egress.run.read': 'gatekeeper-egress',
  'egress.approvals.request': 'gatekeeper-egress',
  'egress.holds.create': 'gatekeeper-egress',
  'egress.approvals.consume': 'gatekeeper-egress',
  'egress.keymaster.checkout': 'gatekeeper-egress',
  'egress.progress.report': 'gatekeeper-egress',
  'egress.routes.read': 'gatekeeper-egress',
  'egress.models.read': 'gatekeeper-egress',
  'egress.connections.token': 'gatekeeper-egress',
  'egress.addons.assertion': 'gatekeeper-egress',
  'egress.subscription-windows.read': 'gatekeeper-egress',
  'egress.subscription-windows.write': 'gatekeeper-egress',
  'registry.register': 'admin',
  'registry.budget.set': 'admin',
  'registry.retire': 'admin',
  'registry.reinstate': 'admin',
  'registry.purge': 'admin',
  'registry.deploy': 'admin',
  'registry.model.set': 'admin',
  'policy.set': 'admin',
  'policy.budget.set': 'admin',
  'policy.budget.read': 'admin',
  'config.export': 'admin',
  'config.export.agent': 'admin',
  'config.import': 'admin',
  'agents.owners.set': 'admin',
  'identity.links.read': 'admin',
  'identity.links.set': 'admin',
  'identity.self': 'viewer',
  'credentials.outstanding.read': 'admin',
  'credentials.platform.read': 'admin',
  'credentials.platform.set': 'admin',
  'credentials.agent.read': 'admin',
  'credentials.agent.set': 'admin',
  'credentials.provider.set': 'admin',
  'connections.start': 'admin',
  'connections.import': 'admin',
  'systems.decide': 'admin',
  'skills.decide': 'admin',
  'skills.decide.private': 'admin',
  'skills.checks.run': 'admin',
  'skills.adopt.request': 'admin',
  'skills.adopt.remove': 'admin',
  'skills.adopt.decide': 'admin',
  'skills.retire': 'admin',
  'skills.training.fund': 'admin',
  'skills.training.run': 'admin',
  'agents.roles.read': 'admin',
  'agents.settings.read': 'admin',
  'agents.settings.set': 'admin',
  'agents.memory.append': 'admin',
  'agents.memory.read': 'admin',
  'agents.create': 'operator',
  'agents.roles.assign': 'admin',
  'spend.budget.set': 'admin',
  'agents.update.read': 'operator',
  'agents.update.install': 'admin',
  'models.manage': 'admin',
  'conversations.read-others': 'admin',
  'groups.manage': 'admin',
  'skills.version.add': 'admin',
  'skills.assign': 'admin',
  'skills.package.read': 'admin',
  'skills.transfer': 'admin',
  'skills.publish.request': 'admin',
  'skills.unpublish': 'admin',
  'skills.retire.force': 'admin',
  'runtime.set': 'admin',
  'agents.models.read': 'viewer',
  'agents.models.set': 'admin',
  'egress.models.failover': 'gatekeeper-egress',
  'skills.defaults.set': 'admin',
  'grants.manage': 'admin',
  'content.admit': 'approver',
  'budget.allocate': 'admin',
  'content.submit': 'viewer',
  'subscriptions.read': 'admin',
  'subscriptions.manage': 'admin',
  'subscriptions.own': 'viewer',
  'fleet.state.set': 'admin',
  'addons.read': 'admin',
  'addons.manage': 'admin',
};
// Held by one service role alone; an admin does not hold them. `runs.attest-requester` moved from `operator` to
// `gatekeeper-ingress` (TSK-111): the old rule no longer matches it, so the proof below reads it from here.
const EXCLUSIVE: Record<string, Role> = {
  'ledger.attest-run-actor': 'gatekeeper-egress',
  'egress.connections.token': 'gatekeeper-egress',
  'egress.addons.assertion': 'gatekeeper-egress',
  // S1 (GAP-522): a gated secret goes only to the service that injects it.
  'egress.keymaster.checkout': 'gatekeeper-egress',
  'egress.models.failover': 'gatekeeper-egress',
  'egress.subscription-windows.read': 'gatekeeper-egress',
  'egress.subscription-windows.write': 'gatekeeper-egress',
  'runs.attest-requester': 'gatekeeper-ingress',
  'approvals.channel': 'gatekeeper-ingress',
  'buzz.sign': 'gatekeeper-egress',
};

// The old rule (`hasRole` in auth), copied.
function oldHasRole(roles: Role[], role: Role): boolean {
  if (roles.includes('admin') || roles.includes(role)) return true;
  if (role === 'viewer') return roles.includes('operator') || roles.includes('approver');
  if (role === 'ingest') return roles.includes('gatekeeper-egress');
  return false;
}

// The old call site: the role a route names, plus the inline test for the two exclusive privileges.
function oldAllowed(roles: Role[], privilege: string): boolean {
  // TSK-387: held by both gatekeeper service roles, and by no one else.
  if (privilege === 'buzz.sign') return roles.includes('gatekeeper-ingress') || roles.includes('gatekeeper-egress');
  if (EXCLUSIVE[privilege]) return roles.includes(EXCLUSIVE[privilege]);
  return oldHasRole(roles, CENSUS[privilege]);
}

const subsets: Role[][] = [];
for (let mask = 0; mask < 1 << ROLES.length; mask++) subsets.push(ROLES.filter((_, i) => mask & (1 << i)));

const principal = (roles: Role[]): Principal => ({ actor: 'test:a', roles });

describe('authorize', () => {
  it('the census has exactly the PRIVILEGES names', () => {
    assert.equal(PRIVILEGES.length, 116);
    assert.deepEqual([...PRIVILEGES].sort(), Object.keys(CENSUS).sort());
  });

  it('matches the old rule for each of the 128 role sets and each privilege', () => {
    assert.equal(subsets.length, 128);
    for (const roles of subsets) {
      for (const privilege of PRIVILEGES) {
        assert.equal(authorize({ principal: principal(roles), privilege }).allowed, oldAllowed(roles, privilege), `[${roles}] ${privilege}`);
      }
    }
  });

  it('names the role the route names today on every denial', () => {
    for (const roles of subsets) {
      for (const privilege of PRIVILEGES) {
        const r = authorize({ principal: principal(roles), privilege });
        if (!r.allowed) assert.equal(r.required, CENSUS[privilege], `[${roles}] ${privilege}`);
      }
    }
  });

  it('an admin does not pass the exclusive privileges; only their service role does', () => {
    for (const [p, role] of Object.entries(EXCLUSIVE)) {
      assert.deepEqual(authorize({ principal: principal(['admin']), privilege: p as Privilege }), { allowed: false, required: role });
      assert.deepEqual(authorize({ principal: principal([role]), privilege: p as Privilege }), { allowed: true });
    }
  });

  it('an operator, even with every other role, cannot name the requester of a run', () => {
    const everyoneButIngress = ROLES.filter((r) => r !== 'gatekeeper-ingress');
    assert.deepEqual(authorize({ principal: principal([...everyoneButIngress]), privilege: 'runs.attest-requester' }), { allowed: false, required: 'gatekeeper-ingress' });
  });

  it('only the ingress may say who replied to an approval in a channel (CF4)', () => {
    const everyoneButIngress = ROLES.filter((r) => r !== 'gatekeeper-ingress');
    assert.deepEqual(authorize({ principal: principal([...everyoneButIngress]), privilege: 'approvals.channel' }), { allowed: false, required: 'gatekeeper-ingress' });
    assert.ok(authorize({ principal: principal(['gatekeeper-ingress']), privilege: 'approvals.channel' }).allowed);
  });

  it('only the gatekeeper roles may sign or look up Buzz keys; admin, operator and every other role may not (TSK-387, S1)', () => {
    const others = ROLES.filter((r) => r !== 'gatekeeper-ingress' && r !== 'gatekeeper-egress');
    assert.equal(authorize({ principal: principal([...others]), privilege: 'buzz.sign' }).allowed, false);
    assert.ok(authorize({ principal: principal(['gatekeeper-ingress']), privilege: 'buzz.sign' }).allowed);
    assert.ok(authorize({ principal: principal(['gatekeeper-egress']), privilege: 'buzz.sign' }).allowed);
  });

  it('provisioning a hosted Buzz key is admin only; no service role holds it (TSK-387)', () => {
    assert.ok(authorize({ principal: principal(['admin']), privilege: 'buzz.provision' }).allowed);
    for (const r of ROLES.filter((x) => x !== 'admin')) {
      assert.equal(authorize({ principal: principal([r]), privilege: 'buzz.provision' }).allowed, false, r);
    }
  });

  it('every role that holds policy.budget.set also holds policy.budget.read (#589)', () => {
    const tables = [ROLE_PRIVILEGES, FLEET_GRANT_ROLE_PRIVILEGES, DERIVED_ROLE_PRIVILEGES];
    for (const table of tables) {
      for (const [role, held] of Object.entries(table)) {
        if (held.includes('policy.budget.set')) {
          assert.ok(held.includes('policy.budget.read'), `${role} holds policy.budget.set`);
        }
      }
    }
    assert.equal(authorize({ principal: principal(['admin']), privilege: 'policy.budget.read' }).allowed, true);
    assert.equal(authorize({ principal: principal(['viewer']), privilege: 'policy.budget.read' }).allowed, false);
  });

  it('keeps the five hasRole assertions from auth, for equivalent privileges', () => {
    assert.ok(authorize({ principal: principal(['admin']), privilege: 'approvals.decide' }).allowed);
    assert.ok(authorize({ principal: principal(['operator']), privilege: 'agents.read' }).allowed);
    assert.ok(!authorize({ principal: principal(['operator']), privilege: 'approvals.decide' }).allowed);
    assert.ok(!authorize({ principal: principal(['ingest']), privilege: 'agents.read' }).allowed);
    assert.ok(!authorize({ principal: principal([]), privilege: 'agents.read' }).allowed);
  });

  it('skills.register is removed from viewer, operator and approver; held by admin and agent owners (A8)', () => {
    assert.deepEqual(authorize({ principal: principal(['viewer']), privilege: 'skills.register' }), { allowed: false, required: 'admin' });
    assert.deepEqual(authorize({ principal: principal(['operator']), privilege: 'skills.register' }), { allowed: false, required: 'admin' });
    assert.deepEqual(authorize({ principal: principal(['approver']), privilege: 'skills.register' }), { allowed: false, required: 'admin' });
    assert.ok(authorize({ principal: principal(['admin']), privilege: 'skills.register' }).allowed);

    // Caller with no admin role who owns an agent is allowed
    assert.ok(authorize({ principal: principal(['viewer']), privilege: 'skills.register', resource: { ownsAnyAgent: true } }).allowed);
    assert.ok(authorize({ principal: principal([]), privilege: 'skills.register', resource: { ownsAnyAgent: true } }).allowed);

    // Caller with group role 'skills.register' is allowed (H3, A17)
    assert.ok(authorize({ principal: principal([]), privilege: 'skills.register', resource: { groupRoles: ['skills.register'] } }).allowed);
  });

  it('skill ownership and group authorization (H4, H5, A8, A9, A17, A18, A24)', () => {
    const ownerPrincipal: Principal = { actor: 'alice', roles: [] };
    const otherPrincipal: Principal = { actor: 'bob', roles: [] };

    // Skill owner has scoped privileges and skills.transfer
    assert.ok(authorize({ principal: ownerPrincipal, privilege: 'skills.version.add', resource: { skillOwner: 'alice' } }).allowed);
    assert.ok(authorize({ principal: ownerPrincipal, privilege: 'skills.transfer', resource: { skillOwner: 'alice' } }).allowed);
    assert.ok(authorize({ principal: ownerPrincipal, privilege: 'skills.assign', resource: { skillOwner: 'alice' } }).allowed);
    assert.ok(authorize({ principal: ownerPrincipal, privilege: 'skills.retire', resource: { skillOwner: 'alice' } }).allowed);
    assert.ok(authorize({ principal: ownerPrincipal, privilege: 'skills.package.read', resource: { skillOwner: 'alice' } }).allowed);

    // Non-owner without roles is denied
    assert.equal(authorize({ principal: otherPrincipal, privilege: 'skills.version.add', resource: { skillOwner: 'alice' } }).allowed, false);
    assert.equal(authorize({ principal: otherPrincipal, privilege: 'skills.transfer', resource: { skillOwner: 'alice' } }).allowed, false);

    // Group member with skill-owner role on assigned group has scoped privileges but NOT skills.transfer (A9)
    assert.ok(authorize({ principal: otherPrincipal, privilege: 'skills.version.add', resource: { skillOwner: 'alice', groupRoles: ['skill-owner'] } }).allowed);
    assert.ok(authorize({ principal: otherPrincipal, privilege: 'skills.package.read', resource: { skillOwner: 'alice', groupRoles: ['skill-owner'] } }).allowed);
    assert.equal(authorize({ principal: otherPrincipal, privilege: 'skills.transfer', resource: { skillOwner: 'alice', groupRoles: ['skill-owner'] } }).allowed, false);
  });
});

// S4 AC1 (D27, D29): approver is the content admission gate only.
describe('approver scope (S4)', () => {
  const approverOnly = principal(['approver']);
  const READS = new Set<Privilege>([
    'agents.read', 'agents.models.read', 'policy.read', 'config.read', 'runs.read', 'ledger.read', 'models.read', 'metrics.read',
    'triage.read', 'spend.read', 'approvals.read', 'skills.read', 'systems.read', 'systems.propose', 'connections.read',
    'credentials.provider.read', 'events.subscribe', 'schedules.read', 'mcp.use', 'content.submit', 'subscriptions.own', 'identity.self',
  ]);

  it('admits content', () => {
    assert.deepEqual(authorize({ principal: approverOnly, privilege: 'content.admit' }), { allowed: true });
  });

  it('cannot clear run-time holds', () => {
    assert.deepEqual(authorize({ principal: approverOnly, privilege: 'approvals.decide' }), { allowed: false, required: 'admin' });
    assert.equal(
      authorize({ principal: approverOnly, privilege: 'approvals.decide', resource: { agentId: 'a', owners: [], requester: {} } }).allowed,
      false,
    );
  });

  it('holds no mutation beyond content admission', () => {
    const held = PRIVILEGES.filter((p) => authorize({ principal: approverOnly, privilege: p }).allowed && !READS.has(p));
    assert.deepEqual(held, ['content.admit']);
  });

  it('operator and viewer cannot admit content; admin can', () => {
    assert.equal(authorize({ principal: principal(['operator']), privilege: 'content.admit' }).allowed, false);
    assert.equal(authorize({ principal: principal(['viewer']), privilege: 'content.admit' }).allowed, false);
    assert.equal(authorize({ principal: principal(['admin']), privilege: 'content.admit' }).allowed, true);
  });
});

// S19 (D7, D25): budget-owner exists only as a fleet grant and allocates budget, nothing else.
describe('budget-owner grant (S19)', () => {
  const grant = (role: string, readOnly = false) =>
    ({ readOnly, grant: { id: 'g', subject: 'user:bea', scope: { kind: 'fleet' }, role } }) as never;
  const bea = principal([]);
  it('allocates budget and reads agents, spend and policy', () => {
    const held = PRIVILEGES.filter((p) => authorize({ principal: bea, privilege: p, resource: { grants: [grant('budget-owner')] } }).allowed);
    assert.deepEqual(held.sort(), ['agents.read', 'budget.allocate', 'content.submit', 'policy.read', 'spend.read']);
  });
  it('a read-only budget-owner grant allocates nothing', () => {
    assert.equal(authorize({ principal: bea, privilege: 'budget.allocate', resource: { grants: [grant('budget-owner', true)] } }).allowed, false);
  });
  it('admin holds budget.allocate as backup; approver and operator do not', () => {
    assert.ok(authorize({ principal: principal(['admin']), privilege: 'budget.allocate' }).allowed);
    assert.equal(authorize({ principal: principal(['approver']), privilege: 'budget.allocate' }).allowed, false);
    assert.equal(authorize({ principal: principal(['operator']), privilege: 'budget.allocate' }).allowed, false);
  });
});

describe('subscriptions.own qualification (TSK-332, M5(4))', () => {
  const alice: Principal = { actor: 'user:alice', roles: [] };
  const serviceBot: Principal = { actor: 'service:bot', roles: [] };
  const agentGrant = (role: string, readOnly = false) =>
    ({
      source: 'direct',
      readOnly,
      grant: { id: 'g1', subject: 'user:alice', scope: { kind: 'agent', id: 'donna' }, role },
    }) as never;

  it('grants subscriptions.own to active personal-agent content-owner and legacy personal agent-owner on canonical user:<id>', () => {
    assert.equal(
      authorize({ principal: alice, privilege: 'subscriptions.own', resource: { grants: [agentGrant('content-owner', false)] } }).allowed,
      true,
    );
    assert.equal(
      authorize({ principal: alice, privilege: 'subscriptions.own', resource: { ownsPersonalAgent: true } }).allowed,
      true,
    );
  });

  it('denies subscriptions.own to team-only accountable-lead, team member, D15 pending-revoked content-owner, and non-user principals without fleet roles', () => {
    assert.deepEqual(
      authorize({
        principal: alice,
        privilege: 'subscriptions.own',
        resource: { ownsAnyAgent: true, ownsPersonalAgent: false, grants: [agentGrant('accountable-lead', false)] },
      }),
      { allowed: false, required: 'viewer' },
    );
    assert.equal(
      authorize({ principal: alice, privilege: 'subscriptions.own', resource: { grants: [agentGrant('member', false)] } }).allowed,
      false,
    );
    assert.equal(
      authorize({
        principal: alice,
        privilege: 'subscriptions.own',
        resource: { ownsPersonalAgent: true, grants: [agentGrant('content-owner', true)] },
      }).allowed,
      false,
    );
    assert.equal(
      authorize({ principal: serviceBot, privilege: 'subscriptions.own', resource: { ownsPersonalAgent: true } }).allowed,
      false,
    );
  });

  it('M5(1): models.read admits agent owners even without a fleet viewer grant so BYOM owners can list their models', () => {
    const alice = { actor: 'user:alice', roles: [] as const };
    assert.equal(authorize({ principal: alice, privilege: 'models.read', resource: { ownsAnyAgent: true } }).allowed, true);
    assert.equal(authorize({ principal: alice, privilege: 'models.read', resource: { ownsPersonalAgent: true } }).allowed, true);
    assert.equal(authorize({ principal: alice, privilege: 'models.read', resource: {} }).allowed, false);
  });
});

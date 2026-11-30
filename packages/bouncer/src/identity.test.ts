import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  authorizeIngress,
  directCaller,
  explicitOwnerMatches,
  IdentityLinkStore,
  normalizeActorToPrincipal,
  normalizeGroupMembersToPrincipals,
  normalizeIdentityLink,
  normalizeLegacyActor,
  normalizeOwnersToPrincipals,
  matchPrincipalsByDisplayName,
  parseActor,
} from './identity.js';
import { authorize } from './authorize.js';
import type { EffectiveGrant } from './grants.js';
import { PrincipalStore } from './principals.js';

describe('Bouncer authorizeIngress', () => {
  it('allows internal actions with no requestedBy when not ingress caller', () => {
    const res = authorizeIngress({ agentId: 'donna' });
    assert.deepEqual(res, { allowed: true });
  });

  it('rejects an external ingress caller with missing requestedBy (fail closed)', () => {
    const res = authorizeIngress({ agentId: 'donna', isIngressCaller: true });
    assert.equal(res.allowed, false);
    if (!res.allowed) {
      assert.equal(res.error, 'unauthorized_caller');
      assert.match(res.reason, /missing requestedBy for external ingress caller/);
    }
  });

  it('rejects an unmapped external identity with unauthorized_caller', () => {
    const res = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'unknown_user_999' },
      agentId: 'donna',
      link: undefined,
    });
    assert.equal(res.allowed, false);
    if (!res.allowed) {
      assert.equal(res.error, 'unauthorized_caller');
      assert.match(res.reason, /unmapped external identity: discord:unknown_user_999/);
    }
  });

  it('rejects an external caller with insufficient roles', () => {
    const res = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'viewer_user' },
      agentId: 'donna',
      owners: ['cloudflare:admin@example.com'],
      link: {
        actor: 'cloudflare:stranger@example.com',
        roles: ['viewer'],
      },
    });
    assert.equal(res.allowed, false);
    if (!res.allowed) {
      assert.equal(res.error, 'unauthorized_caller');
      assert.equal(res.required, 'operator');
    }
  });

  it('authorizes a mapped admin user across all agents and returns caller metadata', () => {
    const res = authorizeIngress({
      requestedBy: { provider: 'discord', id: '123456789' },
      agentId: 'donna',
      owners: ['cloudflare:other@example.com'],
      link: {
        actor: 'cloudflare:admin@example.com',
        name: 'Admin User',
        roles: ['admin', 'operator', 'approver', 'viewer', 'ingest'],
      },
    });
    assert.equal(res.allowed, true);
    if (res.allowed) {
      assert.deepEqual(res.caller, {
        actor: 'cloudflare:admin@example.com',
        name: 'Admin User',
        role: 'admin',
        roles: ['admin', 'operator', 'approver', 'viewer', 'ingest'],
        agentRoles: [],
        isOwner: false,
        provider: 'discord',
        id: '123456789',
      });
    }
  });

  it('resolves legacy link via adminEmails when link has no explicit roles', () => {
    const res = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'admin_disc' },
      agentId: 'donna',
      adminEmails: ['legacy_admin@example.com'],
      link: {
        actor: 'cloudflare:legacy_admin@example.com',
        name: 'Legacy Admin',
      },
    });
    assert.equal(res.allowed, true);
    if (res.allowed) {
      assert.equal(res.caller?.role, 'admin');
      assert.deepEqual(res.caller?.roles, ['admin']);
    }
  });

  it('reports the satisfying role when a user has multiple roles (viewer, operator)', () => {
    const res = authorizeIngress({
      requestedBy: { provider: 'slack', id: 'U_MULTI' },
      agentId: 'donna',
      link: {
        actor: 'cloudflare:user@example.com',
        name: 'Multi Role User',
        roles: ['viewer', 'operator'],
      },
    });
    assert.equal(res.allowed, true);
    if (res.allowed) {
      // Must report 'operator' since operator satisfied agents.wake, not 'viewer'
      assert.equal(res.caller?.role, 'operator');
      assert.deepEqual(res.caller?.roles, ['viewer', 'operator']);
    }
  });

  it('authorizes an agent owner via derived agent-owner role', () => {
    const res = authorizeIngress({
      requestedBy: { provider: 'slack', id: 'U123456' },
      agentId: 'archie',
      owners: ['cloudflare:alice@example.com'],
      link: {
        actor: 'cloudflare:alice@example.com',
        name: 'Alice',
        roles: ['viewer'],
      },
    });
    assert.equal(res.allowed, true);
    if (res.allowed) {
      assert.equal(res.caller?.role, 'agent-owner');
      assert.equal(res.caller?.name, 'Alice');
      assert.equal(res.caller?.provider, 'slack');
      assert.equal(res.caller?.isOwner, true);
      assert.deepEqual(res.caller?.agentRoles, ['Owner']);
    }
  });

  it('populates agentRoles mapped for a specific agent', () => {
    const res = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'steph_disc' },
      agentId: 'donna',
      link: {
        actor: 'cloudflare:stephanie@example.com',
        name: 'Stephanie',
        roles: ['operator'],
        agentRoles: {
          donna: ['Family'],
          higgins: ['Realtor'],
        },
      },
    });
    assert.equal(res.allowed, true);
    if (res.allowed) {
      assert.equal(res.caller?.name, 'Stephanie');
      assert.equal(res.caller?.isOwner, false);
      assert.deepEqual(res.caller?.agentRoles, ['Family']);
    }
  });

  describe('a person who holds only an agent role (E12, GAP-127)', () => {
    const stephanie = (agentRoles: Record<string, string[]> | undefined, roles?: readonly ('viewer' | 'operator')[]) => ({
      actor: 'cloudflare:stephanie@example.com',
      name: 'Stephanie',
      ...(roles ? { roles } : {}),
      ...(agentRoles ? { agentRoles } : {}),
    });
    const ask = (agentId: string, link: ReturnType<typeof stephanie>, privilege: 'agents.wake' | 'agents.converse' = 'agents.wake') =>
      authorizeIngress({ requestedBy: { provider: 'discord', id: 'steph' }, agentId, privilege, owners: ['cloudflare:dale@example.com'], link, isIngressCaller: true });

    it('is admitted to start a run and to converse with the agent she holds the role on, with no factory role', () => {
      for (const privilege of ['agents.wake', 'agents.converse'] as const) {
        const res = ask('donna', stephanie({ donna: ['Family'] }), privilege);
        assert.equal(res.allowed, true, privilege);
        if (res.allowed) {
          assert.equal(res.caller?.role, 'agent-member');
          assert.deepEqual(res.caller?.roles, [], 'she holds no factory role, and the badge says so');
          assert.deepEqual(res.caller?.agentRoles, ['Family']);
          assert.equal(res.caller?.isOwner, false);
        }
      }
    });

    it('is refused on an agent she holds no role on, even though she holds one on another', () => {
      const res = ask('higgins', stephanie({ donna: ['Family'] }));
      assert.equal(res.allowed, false);
      if (!res.allowed) assert.match(res.reason, /does not hold agents\.wake on agent 'higgins'/);
    });

    it('is refused with no role, an empty list, a blank name or only the reserved Owner (no role of hers is a role)', () => {
      for (const agentRoles of [undefined, {}, { donna: [] }, { donna: [''] }, { donna: ['  '] }, { donna: ['Owner'] }, { donna: ['owner'] }, { donna: [' Owner '] }, { donna: [' owner '] }]) {
        assert.equal(ask('donna', stephanie(agentRoles as Record<string, string[]> | undefined)).allowed, false, JSON.stringify(agentRoles));
      }
    });

    it('trims whitespace on role names and filters out whitespace-padded Owner from effective agent roles', () => {
      const res = ask('donna', stephanie({ donna: [' Family ', ' Owner '] }));
      assert.equal(res.allowed, true);
      if (res.allowed) {
        assert.deepEqual(res.caller?.agentRoles, ['Family']);
      }
    });

    it('is refused when she is not mapped at all: a stranger’s message is not delivered', () => {
      const res = authorizeIngress({ requestedBy: { provider: 'discord', id: 'a-stranger' }, agentId: 'donna', isIngressCaller: true, link: undefined });
      assert.equal(res.allowed, false);
      if (!res.allowed) assert.match(res.reason, /unmapped external identity/);
    });

    it('does not let a role name collide with prototype keys to admit someone', () => {
      const link = stephanie(Object.create(null));
      assert.equal(ask('constructor', link).allowed, false);
      assert.equal(ask('__proto__', link).allowed, false);
    });

    it('still reports a factory role first when she also holds one that satisfies the privilege', () => {
      const res = ask('donna', stephanie({ donna: ['Family'] }, ['operator']));
      assert.equal(res.allowed, true);
      if (res.allowed) assert.equal(res.caller?.role, 'operator');
    });

    it('with only a viewer role and an agent role, is admitted as a member (viewer cannot wake)', () => {
      const res = ask('donna', stephanie({ donna: ['Family'] }, ['viewer']));
      assert.equal(res.allowed, true);
      if (res.allowed) {
        assert.equal(res.caller?.role, 'agent-member');
        assert.deepEqual(res.caller?.roles, ['viewer']);
      }
    });
  });

  it('rejects un-roled link without explicit roles when not admin or owner (clean slate: zero grandfathering)', () => {
    const res = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'unroled_user' },
      agentId: 'donna',
      link: {
        actor: 'cloudflare:unroled_user@example.com',
        name: 'Unroled User',
      },
    });
    assert.equal(res.allowed, false);
    if (!res.allowed) {
      assert.equal(res.error, 'unauthorized_caller');
      assert.equal(res.required, 'operator');
    }
  });

  it('authorizes un-roled link if caller is agent owner (derived agent-owner role)', () => {
    const res = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'owner_user' },
      agentId: 'donna',
      owners: ['cloudflare:owner@example.com'],
      link: {
        actor: 'cloudflare:owner@example.com',
        name: 'Agent Owner',
      },
    });
    assert.equal(res.allowed, true);
    if (res.allowed) {
      assert.equal(res.caller?.role, 'agent-owner');
      assert.deepEqual(res.caller?.roles, []);
    }
  });

  it('rejects un-roled agent owner on agents.converse (owner rights apply to wake, not converse)', () => {
    const res = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'owner_user' },
      agentId: 'donna',
      privilege: 'agents.converse',
      owners: ['cloudflare:owner@example.com'],
      link: {
        actor: 'cloudflare:owner@example.com',
        name: 'Agent Owner',
      },
    });
    assert.equal(res.allowed, false);
    if (!res.allowed) {
      assert.equal(res.error, 'unauthorized_caller');
      assert.equal(res.required, 'operator');
    }
  });

  it('authorizes conversation mid-run with agents.converse privilege', () => {
    const res = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'op_user' },
      agentId: 'donna',
      privilege: 'agents.converse',
      link: {
        actor: 'token:ops',
        name: 'Operator',
        roles: ['operator'],
      },
    });
    assert.equal(res.allowed, true);
    if (res.allowed) {
      assert.equal(res.caller?.role, 'operator');
    }
  });

  it('F2: authorizeIngress with req.grants merges fleet roles into caller.roles without legacy link.roles', () => {
    const resAdmin = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'fleet_admin_1' },
      agentId: 'donna',
      link: {
        actor: 'user:charlie',
      },
      grants: [
        {
          grant: {
            id: 'g-admin',
            subject: 'user:charlie',
            subjectKind: 'user',
            scope: { kind: 'fleet' },
            role: 'admin',
            state: 'active',
            version: 1,
            createdAt: '2026-11-02T00:00:00.000Z',
            createdBy: 'user:admin',
            updatedAt: '2026-11-02T00:00:00.000Z',
            updatedBy: 'user:admin',
            expiresAt: null,
          },
          source: 'direct',
          sourceSubject: 'user:charlie',
          readOnly: false,
        },
      ],
    });
    assert.equal(resAdmin.allowed, true);
    if (resAdmin.allowed && resAdmin.caller) {
      assert.equal(resAdmin.caller.role, 'admin');
      assert.deepEqual(resAdmin.caller.roles, ['admin']);
    }

    const resOp = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'fleet_op_1' },
      agentId: 'donna',
      link: {
        actor: 'user:dana',
      },
      grants: [
        {
          grant: {
            id: 'g-op',
            subject: 'user:dana',
            subjectKind: 'user',
            scope: { kind: 'fleet' },
            role: 'operator',
            state: 'active',
            version: 1,
            createdAt: '2026-11-02T00:00:00.000Z',
            createdBy: 'user:admin',
            updatedAt: '2026-11-02T00:00:00.000Z',
            updatedBy: 'user:admin',
            expiresAt: null,
          },
          source: 'direct',
          sourceSubject: 'user:dana',
          readOnly: false,
        },
      ],
    });
    assert.equal(resOp.allowed, true);
    if (resOp.allowed && resOp.caller) {
      assert.equal(resOp.caller.role, 'operator');
      assert.deepEqual(resOp.caller.roles, ['operator']);
    }
  });

  it('F2: authorizeIngress with req.grants excludes accountable-lead and agent-member from caller.agentRoles while preserving custom subroles', () => {
    const resTeamLead = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'lead_1' },
      agentId: 'incident-triage',
      agentKind: 'team',
      link: {
        actor: 'user:lead',
      },
      grants: [
        {
          grant: {
            id: 'g-lead',
            subject: 'user:lead',
            subjectKind: 'user',
            scope: { kind: 'agent', id: 'incident-triage' },
            role: 'accountable-lead',
            state: 'active',
            version: 1,
            createdAt: '2026-11-02T00:00:00.000Z',
            createdBy: 'user:admin',
            updatedAt: '2026-11-02T00:00:00.000Z',
            updatedBy: 'user:admin',
            expiresAt: null,
          },
          source: 'direct',
          sourceSubject: 'user:lead',
          readOnly: false,
        },
        {
          grant: {
            id: 'g-finance',
            subject: 'user:lead',
            subjectKind: 'user',
            scope: { kind: 'agent', id: 'incident-triage' },
            role: 'subrole:Finance',
            state: 'active',
            version: 1,
            createdAt: '2026-11-02T00:00:00.000Z',
            createdBy: 'user:admin',
            updatedAt: '2026-11-02T00:00:00.000Z',
            updatedBy: 'user:admin',
            expiresAt: null,
          },
          source: 'direct',
          sourceSubject: 'user:lead',
          readOnly: false,
        },
      ],
    });
    assert.equal(resTeamLead.allowed, true);
    if (resTeamLead.allowed && resTeamLead.caller) {
      assert.equal(resTeamLead.caller.role, 'agent-member');
      assert.deepEqual(resTeamLead.caller.agentRoles, ['Finance', 'TeamMember']);
      assert.equal(resTeamLead.caller.isOwner, false);
      assert.ok(!resTeamLead.caller.agentRoles.includes('accountable-lead'));
      assert.ok(!resTeamLead.caller.agentRoles.includes('Owner'));
      assert.ok(!resTeamLead.caller.agentRoles.includes('Family'));
    }

    const resAgentMember = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'member_1' },
      agentId: 'incident-triage',
      agentKind: 'team',
      link: {
        actor: 'user:member',
      },
      grants: [
        {
          grant: {
            id: 'g-member',
            subject: 'user:member',
            subjectKind: 'user',
            scope: { kind: 'agent', id: 'incident-triage' },
            role: 'agent-member',
            state: 'active',
            version: 1,
            createdAt: '2026-11-02T00:00:00.000Z',
            createdBy: 'user:admin',
            updatedAt: '2026-11-02T00:00:00.000Z',
            updatedBy: 'user:admin',
            expiresAt: null,
          },
          source: 'direct',
          sourceSubject: 'user:member',
          readOnly: false,
        },
      ],
    });
    assert.equal(resAgentMember.allowed, true);
    if (resAgentMember.allowed && resAgentMember.caller) {
      assert.equal(resAgentMember.caller.role, 'agent-member');
      assert.deepEqual(resAgentMember.caller.agentRoles, []);
      assert.ok(!resAgentMember.caller.agentRoles.includes('agent-member'));
    }
  });

  it('GAP-307: canonicalizes legacy cloudflare/oidc link.actor to user:<id> when a direct user grant exists, ignoring domain/group grants', () => {
    const resDirect = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'dale_disc' },
      agentId: 'donna',
      link: {
        actor: 'cloudflare:dale@example.com',
        name: 'Dale',
        roles: ['admin'],
      },
      grants: [
        {
          grant: {
            id: 'g-dale',
            subject: 'user:dale',
            scope: { kind: 'fleet' },
            role: 'admin',
            state: 'active',
            version: 1,
            createdAt: '2026-11-02T00:00:00.000Z',
            createdBy: 'user:dale',
            updatedAt: '2026-11-02T00:00:00.000Z',
            updatedBy: 'user:dale',
            expiresAt: null,
          },
          source: 'direct',
          readOnly: false,
        },
      ],
    });
    assert.equal(resDirect.allowed, true);
    if (resDirect.allowed) {
      assert.equal(resDirect.caller?.actor, 'user:dale');
      assert.equal(resDirect.caller?.name, 'Dale');
      assert.equal(resDirect.caller?.role, 'admin');
    }

    const resDomainOnly = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'domain_disc' },
      agentId: 'donna',
      link: {
        actor: 'oidc:alex@example.com',
        name: 'Alex',
      },
      grants: [
        {
          grant: {
            id: 'g-domain',
            subject: 'domain:example.com',
            scope: { kind: 'fleet' },
            role: 'operator',
            state: 'active',
            version: 1,
            createdAt: '2026-11-02T00:00:00.000Z',
            createdBy: 'user:dale',
            updatedAt: '2026-11-02T00:00:00.000Z',
            updatedBy: 'user:dale',
            expiresAt: null,
          },
          source: 'domain',
          readOnly: false,
        },
      ],
    });
    assert.equal(resDomainOnly.allowed, true);
    if (resDomainOnly.allowed) {
      assert.equal(resDomainOnly.caller?.actor, 'oidc:alex@example.com');
    }
  });
});

describe('team agent explicit owner and TeamMember (#440)', () => {
  const grant = (subject: string, role: string, id = role) => ({
    grant: {
      id,
      subject,
      subjectKind: 'user' as const,
      scope: { kind: 'agent' as const, id: 'rosie' },
      role,
      state: 'active' as const,
      version: 1,
      createdAt: '2026-11-27T00:00:00.000Z',
      createdBy: 'user:admin',
      updatedAt: '2026-11-27T00:00:00.000Z',
      updatedBy: 'user:admin',
      expiresAt: null,
    },
    source: 'direct' as const,
    sourceSubject: subject,
    readOnly: false,
  });
  const ask = (actor: string, extra: Record<string, unknown> = {}) =>
    authorizeIngress({
      requestedBy: { provider: 'discord', id: actor },
      agentId: 'rosie',
      agentKind: 'team',
      owners: ['cloudflare:legacy@example.com'],
      explicitOwner: 'cloudflare:dale.sackrider@gmail.com',
      link: { actor, roles: actor === 'cloudflare:op@example.com' ? ['operator'] : [] },
      grants: [],
      ...extra,
    });

  it('the explicit owner is Owner, and a legacy owner on the same team agent is not', () => {
    const owner = ask('cloudflare:dale.sackrider@gmail.com');
    assert.equal(owner.allowed, true);
    if (owner.allowed) {
      assert.equal(owner.caller?.isOwner, true);
      assert.deepEqual(owner.caller?.agentRoles, ['Owner']);
      assert.equal(owner.caller?.role, 'agent-owner');
    }
    const legacy = ask('cloudflare:legacy@example.com', { link: { actor: 'cloudflare:legacy@example.com', roles: ['operator'] } });
    assert.equal(legacy.allowed, true);
    if (legacy.allowed) {
      assert.equal(legacy.caller?.isOwner, false);
      assert.deepEqual(legacy.caller?.agentRoles, []);
      assert.equal(legacy.caller?.role, 'operator');
    }
  });

  it('another team member is TeamMember, not Owner and not Family', () => {
    const member = ask('user:sam', {
      link: { actor: 'user:sam', agentRoles: { rosie: ['Family', 'TeamMember'] } },
      grants: [grant('user:sam', 'member')],
    });
    assert.equal(member.allowed, true);
    if (member.allowed) {
      assert.equal(member.caller?.isOwner, false);
      assert.deepEqual(member.caller?.agentRoles, ['TeamMember']);
      assert.ok(!member.caller?.agentRoles?.includes('Owner'));
      assert.ok(!member.caller?.agentRoles?.includes('Family'));
    }
    const viaGroup = ask('user:geordi', { grants: [{ ...grant('group:home', 'member', 'g-group'), source: 'group' as const }] });
    assert.equal(viaGroup.allowed, true);
    if (viaGroup.allowed) {
      assert.equal(viaGroup.caller?.isOwner, false);
      assert.deepEqual(viaGroup.caller?.agentRoles, ['TeamMember']);
    }
  });

  it('a cloudflare explicit owner matches the signed-in user id', () => {
    const principals = {
      findByEmail: (email: string) => (email === 'dale.sackrider@gmail.com' ? { id: 'user:dale' } : undefined),
      get: (id: string) => (id === 'user:dale' || id === 'user:dale.sackrider@gmail.com' ? { id: 'user:dale' } : undefined),
    } as unknown as PrincipalStore;
    assert.equal(explicitOwnerMatches('user:dale', 'cloudflare:dale.sackrider@gmail.com', principals), true);
    assert.equal(explicitOwnerMatches('cloudflare:dale.sackrider@gmail.com', 'user:dale', principals), true);
    assert.equal(explicitOwnerMatches('user:sam', 'cloudflare:dale.sackrider@gmail.com', principals), false);
    const owner = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'dale' },
      agentId: 'rosie',
      agentKind: 'team',
      explicitOwner: 'cloudflare:dale.sackrider@gmail.com',
      link: { actor: 'user:dale', roles: ['viewer'] },
      grants: [],
      principals,
    });
    assert.equal(owner.allowed, true);
    if (owner.allowed) {
      assert.equal(owner.caller?.isOwner, true);
      assert.deepEqual(owner.caller?.agentRoles, ['Owner']);
    }
    const direct = directCaller({ actor: 'user:dale', roles: ['viewer'] }, [], 'agents.converse', {
      agentId: 'rosie',
      agentKind: 'team',
      explicitOwner: 'cloudflare:dale.sackrider@gmail.com',
      grants: [],
      principals,
    });
    assert.equal(direct.isOwner, true);
    assert.deepEqual(direct.agentRoles, ['Owner']);
  });

  it('an outsider is neither Owner nor TeamMember', () => {
    const outsider = ask('cloudflare:op@example.com');
    assert.equal(outsider.allowed, true);
    if (outsider.allowed) {
      assert.equal(outsider.caller?.isOwner, false);
      assert.equal(outsider.caller?.role, 'operator');
      assert.deepEqual(outsider.caller?.agentRoles, []);
    }
  });

  it('a personal agent still gives Family to a family member and Owner to its owner', () => {
    const family = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'steph' },
      agentId: 'donna',
      agentKind: 'personal',
      owners: ['cloudflare:dale@example.com'],
      link: { actor: 'cloudflare:stephanie@example.com', agentRoles: { donna: ['Family'] } },
    });
    assert.equal(family.allowed, true);
    if (family.allowed) {
      assert.equal(family.caller?.isOwner, false);
      assert.deepEqual(family.caller?.agentRoles, ['Family']);
    }
    const owner = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'dale' },
      agentId: 'higgins',
      agentKind: 'personal',
      owners: ['cloudflare:dale@example.com'],
      link: { actor: 'cloudflare:dale@example.com', roles: ['operator'] },
    });
    assert.equal(owner.allowed, true);
    if (owner.allowed) {
      assert.equal(owner.caller?.isOwner, true);
      assert.deepEqual(owner.caller?.agentRoles, ['Owner']);
    }
    const direct = directCaller(
      { actor: 'cloudflare:dale.sackrider@gmail.com', roles: ['viewer'] },
      ['cloudflare:legacy@example.com'],
      'agents.converse',
      { agentId: 'rosie', agentKind: 'team', explicitOwner: 'cloudflare:dale.sackrider@gmail.com', grants: [] },
    );
    assert.equal(direct.isOwner, true);
    assert.deepEqual(direct.agentRoles, ['Owner']);
    const member = directCaller({ actor: 'user:sam', roles: [] }, [], 'agents.converse', {
      agentId: 'rosie',
      agentKind: 'team',
      explicitOwner: 'cloudflare:dale.sackrider@gmail.com',
      grants: [grant('user:sam', 'member')],
    });
    assert.equal(member.isOwner, false);
    assert.deepEqual(member.agentRoles, ['TeamMember']);
    assert.equal(
      authorize({
        principal: { actor: 'user:sam', roles: [] },
        privilege: 'agents.settings.set',
        resource: { agentId: 'rosie', agentKind: 'team', explicitOwner: 'cloudflare:dale.sackrider@gmail.com', grants: [grant('user:sam', 'member')] },
      }).allowed,
      false,
    );
    assert.equal(
      authorize({
        principal: { actor: 'cloudflare:dale.sackrider@gmail.com', roles: [] },
        privilege: 'agents.settings.set',
        resource: { agentId: 'rosie', agentKind: 'team', owners: ['cloudflare:legacy@example.com'], explicitOwner: 'cloudflare:dale.sackrider@gmail.com' },
      }).allowed,
      true,
    );
  });
});

describe('Bouncer IdentityLinkStore', () => {
  it('links, resolves, lists and unlinks external identities', () => {
    const store = new IdentityLinkStore();
    const { link, changed } = store.link('discord', 'disc_123', 'cloudflare:alice@example.com', 'token:admin', {
      name: 'Alice',
      roles: ['operator'],
    });
    assert.equal(changed, true);
    assert.equal(link.provider, 'discord');
    assert.equal(link.actor, 'cloudflare:alice@example.com');
    assert.equal(store.resolve('discord', 'disc_123'), 'cloudflare:alice@example.com');
    assert.equal(store.resolveLink('discord', 'disc_123')?.name, 'Alice');

    // Idempotent link
    const second = store.link('discord', 'disc_123', 'cloudflare:alice@example.com', 'token:admin', {
      name: 'Alice',
      roles: ['operator'],
    });
    assert.equal(second.changed, false);

    assert.equal(store.list().length, 1);
    const unlinked = store.unlink('discord', 'disc_123');
    assert.ok(unlinked);
    assert.equal(store.resolve('discord', 'disc_123'), undefined);
  });

  it('stores and preserves agentRoles mapping', () => {
    const store = new IdentityLinkStore();
    const { link } = store.link('discord', 'steph_1', 'cloudflare:stephanie@example.com', 'token:admin', {
      name: 'Stephanie',
      roles: ['operator'],
      agentRoles: { donna: ['Family'] },
    });
    assert.deepEqual({ ...link.agentRoles }, { donna: ['Family'] });
    const resolved = store.resolveLink('discord', 'steph_1');
    assert.deepEqual({ ...resolved?.agentRoles }, { donna: ['Family'] });
  });

  it('preserves existing agentRoles on re-link when omitted (partial update) for same actor', () => {
    const store = new IdentityLinkStore();
    store.link('discord', 'user_1', 'cloudflare:user1@example.com', 'token:admin', {
      name: 'User One',
      roles: ['operator'],
      agentRoles: { switch: ['Operator'], donna: ['Family'] },
    });

    // Re-link with only updated name; agentRoles should not be clobbered
    const { link: updated } = store.link('discord', 'user_1', 'cloudflare:user1@example.com', 'token:admin', {
      name: 'User One Updated',
      roles: ['operator'],
    });
    assert.equal(updated.name, 'User One Updated');
    assert.deepEqual({ ...updated.agentRoles }, { switch: ['Operator'], donna: ['Family'] });
  });

  it('resets agentRoles when re-pointing link to a different actor and agentRoles is omitted', () => {
    const store = new IdentityLinkStore();
    store.link('discord', 'shared_user', 'cloudflare:alice@example.com', 'token:admin', {
      name: 'Alice',
      roles: ['operator'],
      agentRoles: { switch: ['Operator'] },
    });

    // Re-point link to Bob without agentRoles: Alice's agentRoles must NOT carry over to Bob
    const { link: repointed } = store.link('discord', 'shared_user', 'cloudflare:bob@example.com', 'token:admin', {
      name: 'Bob',
      roles: ['operator'],
    });
    assert.equal(repointed.actor, 'cloudflare:bob@example.com');
    assert.equal(repointed.agentRoles, undefined);
  });

  it('considers reordered agentRoles identical (no spurious change)', () => {
    const store = new IdentityLinkStore();
    store.link('discord', 'user_2', 'cloudflare:user2@example.com', 'token:admin', {
      agentRoles: { switch: ['A', 'B'], donna: ['X', 'Y'] },
    });

    // Re-link with different key and array ordering
    const { changed } = store.link('discord', 'user_2', 'cloudflare:user2@example.com', 'token:admin', {
      agentRoles: { donna: ['Y', 'X'], switch: ['B', 'A'] },
    });
    assert.equal(changed, false);
  });

  it('detects no spurious change when input contains prototype keys', () => {
    const store = new IdentityLinkStore();
    store.link('discord', 'user_spurious', 'cloudflare:user@example.com', 'token:admin', {
      agentRoles: { constructor: ['Role'] as any, donna: ['User'] },
    });

    // Re-link with identical unsanitized input
    const { changed } = store.link('discord', 'user_spurious', 'cloudflare:user@example.com', 'token:admin', {
      agentRoles: { constructor: ['Role'] as any, donna: ['User'] },
    });
    assert.equal(changed, false);
  });

  it('reserves Owner role and derives it strictly from catalog owners', () => {
    const store = new IdentityLinkStore();
    const { link } = store.link('discord', 'user_owner', 'cloudflare:alice@example.com', 'token:admin', {
      agentRoles: { switch: ['Owner', 'Operator'] },
    });
    // 'Owner' should be stripped from stored agentRoles
    assert.deepEqual(link.agentRoles?.switch, ['Operator']);

    // Non-owner gets only non-Owner roles
    const nonOwnerAuth = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'user_owner' },
      agentId: 'switch',
      owners: ['cloudflare:bob@example.com'],
      link: {
        actor: 'cloudflare:alice@example.com',
        roles: ['operator'],
        agentRoles: link.agentRoles,
      },
    });
    assert.equal(nonOwnerAuth.allowed, true);
    if (nonOwnerAuth.allowed) {
      assert.equal(nonOwnerAuth.caller?.isOwner, false);
      assert.deepEqual(nonOwnerAuth.caller?.agentRoles, ['Operator']);
    }

    // Owner gets 'Owner' injected
    const ownerAuth = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'user_owner' },
      agentId: 'switch',
      owners: ['cloudflare:alice@example.com'],
      link: {
        actor: 'cloudflare:alice@example.com',
        roles: ['operator'],
        agentRoles: link.agentRoles,
      },
    });
    assert.equal(ownerAuth.allowed, true);
    if (ownerAuth.allowed) {
      assert.equal(ownerAuth.caller?.isOwner, true);
      assert.deepEqual(ownerAuth.caller?.agentRoles, ['Owner', 'Operator']);
    }
  });

  it('safely handles prototype keys without corrupting lookups or throwing', () => {
    const store = new IdentityLinkStore();
    const { link } = store.link('discord', 'user_3', 'cloudflare:user3@example.com', 'token:admin', {
      agentRoles: { constructor: ['SomeRole'], donna: ['User'] } as any,
    });
    // constructor should not be stored as an own property, and null-prototype avoids inheritance
    assert.equal(Object.hasOwn(link.agentRoles || {}, 'constructor'), false);
    assert.equal(link.agentRoles?.constructor, undefined);
    assert.deepEqual(link.agentRoles?.donna, ['User']);

    // authorizeIngress safe lookup for agentId 'constructor'
    const res = authorizeIngress({
      requestedBy: { provider: 'discord', id: 'user_3' },
      agentId: 'constructor',
      owners: [],
      link: {
        actor: 'cloudflare:user3@example.com',
        roles: ['operator'],
        agentRoles: link.agentRoles,
      },
    });
    // Does not throw and returns empty agentRoles
    assert.equal(res.allowed, true);
    if (res.allowed) {
      assert.deepEqual(res.caller?.agentRoles, []);
    }
  });
});


describe('AM2 a person conversing directly speaks as themselves', () => {
  it('AM2 directCaller names the principal, the console as provider, and the role that let them in', () => {
    const admin = directCaller({ actor: 'cloudflare:dale@example.com', roles: ['admin'] }, [], 'agents.converse');
    assert.equal(admin.actor, 'cloudflare:dale@example.com');
    assert.equal(admin.provider, 'console');
    assert.equal(admin.role, 'admin');
    const owner = directCaller({ actor: 'cloudflare:ann@example.com', roles: ['viewer'] }, ['CLOUDFLARE:ann@example.com'], 'agents.converse');
    assert.equal(owner.role, 'agent-owner');
    assert.equal(owner.isOwner, true);
    const operator = directCaller({ actor: 'token:op', roles: ['viewer', 'operator'] }, [], 'agents.converse');
    assert.equal(operator.role, 'operator', 'the role that holds the privilege, not the first listed');
    assert.equal(operator.provider, 'api', 'a service token is an API client, not a person at the console');
    const svc = directCaller({ actor: 'service:deploy', roles: ['operator'] }, [], 'agents.converse');
    assert.equal(svc.provider, 'api', 'a canonical service principal is an API client');
    const user = directCaller({ actor: 'user:dale', roles: ['admin'] }, [], 'agents.converse');
    assert.equal(user.provider, 'console');
    const unverifiedOidc = directCaller({ actor: 'OIDC:Victim@Example.com', roles: ['operator'] }, [], 'agents.converse');
    assert.equal(unverifiedOidc.actor, 'oidc-unverified:victim@example.com');
    assert.equal(unverifiedOidc.id, 'oidc-unverified:victim@example.com');
    const verifiedOidc = directCaller({ actor: 'oidc:victim@example.com', roles: ['operator'], emailVerified: true }, [], 'agents.converse');
    assert.equal(verifiedOidc.actor, 'oidc:victim@example.com');
  });
});

describe('S1 canonical & legacy actor normalization (AC3)', () => {
  it('parseActor accepts canonical user:/service: alongside legacy cloudflare:/oidc:/token: (including 254-char & RFC 5322 emails)', () => {
    const email254 = `${'a'.repeat(64)}@${'b'.repeat(61)}.${'c'.repeat(61)}.${'d'.repeat(61)}.com`;
    const email255 = `${'a'.repeat(64)}@${'b'.repeat(62)}.${'c'.repeat(61)}.${'d'.repeat(61)}.com`;
    assert.equal(email254.length, 254);

    assert.equal(parseActor('USER:Stephanie'), 'user:stephanie');
    assert.equal(parseActor('USER:Alice+Tag@Sub.Example.com'), 'user:alice+tag@sub.example.com');
    assert.equal(parseActor("USER:O'Connor@Example.com"), "user:o'connor@example.com");
    assert.equal(parseActor('user:_svc@example.com'), 'user:_svc@example.com');
    assert.equal(parseActor(`USER:${email254}`), `user:${email254}`);
    assert.equal(parseActor('Service:Gatekeeper-Egress'), 'service:gatekeeper-egress');
    assert.equal(parseActor('cloudflare-service:Deploy-Check.Access'), 'cloudflare-service:deploy-check.access');
    assert.equal(parseActor('Cloudflare:Alice@Example.com'), 'cloudflare:alice@example.com');
    assert.equal(parseActor("Cloudflare:O'Connor@Example.com"), "cloudflare:o'connor@example.com");
    assert.equal(parseActor(`Cloudflare:${email254}`), `cloudflare:${email254}`);
    assert.equal(parseActor('OIDC:Bob@Example.com'), 'oidc:bob@example.com');
    assert.equal(parseActor(`OIDC:${email254}`), `oidc:${email254}`);
    assert.equal(parseActor('OIDC:Carol'), 'oidc:carol');
    assert.equal(parseActor('token:Admin'), 'token:admin');
    assert.equal(parseActor('token:agent:helper'), 'token:agent:helper');
    assert.equal(parseActor('AGENT:Rosie'), 'agent:rosie');
    for (const bad of [
      '',
      'alice',
      'email:alice@example.com',
      'user:',
      'user:///',
      'user:@',
      'user:foo@bar',
      'user:a..b@example.com',
      `user:${email255}`,
      'service:',
      'service:///',
      'service:a b',
      'token:',
      'token:///',
      'token:agent:',
      'agent:',
      'agent:///',
      'cloudflare:',
      'cloudflare:notanemail',
      'cloudflare:foo@bar',
      `cloudflare:${email255}`,
      'cloudflare:///',
      'oidc:foo@bar',
      'oidc:///',
      'user:a b',
      42,
      null,
    ]) {
      assert.equal(parseActor(bad), undefined, JSON.stringify(bad));
    }
  });

  it('normalizes legacy cloudflare:/oidc:, identity links, owners, and group members deterministically', async () => {
    const store = await PrincipalStore.open();
    await store.create({
      id: 'user:stephanie',
      displayName: 'Stephanie Sackrider',
      emails: ['stephaniesackrider@hotmail.com', 'stephanie.sackrider@gmail.com'],
      by: 'user:dale',
    });

    // Without store: deterministic user:<lowercased-email>
    assert.equal(normalizeActorToPrincipal('Cloudflare:Alice@Example.COM'), 'user:alice@example.com');
    assert.equal(normalizeLegacyActor('OIDC:Bob@Example.COM'), 'user:bob@example.com');
    assert.equal(normalizeActorToPrincipal('USER:Dale'), 'user:dale');
    assert.equal(normalizeActorToPrincipal('Service:Ingress'), 'service:ingress');
    assert.equal(normalizeActorToPrincipal('cloudflare-service:Deploy.Access'), 'service:deploy.access');
    const email254 = `${'a'.repeat(64)}@${'b'.repeat(61)}.${'c'.repeat(61)}.${'d'.repeat(61)}.com`;
    assert.equal(normalizeActorToPrincipal(email254), `user:${email254}`);
    assert.equal(normalizeActorToPrincipal(`user:${email254}`), `user:${email254}`);
    assert.equal(normalizeActorToPrincipal(`cloudflare:${email254}`), `user:${email254}`);
    assert.equal(normalizeActorToPrincipal(`oidc:${email254}`), `user:${email254}`);
    assert.equal(normalizeActorToPrincipal("Cloudflare:O'Connor@Example.com"), "user:o'connor@example.com");
    assert.equal(normalizeActorToPrincipal('oidc:_svc@example.com'), 'user:_svc@example.com');
    assert.equal(normalizeActorToPrincipal('Token:Admin'), 'token:admin');
    assert.equal(normalizeActorToPrincipal('token:agent:helper'), 'token:agent:helper');
    assert.equal(normalizeActorToPrincipal('AGENT:Rosie'), 'agent:rosie');
    assert.equal(normalizeActorToPrincipal('OIDC:Carol'), 'user:carol');
    assert.equal(normalizeActorToPrincipal('user:Alice+Tag@Sub.Example.com'), 'user:alice+tag@sub.example.com');

    // With store: multi-email aliases across IdPs collapse to the one canonical PrincipalRecord.id
    assert.equal(normalizeActorToPrincipal('cloudflare:StephanieSackrider@Hotmail.com', store), 'user:stephanie');
    assert.equal(normalizeActorToPrincipal('oidc:STEPHANIE.SACKRIDER@GMAIL.COM', store), 'user:stephanie');
    assert.equal(normalizeActorToPrincipal('user:Stephanie.Sackrider@Gmail.com', store), 'user:stephanie');
    assert.equal(normalizeActorToPrincipal('cloudflare:Unseen@Example.org', store), 'user:unseen@example.org');

    // Owners array collapses duplicate aliases for the same person into one canonical principal
    assert.deepEqual(
      normalizeOwnersToPrincipals(
        ['Cloudflare:StephanieSackrider@Hotmail.com', 'oidc:stephanie.sackrider@gmail.com', 'cloudflare:Dale@Example.com'],
        store,
      ),
      ['user:dale@example.com', 'user:stephanie'],
    );

    // Group members handle bare emails, legacy prefixes, and canonical user:<id>
    assert.deepEqual(
      normalizeGroupMembersToPrincipals(
        ['Stephanie.Sackrider@Gmail.com', 'cloudflare:stephaniesackrider@hotmail.com', 'Dave@Example.com', 'USER:Dale'],
        store,
      ),
      ['user:dale', 'user:dave@example.com', 'user:stephanie'],
    );

    // IdentityLink normalization updates actor & linkedBy and preserves sanitized agentRoles
    const normalizedLink = normalizeIdentityLink(
      {
        provider: 'discord',
        id: '12345',
        actor: 'Cloudflare:StephanieSackrider@Hotmail.com',
        name: 'Stephanie',
        agentRoles: { higgins: ['Realtor', 'Owner'] },
        linkedBy: 'cloudflare:Dale@Example.com',
        linkedAt: '2026-11-01T00:00:00.000Z',
      },
      store,
    );
    assert.equal(normalizedLink.actor, 'user:stephanie');
    assert.equal(normalizedLink.linkedBy, 'user:dale@example.com');
    assert.deepEqual({ ...normalizedLink.agentRoles }, { higgins: ['Realtor'] });

    for (const bad of [
      '',
      'not-an-actor-or-email',
      'unknown:alice',
      'user:///',
      'user:@',
      'user:foo@bar',
      'user:a..b@example.com',
      'service:a b',
      'service:///',
      'cloudflare:',
      'cloudflare:notanemail',
      'cloudflare:///',
      'oidc:///',
      'oidc:foo@bar',
      'token:///',
      'token:agent:',
    ]) {
      assert.throws(() => normalizeActorToPrincipal(bad, store), /invalid/, `expected throw for ${JSON.stringify(bad)}`);
    }
  });
});

describe('matchPrincipalsByDisplayName (#439)', () => {
  const people = [
    { id: 'user:dale', displayName: 'Dale' },
    { id: 'user:dale.sackrider', displayName: 'Dale Sackrider' },
    { id: 'user:pat', displayName: 'Pat' },
  ];

  it('matches one person by friendly name, ignoring case and surrounding space', () => {
    for (const raw of ['Dale', 'dale', 'DALE', '  Dale  ']) {
      const found = matchPrincipalsByDisplayName(people, raw);
      assert.equal(found.ok, true, raw);
      if (found.ok) assert.equal(found.match.id, 'user:dale');
    }
    const pat = matchPrincipalsByDisplayName(people, 'pat');
    assert.equal(pat.ok, true);
    if (pat.ok) assert.equal(pat.match.id, 'user:pat');
  });

  it('does not match a longer name that merely contains the friendly name', () => {
    const found = matchPrincipalsByDisplayName(people, 'Dale');
    assert.equal(found.ok, true);
    if (found.ok) assert.notEqual(found.match.id, 'user:dale.sackrider');
    const missing = matchPrincipalsByDisplayName(people, 'Sackrider');
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.status, 404);
  });

  it('refuses an empty, non-string, oversized, or control-character name', () => {
    for (const raw of ['', '   ', 12, null, undefined, 'a'.repeat(257), 'Dale\nSackrider']) {
      const found = matchPrincipalsByDisplayName(people, raw);
      assert.equal(found.ok, false, JSON.stringify(raw));
      if (!found.ok) assert.equal(found.status, 400);
    }
  });

  it('refuses an ambiguous name and returns the matching people, sorted by id', () => {
    const found = matchPrincipalsByDisplayName(
      [...people, { id: 'user:other', displayName: 'dale' }, { id: 'user:aaa', displayName: 'Dale' }],
      'Dale',
    );
    assert.equal(found.ok, false);
    if (!found.ok) {
      assert.equal(found.status, 409);
      assert.equal(found.error, 'ambiguous_principal');
      assert.deepEqual(found.matches?.map((m) => m.id), ['user:aaa', 'user:dale', 'user:other']);
      assert.equal(JSON.stringify(found).includes('@'), false);
    }
  });
});

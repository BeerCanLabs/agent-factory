import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalAccessResource } from '@beercanlabs/factory-auth';
import type { EffectiveGrant } from '@beercanlabs/factory-bouncer';
import { intersectTokenScopesWithLiveGrants, resourceAudiences } from './resource-verifier.js';

function liveGrant(kind: 'agent' | 'skill', id: string, role: string, readOnly = false): EffectiveGrant {
  return {
    source: 'direct',
    readOnly,
    grant: {
      id: `${kind}:${id}:${role}`,
      subject: 'user:ada',
      scope: { kind, id },
      role,
      state: readOnly ? 'pending-revoked' : 'active',
      expiresAt: null,
      version: 1,
      createdAt: '2026-11-28T00:00:00.000Z',
      createdBy: 'user:admin',
      updatedAt: '2026-11-28T00:00:00.000Z',
      updatedBy: 'user:admin',
    },
  };
}

describe('resource-server verifier (Slice 5)', () => {
  it('accepts the api or mcp audience on the primary issuer and the Phase 3 alias', () => {
    const primary = 'https://auth.example.test';
    const alias = 'https://factory-dashboard.example.test';
    assert.deepEqual(resourceAudiences([primary, alias], 'api'), [
      canonicalAccessResource(primary, 'api'),
      canonicalAccessResource(alias, 'api'),
    ]);
    assert.deepEqual(resourceAudiences([primary], 'mcp'), [canonicalAccessResource(primary, 'mcp')]);
  });

  it('intersects token scopes with live grants and drops a privilege the caller no longer holds', () => {
    const operator = { actor: 'user:nora', roles: ['operator' as const] };
    const narrowed = intersectTokenScopesWithLiveGrants(
      operator,
      { privileges: ['agents.read', 'grants.manage'] },
      [],
    );
    assert.deepEqual(narrowed?.privileges, ['agents.read']);
    const revoked = intersectTokenScopesWithLiveGrants(
      { actor: 'user:nora', roles: [] },
      { privileges: ['agents.read', 'grants.manage'] },
      [],
    );
    assert.deepEqual(revoked?.privileges, []);
    assert.equal(intersectTokenScopesWithLiveGrants(operator, undefined, []), undefined);
  });

  it('keeps an agent-scoped privilege for a content-owner or team member, and drops it when the grant is gone', () => {
    const ada = { actor: 'user:ada', roles: [] as const };
    const owned = intersectTokenScopesWithLiveGrants(
      ada,
      { privileges: ['agents.converse', 'agents.read', 'agents.wake'] },
      [liveGrant('agent', 'ada-agent', 'content-owner')],
    );
    assert.deepEqual(owned?.privileges, ['agents.converse', 'agents.wake']);
    const revoked = intersectTokenScopesWithLiveGrants(
      ada,
      { privileges: ['agents.converse', 'agents.wake'] },
      [],
    );
    assert.deepEqual(revoked?.privileges, []);
    const pending = intersectTokenScopesWithLiveGrants(
      ada,
      { privileges: ['agents.converse'] },
      [liveGrant('agent', 'ada-agent', 'content-owner', true)],
    );
    assert.deepEqual(pending?.privileges, []);

    const sam = { actor: 'user:sam', roles: [] as const };
    const member = intersectTokenScopesWithLiveGrants(
      sam,
      { privileges: ['agents.converse', 'approvals.decide', 'agents.pause'] },
      [liveGrant('agent', 'crew', 'member')],
      { agentKind: () => 'team' },
    );
    assert.deepEqual(member?.privileges, ['agents.converse', 'approvals.decide']);
    const memberRevoked = intersectTokenScopesWithLiveGrants(
      sam,
      { privileges: ['agents.converse', 'approvals.decide'] },
      [],
      { agentKind: () => 'team' },
    );
    assert.deepEqual(memberRevoked?.privileges, []);
  });

  it('keeps a skill-scoped privilege only while the skill grant allows it', () => {
    const ada = { actor: 'user:ada', roles: [] as const };
    const held = intersectTokenScopesWithLiveGrants(
      ada,
      { privileges: ['skills.version.add', 'skills.retire', 'grants.manage'] },
      [liveGrant('skill', 'notebook', 'content-owner')],
    );
    assert.deepEqual(held?.privileges, ['skills.version.add', 'skills.retire']);
    const gone = intersectTokenScopesWithLiveGrants(
      ada,
      { privileges: ['skills.version.add'] },
      [],
    );
    assert.deepEqual(gone?.privileges, []);
  });
});

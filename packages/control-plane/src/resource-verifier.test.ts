import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalAccessResource } from '@beercanlabs/factory-auth';
import type { EffectiveGrant } from '@beercanlabs/factory-bouncer';
import { intersectTokenScopesWithLiveGrants, resourceAudiences } from './resource-verifier.js';

const g = (kind: 'agent' | 'skill', id: string, role: string, readOnly = false): EffectiveGrant => ({
  source: 'direct', readOnly,
  grant: { id: `${kind}:${id}:${role}`, subject: 'user:ada', scope: { kind, id }, role, state: readOnly ? 'pending-revoked' : 'active', expiresAt: null, version: 1, createdAt: '2026-11-28T00:00:00.000Z', createdBy: 'user:admin', updatedAt: '2026-11-28T00:00:00.000Z', updatedBy: 'user:admin' },
});
const chk = (actor: string, roles: ('operator' | 'admin')[], privs: string[] | undefined, grants: EffectiveGrant[], agentKind?: (id: string) => 'personal' | 'team' | undefined) =>
  intersectTokenScopesWithLiveGrants({ actor, roles }, privs ? { privileges: privs } : undefined, grants, agentKind ? { agentKind } : undefined)?.privileges;

describe('resource-server verifier (Slice 5)', () => {
  it('accepts api/mcp audiences for primary issuer and Phase 3 alias', () => {
    const p = 'https://auth.example.test', a = 'https://factory-dashboard.example.test';
    assert.deepEqual(resourceAudiences([p, a], 'api'), [canonicalAccessResource(p, 'api'), canonicalAccessResource(a, 'api')]);
    assert.deepEqual(resourceAudiences([p], 'mcp'), [canonicalAccessResource(p, 'mcp')]);
  });

  it('intersects token scopes with live grants across fleet, agent, and skill grants', () => {
    assert.deepEqual(chk('user:nora', ['operator'], ['agents.read', 'grants.manage'], []), ['agents.read']);
    assert.deepEqual(chk('user:nora', [], ['agents.read', 'grants.manage'], []), []);
    assert.equal(chk('user:nora', ['operator'], undefined, []), undefined);
    assert.deepEqual(chk('user:ada', [], ['agents.converse', 'agents.read', 'agents.wake'], [g('agent', 'ada-agent', 'content-owner')]), ['agents.converse', 'agents.wake']);
    assert.deepEqual(chk('user:ada', [], ['agents.converse'], []), []);
    assert.deepEqual(chk('user:ada', [], ['agents.converse'], [g('agent', 'ada-agent', 'content-owner', true)]), []);
    assert.deepEqual(chk('user:sam', [], ['agents.converse', 'approvals.decide', 'agents.pause'], [g('agent', 'crew', 'member')], () => 'team'), ['agents.converse', 'approvals.decide']);
    assert.deepEqual(chk('user:sam', [], ['agents.converse'], [], () => 'team'), []);
    assert.deepEqual(chk('user:ada', [], ['skills.version.add', 'skills.retire', 'grants.manage'], [g('skill', 'notebook', 'content-owner')]), ['skills.version.add', 'skills.retire']);
    assert.deepEqual(chk('user:ada', [], ['skills.version.add'], []), []);
  });
});

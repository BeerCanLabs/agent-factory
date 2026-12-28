// DESIGN_AUTHORITY.md §6.3.1 E11 (TSK-722): what a cartridge may declare it does at a system, and what a stored grant may hold.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { actionGrantsIssue, actionKey } from './actions.js';
import { deriveEgress, egressSchema } from './schema.js';

const READ = { id: 'read-issue', route: 'github', method: 'GET', path: '/repos/{owner}/{repo}/issues/{n}', hold: false };

describe('E11 declared and approved actions', () => {
  it('a cartridge declares actions as a skill does: each says its system, method, path and hold', () => {
    assert.equal(egressSchema.safeParse({ actions: [READ] }).success, true);
    const { hold: _, ...noHold } = READ;
    for (const bad of [noHold, { ...READ, method: 'FETCH' }, { ...READ, path: 'repos' }, { ...READ, path: '/x?y=1' }, { ...READ, extra: 1 }]) assert.equal(egressSchema.safeParse({ actions: [bad] }).success, false, JSON.stringify(bad));
    assert.deepEqual(deriveEgress({ egress: { routes: ['crm'], actions: [READ] } }).routes, ['crm', 'github'], 'a declared action asks for its system');
  });
  it('the names inside {} do not make an action another one', () => {
    assert.equal(actionKey({ method: 'get', path: '/a/{x}/b' }), actionKey({ method: 'GET', path: '/a/{y}/b' }));
    assert.notEqual(actionKey({ method: 'GET', path: '/a/x/b' }), actionKey({ method: 'GET', path: '/a/{y}/b' }));
  });
  it('a stored grant names its actions, who approved them and when, and nothing else', () => {
    const grant = { actions: [{ method: 'GET', path: '/a', hold: true }], credential: 'CRM_KEY', approvedBy: 'user:ann', approvedAt: '2026-12-28T00:00:00.000Z' };
    assert.equal(actionGrantsIssue({ crm: grant }), undefined);
    assert.equal(actionGrantsIssue({}), undefined);
    const bads = [[], 'x', { crm: {} }, { '__proto__x': grant }, { crm: { ...grant, approvedBy: undefined } }, { crm: { ...grant, value: 'v' } }, { crm: { ...grant, actions: [{ method: 'GET', path: '/a' }, { method: 'GET', path: '/a' }] } }];
    for (const bad of bads) assert.match(String(actionGrantsIssue(bad)), /^actionGrants/, JSON.stringify(bad));
  });
});

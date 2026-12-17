// E7-S11 (#1222): the first-sign-in greeting context and the soul addition.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { signInContextBlock, signInContextFor } from './sign-in-context.js';
import { DEFAULT_SOUL, FIRST_RUN_SOUL, GREETING_SOUL_ADDITION } from './factory-manager-admit.js';

// A fake model: it greets only from the context block the turn carries, as the soul tells it to.
const fakeModel = (soul: string, turn: { context: string; text: string }): string => {
  assert.ok(soul.includes('greet the person once'));
  if (!turn.context) return 'Hello.';
  return `Welcome. ${turn.context}`;
};

describe('E7-S11: first-sign-in context', () => {
  it('a first sign-in with a role names the role and scope and suggests next steps', () => {
    const c = signInContextFor({ roles: ['operator'], privileges: { fleet: [], agents: {} } }, false);
    assert.equal(c.greet, true);
    assert.equal(c.role, 'Operator');
    assert.equal(c.scope, 'the whole factory');
    assert.ok(c.nextSteps.length > 0);
    const reply = fakeModel(DEFAULT_SOUL, { context: signInContextBlock(c), text: 'hi' });
    assert.match(reply, /Role: Operator/);
    assert.match(reply, /Scope: the whole factory/);
    assert.match(reply, /Suggested next steps/);
  });

  it('an agent owner is greeted with the agents they own', () => {
    const c = signInContextFor({ roles: [], privileges: { agents: { 'agent-a': ['agents.wake'] } } }, false);
    assert.equal(c.role, 'Agent owner');
    assert.equal(c.scope, 'the agents agent-a');
  });

  it('an admin is greeted with the first-run path', () => {
    const c = signInContextFor({ roles: ['admin'], privileges: { fleet: ['approvals.decide'] } }, false);
    assert.equal(c.role, 'Admin');
    assert.match(c.nextSteps.join(' '), /first-run path/);
  });

  it('no role: says no access and who to ask', () => {
    const c = signInContextFor({ roles: [], privileges: { fleet: [], agents: {} } }, false);
    assert.equal(c.greet, true);
    assert.equal(c.hasRole, false);
    assert.deepEqual(c.nextSteps, []);
    const block = signInContextBlock(c);
    assert.match(block, /no role, so no access/);
    assert.match(block, /Ask: a factory admin/);
    assert.equal(signInContextFor(null, false).hasRole, false);
  });

  it('a later sign-in triggers no greeting', () => {
    const c = signInContextFor({ roles: ['admin'] }, true);
    assert.equal(c.greet, false);
    assert.equal(signInContextBlock(c), '');
    assert.equal(fakeModel(DEFAULT_SOUL, { context: signInContextBlock(c), text: 'hi' }), 'Hello.');
  });

  it('the text carries no group name, hostname or account id', () => {
    const all = [
      DEFAULT_SOUL,
      ...[{ roles: ['admin'] }, { roles: ['viewer'] }, { roles: [] }].map((w) => signInContextBlock(signInContextFor(w, false))),
    ].join('\n');
    assert.doesNotMatch(all, /\b\d{12}\b|\.com\b|\.net\b|\.internal\b|arn:/);
  });

  it('the soul keeps the first-run path and adds the greeting', () => {
    assert.ok(DEFAULT_SOUL.startsWith(FIRST_RUN_SOUL));
    assert.ok(DEFAULT_SOUL.includes(GREETING_SOUL_ADDITION));
    assert.ok(DEFAULT_SOUL.indexOf(GREETING_SOUL_ADDITION) > FIRST_RUN_SOUL.length - 1);
    assert.match(GREETING_SOUL_ADDITION, /no role/);
    assert.match(GREETING_SOUL_ADDITION, /who to ask/);
  });
});

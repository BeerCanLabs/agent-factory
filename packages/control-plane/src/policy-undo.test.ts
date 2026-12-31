import { it } from 'node:test';
import assert from 'node:assert/strict';
import { PolicyStore, type AgentPolicy } from '@beercanlabs/factory-gatekeeper/policy';
import { PolicyChanges } from './policy-undo.js';
import type { FactoryState } from './app.js';

const START: AgentPolicy = { routes: ['a', 'b', 'c'], models: ['m1', 'm2'], currentModel: 'm1', budgetUsd: { perDay: 5 }, addons: { fleet: { actions: [] } } };

const run = (own: (p: AgentPolicy) => AgentPolicy, other: (p: AgentPolicy) => AgentPolicy, then?: (p: AgentPolicy) => AgentPolicy): AgentPolicy => {
  const policies = new PolicyStore();
  policies.set('x', structuredClone(START));
  const changes = new PolicyChanges({ policies } as unknown as FactoryState);
  changes.set('x', own(policies.get('x')));
  policies.set('x', other(policies.get('x')));
  if (then) changes.set('x', then(policies.get('x')));
  changes.undo();
  return policies.get('x');
};

it('E7 with nobody else in between, undo gives exactly the policy before', () => {
  assert.deepEqual(run(({ addons: _a, ...p }) => ({ ...p, routes: ['b'], models: ['m3'], currentModel: 'm3', teams: ['t'] }), (p) => p), START);
});

it('E7 undo takes back only its own change, in lists, in fields and over several steps', () => {
  const own = (p: AgentPolicy): AgentPolicy => ({ ...p, routes: ['b'], models: ['m2', 'm3'], currentModel: 'm3' });
  assert.deepEqual(run(own, (p) => ({ ...p, routes: [...p.routes, 'd'], models: [...p.models!, 'm4'], budgetUsd: { perDay: 9 }, teams: ['fleet-shop'] }), (p) => ({ ...p, routes: ['d'] })), {
    ...START, routes: ['a', 'b', 'c', 'd'], models: ['m1', 'm2', 'm4'], budgetUsd: { perDay: 9 }, teams: ['fleet-shop'],
  });
  // What someone else took away or chose since stays so.
  assert.deepEqual(run(own, (p) => ({ ...p, routes: [], currentModel: 'm4' })), { ...START, routes: ['a', 'c'], currentModel: 'm4' });
});

it('E7 a policy removed meanwhile is not brought back', () => {
  const policies = new PolicyStore();
  policies.set('x', START);
  const changes = new PolicyChanges({ policies } as unknown as FactoryState);
  changes.set('x', { ...START, routes: [] });
  policies.archive(['x']);
  changes.undo();
  assert.equal(policies.has('x'), false);
});

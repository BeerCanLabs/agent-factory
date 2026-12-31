import { it } from 'node:test';
import assert from 'node:assert/strict';
import { PolicyStore, validatePolicy, type AgentPolicy } from '@beercanlabs/factory-gatekeeper/policy';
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

it('E7 what undo leaves is a policy the factory accepts', () => {
  const one = (m: string): AgentPolicy => ({ routes: [], models: [m], currentModel: m, primaryModel: m });
  const undone = (before: AgentPolicy, after: AgentPolicy, now: AgentPolicy): AgentPolicy => {
    const policies = new PolicyStore();
    policies.set('x', before);
    const changes = new PolicyChanges({ policies } as unknown as FactoryState);
    changes.set('x', after);
    assert.ok(validatePolicy(now).ok, JSON.stringify(now));
    policies.set('x', now);
    changes.undo();
    const left = policies.get('x');
    assert.deepEqual(validatePolicy(left).ok, true, JSON.stringify([before, after, now, left]));
    return left;
  };
  // An admin chose the new model as second meanwhile: their choice stays, and so does the model.
  assert.deepEqual(undone(one('m1'), one('m3'), { routes: [], models: ['m3', 'm4'], currentModel: 'm4', primaryModel: 'm4', secondaryModel: 'm3' }), {
    routes: [], models: ['m1', 'm4', 'm3'], currentModel: 'm4', primaryModel: 'm4', secondaryModel: 'm3',
  });

  // Every pair of changes over three models.
  const lists = [['a'], ['b'], ['a', 'b'], ['b', 'c'], ['a', 'b', 'c']];
  const some: AgentPolicy[] = lists.flatMap((models) => [undefined, null, ...models].flatMap((first) => [undefined, ...models].flatMap((second) => [undefined, models[0]].map((work): AgentPolicy => ({
    routes: [], models, ...(first === undefined ? {} : { currentModel: first, primaryModel: first }), ...(second ? { secondaryModel: second } : {}), ...(work ? { modelsByWork: { coding: work } } : {}),
  }) as AgentPolicy)))).filter((p) => validatePolicy(p).ok);
  assert.ok(some.length > 30, String(some.length));
  for (const before of some) for (const after of some) for (const now of some) undone(before, after, now);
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

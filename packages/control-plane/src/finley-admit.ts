/**
 * Chuck Finley (`finley`) is factory house staff. One admin action admits him.
 * His jobs do not need a model: read the cloud bill, compare agent spend with budgets, and refresh model rates.
 * Admission does not wait for a model probe. No budget is set.
 */
import { payloadHash } from '@beercanlabs/factory-ledger';
import { registryOf } from '@beercanlabs/factory-registrar';
import { defaultModelOf, type FactoryState } from './app.js';
import { createFromConfiguration } from './agent-creation.js';
import { recordConfig } from './config-store.js';
import { ensureFinleyRateSchedule } from './finley-rates.js';

export const FINLEY_ID = 'finley';
export const FINLEY_ADMITTED = 'FINLEY_ADMITTED';

export const FINLEY_SOUL = [
  'You are Chuck Finley, house staff for this factory.',
  'Your jobs are to read the cloud bill, compare each agent\'s spend with that agent\'s budget, and keep the factory\'s model rates current.',
  'You read. You do not change a budget, a bill, or a payment.',
].join('\n');

export type FinleyAdmitResult = { status: number; body: Record<string, unknown> };

export async function admitFinley(state: FactoryState, principal: { actor: string }, reason?: string): Promise<FinleyAdmitResult> {
  let agent = state.agents.get(FINLEY_ID);
  const rowExists = (): boolean => state.ledger.query().some((e) => e.agentId === FINLEY_ID && e.action === FINLEY_ADMITTED);
  const alreadyAdmitted = Boolean(agent) && rowExists();

  if (!agent) {
    const created = await createFromConfiguration(state, principal, {
      id: FINLEY_ID,
      name: 'Chuck Finley',
      role: 'Chuck Finley',
      soul: FINLEY_SOUL,
      memory: { archetype: 'personal-assistant' },
      roles: [],
      includeDefaultSkills: false,
      reason: reason ?? 'admitted by the one-action Chuck Finley admission',
    }, { admitHouseStaff: true });
    if (!created.record) return { status: created.status, body: created.body };
    agent = created.record;
  }

  if (agent.state === 'PENDING_BUDGET') agent.state = 'PENDING_DEPLOY';

  const model = defaultModelOf(state);
  const policy = state.policies.has(FINLEY_ID) ? state.policies.get(FINLEY_ID) : { routes: [] as string[] };
  const next = {
    ...policy,
    routes: policy.routes.includes('models') ? policy.routes : [...policy.routes, 'models'],
    ...(model && !(policy.models ?? []).includes(model) ? { models: [...(policy.models ?? []), model] } : {}),
  };
  // House staff carry no per-agent budget. Drop a leftover fleet budget if one was stored.
  if ('budgetUsd' in next) delete (next as { budgetUsd?: unknown }).budgetUsd;
  if (JSON.stringify(next) !== JSON.stringify(policy)) state.policies.set(FINLEY_ID, next);

  if (!rowExists()) {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: FINLEY_ID,
      type: 'action',
      action: FINLEY_ADMITTED,
      actor: principal.actor,
      payloadSha256: payloadHash({ budgetUsd: {} }),
    });
  }
  registryOf(state).save(agent);
  await recordConfig(state, FINLEY_ID, { actor: principal.actor, reason: reason ?? 'admitted' });
  if (state.schedules) ensureFinleyRateSchedule(state.schedules);
  return { status: 200, body: { agentId: FINLEY_ID, admitted: true, alreadyAdmitted, state: agent.state, budgetUsd: {}, budgetApplies: false } };
}

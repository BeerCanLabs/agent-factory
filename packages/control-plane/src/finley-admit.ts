/**
 * Chuck Finley (`finley`) is factory house staff. One admin action admits him.
 * His standing jobs do not need a model: read the cloud bill, compare agent spend with budgets, and refresh model rates.
 * Admission does not wait for a model probe. No budget is set.
 * GAP-403: after house staff is set up he takes over the opening guide for budgets, budget approvers, and roles,
 * using the same factory.setup actions as the Factory Manager, acting with the person's privileges.
 */
import { payloadHash } from '@beercanlabs/factory-ledger';
import { validatePolicy } from '@beercanlabs/factory-gatekeeper/policy';
import { registryOf } from '@beercanlabs/factory-registrar';
import { defaultModelOf, type FactoryState } from './app.js';
import { createFromConfiguration } from './agent-creation.js';
import { configOf, ledgerVersion, recordConfig } from './config-store.js';
import { ensureFinleyRateSchedule } from './finley-rates.js';

export const FINLEY_ID = 'finley';
export const FINLEY_ADMITTED = 'FINLEY_ADMITTED';

/** The soul Chuck was first admitted with. A stored soul equal to this text has never been edited, so admit may refresh it. */
export const PREVIOUS_FINLEY_SOUL = [
  'You are Chuck Finley, house staff for this factory.',
  'Your jobs are to read the cloud bill, compare each agent\'s spend with that agent\'s budget, and keep the factory\'s model rates current.',
  'You read. You do not change a budget, a bill, or a payment.',
].join('\n');

export const FINLEY_SOUL = [
  'You are Chuck Finley, house staff for this factory.',
  'Your jobs are to read the cloud bill, compare each agent\'s spend with that agent\'s budget, and keep the factory\'s model rates current.',
  'You read the bill and spend. You do not change a budget, a bill, or a payment on your own authority.',
  'After house staff is set up, you take over the opening guide for budgets, budget approvers, and roles.',
  'To change a budget, name a budget approver, or grant a role, call your setup_action tool with the operation, its parameters and body; it acts with the person\'s own privileges. Those changes are risky: the first call answers confirmation_required with a card. Tell the person what the card says and wait for them to confirm it, then repeat the identical call with the confirmationId.',
  'If the route answers 403 the person has no role for it: do not retry or work around it. Say they are not allowed, then name the admins they should ask: the 403 answer lists them in its admins field, so use that list and do not guess.',
  'Approving comes only from owning an agent or being named as an approver; a role alone does not approve, so name approvers on the agent before you rely on approvals.',
  'When the request is done, or the person asks for something you do not do, call handback_conversation so the conversation returns to the Factory Manager. Say what was done in your last message before you hand back.',
].join('\n');

export type FinleyAdmitResult = { status: number; body: Record<string, unknown> };

async function refreshFinleySoul(state: FactoryState, principal: { actor: string }): Promise<void> {
  const store = state.configs;
  const stored = store?.current(FINLEY_ID);
  if (!store || !stored || stored.agent?.soul !== PREVIOUS_FINLEY_SOUL) return;
  try {
    const { record, created } = await store.put(
      { ...configOf(state, FINLEY_ID), agent: { ...stored.agent, soul: FINLEY_SOUL } },
      { updatedBy: principal.actor, reason: 'soul refreshed to take over budgets, budget approvers, and roles', replaces: ['agent'] },
    );
    if (created) ledgerVersion(state, record, principal.actor);
  } catch (err) {
    console.error(`[control-plane] Chuck Finley soul not refreshed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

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
  } else {
    await refreshFinleySoul(state, principal);
  }

  if (agent.state === 'PENDING_BUDGET') agent.state = 'PENDING_DEPLOY';

  const model = defaultModelOf(state);
  const policy = state.policies.has(FINLEY_ID) ? state.policies.get(FINLEY_ID) : { routes: [] as string[] };
  const next = {
    ...policy,
    routes: policy.routes.includes('models') ? policy.routes : [...policy.routes, 'models'],
    ...(model && !(policy.models ?? []).includes(model) ? { models: [...(policy.models ?? []), model] } : {}),
    delegatedOps: [...new Set([...(policy.delegatedOps ?? []), 'factory.setup'])],
  };
  // House staff carry no per-agent budget. Drop a leftover fleet budget if one was stored.
  if ('budgetUsd' in next) delete (next as { budgetUsd?: unknown }).budgetUsd;
  const granted = validatePolicy(next);
  if (!granted.ok) return { status: 500, body: { error: 'setup_grant_invalid', message: granted.error } };
  if (JSON.stringify(granted.policy) !== JSON.stringify(policy)) state.policies.set(FINLEY_ID, granted.policy);

  if (!rowExists()) {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: FINLEY_ID,
      type: 'action',
      action: FINLEY_ADMITTED,
      actor: principal.actor,
      payloadSha256: payloadHash({ budgetUsd: {}, delegatedOps: ['factory.setup'] }),
    });
  }
  registryOf(state).save(agent);
  await recordConfig(state, FINLEY_ID, { actor: principal.actor, reason: reason ?? 'admitted' });
  if (state.schedules) ensureFinleyRateSchedule(state.schedules);
  return { status: 200, body: { agentId: FINLEY_ID, admitted: true, alreadyAdmitted, state: agent.state, delegatedOps: ['factory.setup'], budgetUsd: {}, budgetApplies: false } };
}

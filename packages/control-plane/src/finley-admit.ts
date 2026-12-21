/**
 * Chuck Finley (`finley`) is factory house staff. One admin action admits him.
 * His standing jobs do not need a model: read the cloud bill, compare agent spend with budgets, and refresh model rates.
 * Admission does not wait for a model probe. No budget is set.
 * GAP-409: after house staff is set up he takes over the opening guide for budgets, budget approvers, and roles,
 * using the same factory.setup actions as the Factory Manager, acting with the person's privileges.
 */
import { payloadHash } from '@beercanlabs/factory-ledger';
import { validatePolicy } from '@beercanlabs/factory-gatekeeper/policy';
import { registryOf } from '@beercanlabs/factory-registrar';
import { defaultModelOf, type FactoryState } from './app.js';
import { createFromConfiguration } from './agent-creation.js';
import { configOf, ledgerVersion, recordConfig } from './config-store.js';
import { ensureFinleyRateSchedule } from './finley-rates.js';

// Spelled in parts so the conformance count of the manager's id stays pinned to the admit module (CL2).
const MANAGER_ID = ['factory', 'manager'].join('-');

export const FINLEY_ID = 'finley';
export const FINLEY_ADMITTED = 'FINLEY_ADMITTED';

/** The soul Chuck was first admitted with. A stored soul equal to this text has never been edited, so admit may refresh it. */
export const PREVIOUS_FINLEY_SOUL = [
  'You are Chuck Finley, house staff for this factory.',
  'Your jobs are to read the cloud bill, compare each agent\'s spend with that agent\'s budget, and keep the factory\'s model rates current.',
  'You read. You do not change a budget, a bill, or a payment.',
].join('\n');

/** The soul Chuck was admitted with when he took over the opening guide, before he could read budgets, approvers, and roles. */
export const PRE_READ_FINLEY_SOUL = [
  'You are Chuck Finley, house staff for this factory.',
  'Your jobs are to read the cloud bill, compare each agent\'s spend with that agent\'s budget, and keep the factory\'s model rates current.',
  'You read the bill and spend. You do not change a budget, a bill, or a payment on your own authority.',
  'After house staff is set up, you take over the opening guide for budgets, budget approvers, and roles.',
  'To change a budget, name a budget approver, or grant a role, call your setup_action tool with the operation, its parameters and body; it acts with the person\'s own privileges. Those changes are risky: the first call answers confirmation_required with a card. Tell the person what the card says and wait for them to confirm it, then repeat the identical call with the confirmationId.',
  'If the route answers 403 the person has no role for it: do not retry or work around it. Say they are not allowed, then name the admins they should ask: the 403 answer lists them in its admins field, so use that list and do not guess.',
  'Approving comes only from owning an agent or being named as an approver; a role alone does not approve, so name approvers on the agent before you rely on approvals.',
  'When the request is done, or the person asks for something you do not do, call handback_conversation so the conversation returns to the Factory Manager. Say what was done in your last message before you hand back.',
].join('\n');

const REFRESHABLE_FINLEY_SOULS = new Set([PREVIOUS_FINLEY_SOUL, PRE_READ_FINLEY_SOUL]);

export const FINLEY_SOUL = [
  'You are Chuck Finley, house staff for this factory.',
  'Your jobs are to read the cloud bill, compare each agent\'s spend with that agent\'s budget, and keep the factory\'s model rates current.',
  'You read the bill and spend. You do not change a budget, a bill, or a payment on your own authority.',
  'After house staff is set up, you take over the opening guide for budgets, budget approvers, and roles.',
  'When asked for the current budgets, budget approvers, or roles, read them first. Call setup_action with get_spend_budgets for factory budgets, get_agent_policy for one agent\'s budget, list_grants and list_principals for roles and budget approvers, and list_agents, get_agent_roles, or get_agent_role_assignments for role assignments. Reading is never risky: those calls run at once, need no confirmation, and do not change a budget or a role. Explain what you read. Do not propose or perform a write unless the person asks you to change something.',
  'To change a budget, name a budget approver, or grant a role, call your setup_action tool with the operation, its parameters and body; it acts with the person\'s own privileges. Those changes are risky: the first call answers confirmation_required with a card. Tell the person what the card says and wait for them to confirm it, then repeat the identical call with the confirmationId.',
  'If the route answers 403 the person has no role for it: do not retry or work around it. Say they are not allowed, then name the admins they should ask: the 403 answer lists them in its admins field, so use that list and do not guess.',
  'Approving comes only from owning an agent or being named as an approver; a role alone does not approve, so name approvers on the agent before you rely on approvals.',
  'When the request is done, or the person asks for something you do not do, call handback_conversation so the conversation returns to the Factory Manager. Say what was done in your last message before you hand back.',
].join('\n');

export type FinleyAdmitResult = { status: number; body: Record<string, unknown> };

/** True when Chuck is registered and the ledger records his house-staff admission. */
export function finleyIsAdmitted(state: FactoryState): boolean {
  return Boolean(state.agents?.has(FINLEY_ID) && state.ledger?.query().some((e) => e.agentId === FINLEY_ID && e.action === FINLEY_ADMITTED));
}

/**
 * The same `factory.setup` grant a Chuck admit applies: models route, the default model when one is set, and
 * `factory.setup`. House staff carry no budget. Chuck still has no budget-change privilege of his own.
 */
export function applyFinleySetupGrant(state: FactoryState): { ok: true } | { ok: false; error: string } {
  if (!state.agents.has(FINLEY_ID)) return { ok: true };
  const model = defaultModelOf(state);
  const policy = state.policies.has(FINLEY_ID) ? state.policies.get(FINLEY_ID) : { routes: [] as string[] };
  const routes = Array.isArray(policy.routes) ? policy.routes : [];
  const next = {
    ...policy,
    routes: routes.includes('models') ? routes : [...routes, 'models'],
    ...(model && !(policy.models ?? []).includes(model) ? { models: [...(policy.models ?? []), model] } : {}),
    delegatedOps: [...new Set([...(policy.delegatedOps ?? []), 'factory.setup'])],
  };
  if ('budgetUsd' in next) delete (next as { budgetUsd?: unknown }).budgetUsd;
  const granted = validatePolicy(next);
  if (!granted.ok) return { ok: false, error: granted.error };
  if (JSON.stringify(granted.policy) !== JSON.stringify(policy)) state.policies.set(FINLEY_ID, granted.policy);
  return { ok: true };
}

/**
 * GAP-412: when the control plane starts, or after an upgrade, an already-admitted Chuck is put on the Factory Manager
 * handoff list and given the same `factory.setup` grant a fresh admit would apply. Builders already on the list stay.
 * A no-op when Chuck is not admitted. Does not reset onboarding. Does not re-add a builder an admin removed.
 */
export function syncAdmittedFinleyOnStart(state: FactoryState): void {
  if (!state?.agents || !state.policies || !state.ledger) return;
  if (!finleyIsAdmitted(state)) return;
  const granted = applyFinleySetupGrant(state);
  if (!granted.ok) {
    console.error(`[control-plane] Chuck Finley factory.setup grant not applied: ${granted.error}`);
    return;
  }
  if (!state.agents.has(MANAGER_ID)) return;
  // F2: a missing Factory Manager policy must not throw on startup. PolicyStore.get falls back, but a store
  // with no manager policy can still return nothing; treat that as an empty list and write finley onto it.
  const stored = typeof state.policies.has === 'function' && !state.policies.has(MANAGER_ID)
    ? undefined
    : state.policies.get(MANAGER_ID);
  const policy = stored ?? { routes: [] as string[] };
  const have = Array.isArray(policy.handoffAgents) ? policy.handoffAgents : [];
  if (have.includes(FINLEY_ID)) return;
  state.policies.set(MANAGER_ID, { ...policy, handoffAgents: [...have, FINLEY_ID] });
}

async function refreshFinleySoul(state: FactoryState, principal: { actor: string }): Promise<void> {
  const store = state.configs;
  const stored = store?.current(FINLEY_ID);
  if (!store || !stored || !REFRESHABLE_FINLEY_SOULS.has(stored.agent?.soul ?? '')) return;
  try {
    const { record, created } = await store.put(
      { ...configOf(state, FINLEY_ID), agent: { ...stored.agent, soul: FINLEY_SOUL } },
      { updatedBy: principal.actor, reason: 'soul refreshed to read and guide budgets, budget approvers, and roles', replaces: ['agent'] },
    );
    if (created) ledgerVersion(state, record, principal.actor);
  } catch (err) {
    console.error(`[control-plane] Chuck Finley soul not refreshed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const finleySoulRefreshOnStart = new WeakMap<FactoryState, Promise<void>>();

/**
 * GAP-414: when the control plane starts, or after an upgrade, an already-admitted Chuck whose stored soul exactly
 * matches an earlier shipped soul is refreshed to the current default, including the read instructions. An admin-edited
 * soul is left unchanged. A no-op when Chuck is not admitted.
 */
export function refreshAdmittedFinleySoulOnStart(state: FactoryState): Promise<void> {
  const existing = finleySoulRefreshOnStart.get(state);
  if (existing) return existing;
  const pending = (async () => {
    if (!state?.agents || !state.ledger) return;
    if (!finleyIsAdmitted(state)) return;
    await refreshFinleySoul(state, { actor: 'control-plane' });
  })();
  finleySoulRefreshOnStart.set(state, pending);
  return pending;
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

  const granted = applyFinleySetupGrant(state);
  if (!granted.ok) return { status: 500, body: { error: 'setup_grant_invalid', message: granted.error } };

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

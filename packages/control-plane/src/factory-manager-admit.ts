/**
 * E5-S9 (#1168): one action admits the Factory Manager and sets its default budget.
 *
 * `POST /api/v1/factory-manager/admit` (admin only, privilege `registry.register`) reuses the configuration admission path
 * (`createFromConfiguration`, the same one `POST /api/v1/agents` uses) for the house-staff id `factory-manager`, then sets
 * the agent's budget the way the budget routes do (policy set, blocked runs released, `PENDING_BUDGET` moves to
 * `PENDING_DEPLOY`). It is idempotent: a second call creates nothing,
 * leaves the budget alone and never writes a second ledger row (a first row that a failed call left missing is written once).
 * It does re-save the registry record and re-record the config version (unchanged content, so no new version), which
 * repairs a call that failed part way.
 * An admin-set budget is never overwritten.
 *
 * Gate: the default model's last recorded probe (`readModelProbe`, no live call) must have succeeded. Otherwise the
 * answer is 409 `model_route_not_ready` with a `cause`: `no_default_model`, `model_not_probed` or `model_probe_failed`.
 */
import { payloadHash } from '@beercanlabs/factory-ledger';
import { validatePolicy } from '@beercanlabs/factory-gatekeeper/policy';
import type { BudgetLimits } from '@beercanlabs/factory-budget';
import { registryOf } from '@beercanlabs/factory-registrar';
import { defaultModelOf, unblockAffordableRuns, type FactoryState } from './app.js';
import { createFromConfiguration } from './agent-creation.js';
import { recordConfig } from './config-store.js';
import { readModelProbe } from './model-probe-state.js';

export const FACTORY_MANAGER_ID = 'factory-manager';

/**
 * The default budget of the Factory Manager, in US dollars: 5 per day and 50 per month. It is a small cap for how-to help
 * and factory actions (docs/design/staff-config-agent.md, "small budget"); an admin changes it afterwards with
 * `PUT /api/v1/budget/agents/factory-manager`. Documented in docs/CREATING_AGENTS.md.
 */
export const DEFAULT_FACTORY_MANAGER_BUDGET_USD: Readonly<{ perDay: number; perMonth: number }> = Object.freeze({ perDay: 5, perMonth: 50 });

const SOUL =
  'You are the Factory Manager. You answer how-to questions from the factory documentation and perform factory actions for the person you are talking to, using only the tools their roles allow. You hold no power of your own. When someone wants to build an agent or a skill, you hand them to the Agent Builder or the Skill Builder.';

export type ModelRouteCause = 'no_default_model' | 'model_not_probed' | 'model_probe_failed';

/** The readiness cause that stops admission, or undefined when the default model's last probe succeeded. */
export function modelRouteCause(state: FactoryState): { cause: ModelRouteCause; model?: string; message: string } | undefined {
  const model = defaultModelOf(state);
  if (!model) return { cause: 'no_default_model', message: 'no default model is set; admit a model and set it as the default first' };
  const probe = readModelProbe(state.policies, model);
  if (!probe) return { cause: 'model_not_probed', model, message: `the default model "${model}" has not been probed; run the model probe first` };
  if (!probe.ok) return { cause: 'model_probe_failed', model, message: `the last probe of the default model "${model}" failed (HTTP ${probe.code}); fix the model route and probe again` };
  return undefined;
}

export type AdmitResult = { status: number; body: Record<string, unknown> };

export async function admitFactoryManager(state: FactoryState, principal: { actor: string }, reason?: string): Promise<AdmitResult> {
  let agent = state.agents.get(FACTORY_MANAGER_ID);
  const budgetSet = (): boolean => {
    const p = state.policies.has(FACTORY_MANAGER_ID) ? state.policies.get(FACTORY_MANAGER_ID) : undefined;
    return p?.budgetUsd !== undefined && Object.keys(p.budgetUsd).length > 0;
  };
  // Moves a held agent to PENDING_DEPLOY and saves its registry record and config version. registryOf().save and
  // recordConfig log their own failures and never throw, so a failed save is repaired by the next call (always idempotent).
  const persist = async (record: NonNullable<typeof agent>): Promise<void> => {
    if (record.state === 'PENDING_BUDGET') record.state = 'PENDING_DEPLOY';
    registryOf(state).save(record);
    await recordConfig(state, FACTORY_MANAGER_ID, { actor: principal.actor, reason: reason ?? 'default budget set' });
  };
  const ledgerAdmitted = (): void => {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: FACTORY_MANAGER_ID,
      type: 'action',
      action: 'FACTORY_MANAGER_ADMITTED',
      actor: principal.actor,
      payloadSha256: payloadHash({ budgetUsd: state.policies.get(FACTORY_MANAGER_ID).budgetUsd ?? {} }), // the budget actually in force
    });
  };
  let alreadyAdmitted = Boolean(agent) && budgetSet();

  if (!alreadyAdmitted) {
    const refused = modelRouteCause(state);
    if (refused) return { status: 409, body: { error: 'model_route_not_ready', ...refused } };
  }

  if (!agent) {
    const created = await createFromConfiguration(state, principal, {
      id: FACTORY_MANAGER_ID,
      name: 'Factory Manager',
      role: 'Factory Manager',
      soul: SOUL,
      memory: { archetype: 'personal-assistant' },
      roles: [],
      includeDefaultSkills: false,
      reason: reason ?? 'admitted by the one-action Factory Manager admission',
    });
    if (!created.record) return { status: created.status, body: created.body };
    agent = created.record;
  }

  // The agent is held in PENDING_BUDGET until a budget exists; set the default only when none is set (never overwrite).
  const existing = state.policies.has(FACTORY_MANAGER_ID) ? state.policies.get(FACTORY_MANAGER_ID) : undefined;
  const hasBudget = existing?.budgetUsd !== undefined && Object.keys(existing.budgetUsd).length > 0;
  if (!hasBudget) {
    const checked = validatePolicy({ ...(existing ?? { routes: ['models'] }), budgetUsd: { ...DEFAULT_FACTORY_MANAGER_BUDGET_USD } });
    if (!checked.ok) return { status: 500, body: { error: 'default_budget_invalid', message: checked.error } };
    state.policies.set(FACTORY_MANAGER_ID, checked.policy);
    // The budget is set, then the row is written, then the state moves. If the append throws, the agent is still held
    // (PENDING_BUDGET) with a budget, which is exactly what a retry's heal path looks for: it writes the missing row.
    ledgerAdmitted();
    // Release runs the new budget covers (and fire the budget-changed hook), as the budget routes do.
    unblockAffordableRuns(state, FACTORY_MANAGER_ID, checked.policy.budgetUsd as BudgetLimits | undefined, principal.actor);
    await persist(agent);
    alreadyAdmitted = false;
  } else {
    alreadyAdmitted = true;
    // Heal a partial earlier failure. The row is written before the state moves, so a held agent (PENDING_BUDGET) with a
    // budget means the row may be missing: write it only if no row exists, never a second one. Then release held runs,
    // move the state and save again; the saves are idempotent (same file, no new config version).
    if (agent.state === 'PENDING_BUDGET') {
      if (!state.ledger.query().some((e) => e.agentId === FACTORY_MANAGER_ID && e.action === 'FACTORY_MANAGER_ADMITTED')) ledgerAdmitted();
      unblockAffordableRuns(state, FACTORY_MANAGER_ID, state.policies.get(FACTORY_MANAGER_ID).budgetUsd as BudgetLimits | undefined, principal.actor);
    }
    await persist(agent);
  }

  const budgetUsd = state.policies.get(FACTORY_MANAGER_ID).budgetUsd ?? {};
  return { status: 200, body: { agentId: FACTORY_MANAGER_ID, admitted: true, alreadyAdmitted, state: agent.state, budgetUsd } };
}

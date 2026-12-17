/**
 * E7-S3 (#1214): a read-only answer to "which first-run steps are done", so the assistant says what is next from the
 * factory's real state. `GET /api/v1/first-run/steps` (privilege `policy.budget.read`, admin) returns step names and
 * booleans only: no secrets, hostnames or ids. It reads the stored model probe and live state; it makes no live call.
 */
import type { BudgetLimits } from '@beercanlabs/factory-budget';
import { defaultModelOf, type FactoryState } from './app.js';
import { skillRegistry } from './skills.js';

export const FIRST_RUN_STEP_ORDER = ['model', 'assistant', 'people', 'sign_in', 'budget', 'agent', 'skill'] as const;
export type FirstRunStep = (typeof FIRST_RUN_STEP_ORDER)[number];

export const FIRST_RUN_STEP_LABELS: Record<FirstRunStep, string> = {
  model: 'set a model',
  assistant: 'admit the Manager',
  people: 'people and roles',
  sign_in: 'sign-in providers',
  budget: 'budgets',
  agent: 'build the first agent',
  skill: 'build a skill',
};

const attempt = (fn: () => boolean): boolean => {
  try {
    return fn();
  } catch {
    return false;
  }
};

/** `assistantId` is the id of the house-staff assistant; `modelReady` is whether the default model's last probe succeeded. */
export function firstRunSteps(state: FactoryState, assistantId: string, modelReady: boolean): {
  steps: Record<FirstRunStep, boolean>;
  next: FirstRunStep | null;
  nextLabel: string | null;
} {
  const manager = state.agents.get(assistantId);
  const steps: Record<FirstRunStep, boolean> = {
    model: Boolean(defaultModelOf(state)) && modelReady,
    assistant: Boolean(manager) && manager?.state !== 'PENDING_BUDGET' && !String(manager?.state).startsWith('RETIRED'),
    people: attempt(() => {
      const grants = (state.grants?.list({ scopeKind: 'fleet' }) ?? []).filter((g) => g.state === 'active' && g.subject.startsWith('user:'));
      return grants.some((g) => g.role === 'admin') && grants.some((g) => g.role !== 'admin');
    }),
    sign_in: Boolean(state.idpConfig?.configured),
    budget: attempt(() => {
      const limits = state.policies.has('__global__') ? (state.policies.get('__global__').budgetUsd as BudgetLimits | undefined) : undefined;
      return limits !== undefined && Object.keys(limits).length > 0;
    }),
    agent: [...state.agents.values()].some((a) => a.id !== assistantId && !a.isBuiltin && a.category !== 'builtin' && !String(a.state).startsWith('RETIRED')),
    skill: attempt(() => skillRegistry(state).ids().length > 0),
  };
  const next = FIRST_RUN_STEP_ORDER.find((s) => !steps[s]) ?? null;
  return { steps, next, nextLabel: next ? FIRST_RUN_STEP_LABELS[next] : null };
}

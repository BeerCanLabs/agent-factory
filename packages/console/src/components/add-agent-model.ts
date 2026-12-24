// GAP-437 (d17 demo d1): the Agents page's Add an agent form. A person types a name, what the agent does and a model;
// the console turns that into the configuration the factory creates an agent from (CF6, POST /api/v1/agents). Kept
// free of React so it is testable on its own. GAP-443 (round 2 d17 d2): the form also takes an optional budget.
import { budgetAmountProblem, type BudgetChange, type BudgetPeriod } from './budget-model.js';

export interface AddAgentForm {
  name: string;
  purpose: string;
  /** A model the factory offers; empty means the factory default. */
  model: string;
  /** GAP-443: the budget amount in USD; empty means no budget yet. */
  budget?: string;
  budgetPeriod?: BudgetPeriod;
}

/** The id the factory stores for a name: lower case, letters and digits, words joined by dashes. */
export function agentIdFor(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/** What is missing, in plain words, or null when the form can be sent. */
export function addAgentProblem(form: AddAgentForm, takenIds: readonly string[] = []): string | null {
  if (!form.name.trim()) return 'Give the agent a name.';
  const id = agentIdFor(form.name);
  if (!id) return 'Use at least one letter or digit in the name.';
  if (takenIds.includes(id)) return `There is already an agent called ${form.name.trim()}. Pick another name.`;
  if (!form.purpose.trim()) return 'Say in a sentence what the agent does.';
  if (form.budget?.trim()) return budgetAmountProblem(form.budget);
  return null;
}

/** The budget to save once the agent exists, or null when none was typed (it then reads "No budget yet"). */
export function addAgentBudget(form: AddAgentForm): BudgetChange {
  if (!form.budget?.trim()) return null;
  return { amountUsd: Number(form.budget), period: form.budgetPeriod ?? 'day' };
}

/**
 * The configuration the factory creates the agent from. The sentence on what it does is its instructions; it remembers
 * each person it talks to on its own (personal assistant); everyone it answers may use every skill it has adopted.
 */
export function addAgentBody(form: AddAgentForm) {
  const name = form.name.trim();
  const model = form.model.trim();
  return {
    id: agentIdFor(name),
    name,
    soul: `You are ${name}. ${form.purpose.trim()}`,
    ...(model ? { model } : {}),
    memory: { archetype: 'personal-assistant' as const },
    roles: [{ name: 'Team', skills: { '*': { allow: ['*'] } } }],
  };
}

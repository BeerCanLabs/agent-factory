/**
 * Takes back the policy changes of one long operation that failed, and nothing else (E7, §6.20 AS7). While the operation
 * waited, an admin or an add-on may have changed the same policy; putting the whole earlier policy back would erase that.
 */
import { validatePolicy, type AgentPolicy } from '@beercanlabs/factory-gatekeeper/policy';
import { canonicalJson } from '@beercanlabs/factory-ledger';
import type { FactoryState } from './app.js';

type Fields = Record<string, unknown>;
const same = (a: unknown, b: unknown): boolean => (a === undefined || b === undefined ? a === b : canonicalJson(a) === canonicalJson(b));
const isFields = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `now` without the step from `before` to `after`. Where someone else changed the same single value since, theirs stays. */
function withoutChange(before: unknown, after: unknown, now: unknown): unknown {
  if (same(now, after)) return before;
  if (same(before, after)) return now;
  if (Array.isArray(before) && Array.isArray(after) && Array.isArray(now)) {
    const [was, made] = [new Set(before.map(canonicalJson)), new Set(after.map(canonicalJson))];
    const kept = now.filter((v) => was.has(canonicalJson(v)) || !made.has(canonicalJson(v)));
    const have = new Set(kept.map(canonicalJson));
    // In the order it had: the first model of a list is the one in use.
    const old = before.filter((v) => have.has(canonicalJson(v)) || !made.has(canonicalJson(v)));
    return [...old, ...kept.filter((v) => !was.has(canonicalJson(v)))];
  }
  if (isFields(before) && isFields(after) && isFields(now)) {
    const out: Fields = {};
    for (const key of new Set([...Object.keys(now), ...Object.keys(before)])) {
      const value = withoutChange(before[key], after[key], now[key]);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
  return now;
}

const MODEL_FIELDS = ['models', 'currentModel', 'primaryModel', 'secondaryModel', 'modelsByWork'] as const;

/** The model fields made to agree with each other. A model someone else chose since stays allowed, also when this operation brought it. */
function withModelsThatFit(merged: AgentPolicy, now: AgentPolicy): AgentPolicy {
  const { models, currentModel, primaryModel, secondaryModel, modelsByWork, ...rest } = merged;
  const chosen = [currentModel, primaryModel, secondaryModel, ...Object.values(modelsByWork ?? {})];
  const allowed = [...new Set([...(models ?? []), ...(now.models ?? []).filter((m) => chosen.includes(m))])];
  // Never left without a model: then its models stay as they are now.
  if (!allowed.length) return { ...rest, ...Object.fromEntries(MODEL_FIELDS.filter((f) => now[f] !== undefined).map((f) => [f, now[f]])) } as AgentPolicy;
  const has = (m: string | null | undefined): m is string => typeof m === 'string' && allowed.includes(m);
  const next: AgentPolicy = { ...rest, models: allowed };
  const byWork = Object.fromEntries(Object.entries(modelsByWork ?? {}).filter(([, m]) => has(m)));
  if (Object.keys(byWork).length) next.modelsByWork = byWork;
  if (currentModel === null || primaryModel === null) {
    // Both are unset, or neither is.
    const one = has(currentModel) ? currentModel : has(primaryModel) ? primaryModel : null;
    next.currentModel = one;
    next.primaryModel = one;
    if (one === null) return next;
  } else {
    if (has(currentModel)) next.currentModel = currentModel;
    if (has(primaryModel)) next.primaryModel = primaryModel;
  }
  if (has(secondaryModel) && secondaryModel !== (next.primaryModel ?? allowed[0])) next.secondaryModel = secondaryModel;
  return next;
}

/** The policy without one step of the operation, and one the factory accepts: fields that belong together may have been changed by two. */
function takenBack(before: AgentPolicy, after: AgentPolicy, now: AgentPolicy): AgentPolicy {
  if (same(now, after)) return before;
  const merged = withoutChange(before, after, now) as AgentPolicy;
  const valid = (p: AgentPolicy) => validatePolicy(p).ok;
  if (valid(merged) || !valid(now)) return merged;
  const fitted = withModelsThatFit(merged, now);
  return valid(fitted) ? fitted : now;
}

/** The policy writes of one operation. */
export class PolicyChanges {
  private readonly made: Array<{ agentId: string; before: AgentPolicy; after: AgentPolicy }> = [];

  constructor(private readonly state: FactoryState) {}

  set(agentId: string, policy: AgentPolicy): void {
    const before = this.state.policies.get(agentId);
    this.state.policies.set(agentId, policy);
    this.made.push({ agentId, before, after: structuredClone(policy) });
  }

  undo(): void {
    for (const { agentId, before, after } of this.made.splice(0).reverse()) {
      if (this.state.policies.has(agentId)) this.state.policies.set(agentId, takenBack(before, after, this.state.policies.get(agentId)));
    }
  }
}

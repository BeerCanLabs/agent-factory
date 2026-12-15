/**
 * E5-S3 (#1162): the last result of each model probe, kept in the policy store under a reserved id per model
 * (`__model-probe__.<model>`). Reserved ids start `__`, so they are never agent policies and never pruned as orphans.
 *
 * The record holds the model, the time and the outcome (success flag and HTTP code). It never holds a prompt, a model
 * output or a secret. `recordModelProbe` is the only writer and is imported only by the `POST /api/v1/models/probe`
 * handler (models.manage); `readModelProbe` is the read helper for readiness and the guide (no live call).
 */
import type { PolicyStore, AgentPolicy } from '@beercanlabs/factory-gatekeeper/policy';

export type ModelProbeRecord = { model: string; at: string; ok: boolean; code: number };

const PREFIX = '__model-probe__.';

function keyOf(model: string): string {
  return `${PREFIX}${encodeURIComponent(model)}`;
}

type Stored = AgentPolicy & { modelProbe?: ModelProbeRecord };

/** Writer: only the probe route calls this. Stores model, time, success flag and code, nothing else. */
export function recordModelProbe(policies: PolicyStore, model: string, outcome: { ok: boolean; code: number }, now: Date = new Date()): ModelProbeRecord {
  const record: ModelProbeRecord = { model, at: now.toISOString(), ok: outcome.ok === true, code: Math.trunc(outcome.code) };
  const doc: Stored = { routes: [], modelProbe: record };
  policies.set(keyOf(model), doc);
  return record;
}

/** Reader: the last recorded probe for this model, or undefined when never probed. Makes no live call. */
export function readModelProbe(policies: PolicyStore, model: string): ModelProbeRecord | undefined {
  const key = keyOf(model);
  if (!policies.has(key)) return undefined;
  const rec = (policies.get(key) as Stored).modelProbe;
  return rec ? { ...rec } : undefined;
}

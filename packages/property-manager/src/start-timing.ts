/**
 * RT4: when each stage of a start happened. The stages come from three places: the run record (queued, accepted, ready),
 * the cloud's description of the task (image pull, container start), and the container itself (the shim, its memory, the
 * first model call), which reports them with its heartbeat.
 */
export const START_STAGES = ['queued', 'accepted', 'pullStarted', 'pullStopped', 'containerStarted', 'shimStarted', 'memoryLoaded', 'firstModelCall'] as const;
export type StartStage = (typeof START_STAGES)[number];
/** Each stage's time, ISO 8601. A stage nobody reported is absent. */
export type StartStages = Partial<Record<StartStage, string>>;

/** Kept for this many runs, until the run record holds them itself. */
const KEPT = 500;
const byOwner = new WeakMap<object, Map<string, StartStages>>();

const iso = (v: unknown): string | undefined => {
  // The AWS CLI answers epoch seconds, the SDK a date, a container ISO 8601.
  const ms = typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : typeof v === 'string' || v instanceof Date ? new Date(v).getTime() : NaN;
  return Number.isFinite(ms) && ms > 0 && ms < 8.64e15 ? new Date(ms).toISOString() : undefined;
};

/** Notes stages of a run's start. The first time given for a stage stays; anything that is not a stage or a time is ignored. */
export function noteStartStages(owner: object, runId: string, stages: unknown): void {
  if (!stages || typeof stages !== 'object') return;
  let runs = byOwner.get(owner);
  if (!runs) byOwner.set(owner, (runs = new Map()));
  const known = runs.get(runId) ?? {};
  for (const stage of START_STAGES) {
    const at = iso((stages as Record<string, unknown>)[stage]);
    if (at && !known[stage]) known[stage] = at;
  }
  if (!Object.keys(known).length) return;
  runs.set(runId, known);
  if (runs.size > KEPT) runs.delete(runs.keys().next().value as string);
}

export function startStages(owner: object, runId: string): StartStages {
  return { ...byOwner.get(owner)?.get(runId) };
}

/** Seconds from each reported stage to the next, in order. They add up to the time from the first to the last. */
export function stageSeconds(stages: StartStages): Array<{ stage: StartStage; seconds: number }> {
  const at = START_STAGES.flatMap((stage) => (stages[stage] ? [{ stage, ms: Date.parse(stages[stage]!) }] : [])).sort((a, b) => a.ms - b.ms);
  return at.slice(1).map((s, i) => ({ stage: s.stage, seconds: (s.ms - at[i].ms) / 1000 }));
}

/**
 * RT4: when each stage of a start happened. The stages come from three places: the Property Manager (asked for, accepted),
 * the cloud's description of the task (image pull, container start), and the container itself (its memory, the worker, the
 * first model call), which reports them with its heartbeat. The run record keeps every stage it knows (`RUN_STAGES`); the
 * image pull is kept beside it, in memory, until the record knows that too.
 */
import { RUN_STAGES, stampStage, type Run, type RunStage, type RunStages, type RunStore } from './runs.js';

export const START_STAGES = ['queued', 'launchRequested', 'launchAccepted', 'imagePullStarted', 'imagePulled', 'containerStarted', 'memoryReady', 'workerStarted', 'firstModelCall'] as const;
export type StartStage = (typeof START_STAGES)[number];
/** Each stage's time, ISO 8601. A stage nobody reported is absent. */
export type StartStages = Partial<Record<StartStage, string>>;
type Owner = { runs: RunStore };

/** Kept for this many runs. */
const KEPT = 500;
const beside = new WeakMap<Owner, Map<string, StartStages>>();
const onRecord = (stage: StartStage): stage is StartStage & RunStage => (RUN_STAGES as readonly string[]).includes(stage);

const iso = (v: unknown): string | undefined => {
  // The AWS CLI answers epoch seconds, the SDK a date, a container ISO 8601.
  const ms = typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : typeof v === 'string' || v instanceof Date ? new Date(v).getTime() : NaN;
  return Number.isFinite(ms) && ms > 0 && ms < 8.64e15 ? new Date(ms).toISOString() : undefined;
};

/** Notes stages of a run's start. The first time given for a stage stays; anything that is not a stage or a time is ignored. */
export function noteStartStages(owner: Owner, runId: string, stages: unknown): void {
  if (!stages || typeof stages !== 'object') return;
  const run = owner.runs.get(runId);
  if (!run) return;
  let recorded: RunStages | undefined = run.stages;
  let kept = beside.get(owner);
  if (!kept) beside.set(owner, (kept = new Map()));
  for (const stage of START_STAGES) {
    const at = stage === 'queued' ? undefined : iso((stages as Record<string, unknown>)[stage]);
    if (!at) continue;
    if (onRecord(stage)) recorded = stampStage(recorded, stage, at);
    else kept.set(runId, { [stage]: at, ...kept.get(runId) });
  }
  if (kept.size > KEPT) kept.delete(kept.keys().next().value as string);
  if (recorded !== run.stages) owner.runs.update(runId, { stages: recorded });
}

export function startStages(owner: Owner, run: Pick<Run, 'runId' | 'createdAt' | 'stages'>): StartStages {
  const known: StartStages = { ...beside.get(owner)?.get(run.runId), ...(run.stages as StartStages | undefined) };
  return { queued: run.createdAt, ...Object.fromEntries(START_STAGES.flatMap((s) => (known[s] ? [[s, known[s]]] : []))) };
}

/** Seconds from each reported stage to the next, in order. They add up to the time from the first to the last. */
export function stageSeconds(stages: StartStages): Array<{ stage: StartStage; seconds: number }> {
  const at = START_STAGES.flatMap((stage) => (stages[stage] ? [{ stage, ms: Date.parse(stages[stage]!) }] : [])).sort((a, b) => a.ms - b.ms);
  return at.slice(1).map((s, i) => ({ stage: s.stage, seconds: (s.ms - at[i].ms) / 1000 }));
}

// TOUR-2 (#1255): the tutorial reacts to real progress. No React, so every rule is testable.
// The done marks come from the readiness rows the readiness route already returns; nothing is recomputed here.
import { firstRunOptional, type FirstRunStepId } from '@beercanlabs/factory-contract/first-run-order';
import type { ScreenId } from '../components/Sidebar.js';
import { screenTitle } from '../copy/screen-names.js';

/** The slice of the readiness read this model needs. */
export interface ProgressRow {
  id: string;
  status: 'green' | 'amber' | 'red';
}

export interface FirstRunStep {
  id: string;
  title: string;
  /** What the avatar says for this step. */
  text: string;
  screen: ScreenId;
  /** Where to do it, in words. */
  where: string;
  /** The readiness rows that must all be green. A row the route does not report counts as not done. */
  rows: string[];
  /** GAP-408: optional steps stay listed and can still be done; they do not block finishing opening setup. */
  optional?: boolean;
}

/**
 * Dependency: the Agent Builder, channels, linked ids and hand-off rows (agent_builder, channels_configured, identity_linked,
 * handed_off) are not reported by the readiness route today; they depend on #1256. Until it lands those four steps stay
 * Left and the checklist stops at the Agent Builder step. That is deliberate, never a false "done".
 *
 * The shared first-run order: models, the Manager's model, the Agent Builder, channels, linked ids, hand-off.
 */
export const FIRST_RUN_STEPS: FirstRunStep[] = [
  { id: 'add-models', title: 'Add models', text: 'First, give the factory a model to think with. Add one and make it the default.', screen: 'models', where: screenTitle('models'), rows: ['default_model'] },
  { id: 'manager-model', title: 'Give the Manager a model', text: 'Now turn me on and give me that model, so I can help with the rest.', screen: 'guide', where: 'the setup guide', rows: ['factory_manager', 'model_route'] },
  { id: 'agent-builder', title: 'Add the Agent Builder', text: 'Next, add the Agent Builder. It builds new agents for you.', screen: 'guide', where: 'the setup guide', rows: ['agent_builder'] },
  { id: 'channels', title: 'Set up channels', text: 'Optional. People can chat in the console web interface. Connect a chat app (Slack, Discord or Buzz) later if you want one.', screen: 'channels', where: screenTitle('channels'), rows: ['channels_configured'], optional: true },
  { id: 'link-ids', title: 'Link chat accounts', text: 'Optional. If you set up a chat channel such as Slack, link each person\'s chat account to their sign-in here.', screen: 'profile', where: screenTitle('profile'), rows: ['identity_linked'], optional: true },
  { id: 'hand-off', title: 'Hand off to the Agent Builder', text: 'Last, hand off to the Agent Builder and build your first agent.', screen: 'workbench', where: screenTitle('workbench'), rows: ['handed_off'] },
];

/** Row ids are matched without regard to case, spaces or hyphens, so "channels configured" and channels_configured are one row. */
const norm = (id: string): string => id.toLowerCase().replace(/[\s-]+/g, '_');

/** The step ids that are done. No rows (not loaded, or the route failed) means none are: never a false "done". */
export function doneStepIds(rows: readonly ProgressRow[] | null | undefined, steps: readonly FirstRunStep[] = FIRST_RUN_STEPS): Set<string> {
  const done = new Set<string>();
  if (!rows) return done;
  const green = new Set(rows.filter((r) => r.status === 'green').map((r) => norm(r.id)));
  for (const s of steps) if (s.rows.length > 0 && s.rows.every((r) => green.has(norm(r)))) done.add(s.id);
  return done;
}

const OPTIONAL_TOUR_IDS = new Set(['channels', 'link-ids']);

const stepOptional = (s: { id: string; optional?: boolean }): boolean =>
  s.optional === true || OPTIONAL_TOUR_IDS.has(s.id) || (s.id !== 'hello' && firstRunOptional(s.id as FirstRunStepId));

/** Index of the first required step not done; `steps.length` when every required step is done. Optional channel steps are skipped. */
export function resumeIndex(done: ReadonlySet<string>, steps: readonly { id: string; optional?: boolean }[]): number {
  const i = steps.findIndex((s) => !done.has(s.id) && !stepOptional(s));
  return i === -1 ? steps.length : i;
}

export type ChecklistMark = 'done' | 'current' | 'left';
export interface ChecklistItem {
  id: string;
  title: string;
  mark: ChecklistMark;
}

/** Every step marked Done, Current (the first required not done) or Left, with the count and what remains. Optional channel steps stay listed and do not count as remaining required work. */
export function checklist(done: ReadonlySet<string>, steps: readonly { id: string; title: string; optional?: boolean }[], unknown = false): { items: ChecklistItem[]; count: string; remaining: string[] } {
  const current = resumeIndex(done, steps);
  const items = steps.map((s, k): ChecklistItem => ({ id: s.id, title: s.title, mark: unknown ? 'left' : done.has(s.id) ? 'done' : k === current ? 'current' : 'left' }));
  const required = steps.filter((s) => !stepOptional(s));
  const n = required.filter((s) => done.has(s.id)).length;
  return { items, count: `${n} of ${required.length} required done`, remaining: required.filter((s) => !done.has(s.id)).map((s) => s.title) };
}

export interface ProgressMove {
  /** True when a step turned done since the last look: the avatar celebrates. */
  celebrate: boolean;
  /** Where the tour should be now. */
  index: number;
}

/**
 * What a new readiness read does to the tour. The first read (`prev` null) resumes at the first step not done, with no
 * celebration. Later, a newly done step celebrates, and the tour advances only if it was the step being shown, so a
 * person who looked back at another step is not pulled away.
 */
export function onProgress(prev: ReadonlySet<string> | null, next: ReadonlySet<string>, index: number, steps: readonly { id: string }[], touched = false): ProgressMove {
  // A first read that lands after the admin already moved by hand does not pull them away.
  if (prev === null) return { celebrate: false, index: touched ? index : resumeIndex(next, steps) };
  const fresh = [...next].filter((id) => !prev.has(id));
  const showing = steps[index]?.id;
  return { celebrate: fresh.length > 0, index: showing !== undefined && fresh.includes(showing) ? resumeIndex(next, steps) : index };
}

/** Whether the Manager is admitted, from the same readiness rows. null when they are not known. */
export function managerAdmitted(rows: readonly ProgressRow[] | null | undefined): boolean | null {
  if (!rows) return null;
  return rows.some((r) => norm(r.id) === 'factory_manager' && r.status === 'green');
}

/** A Manager reply belongs on the step it was asked on; one that lands after the admin moved on is dropped. */
export function replyBelongsHere(askedAt: number, nowAt: number): boolean {
  return askedAt === nowAt;
}

/** Reads readiness now and then every intervalMs until the returned stop is called; a result that lands after stop is dropped. */
export function startReadinessPoll<R>(read: () => Promise<R>, intervalMs: number, on: { ok: (r: R) => void; fail: () => void }): () => void {
  let live = true;
  const tick = () => read().then((r) => { if (live) on.ok(r); }, () => { if (live) on.fail(); });
  void tick();
  const t = setInterval(tick, intervalMs);
  return () => {
    live = false;
    clearInterval(t);
  };
}

/** Sends one question and says whether the reply should be shown: it is dropped when the admin moved to another step meanwhile. */
export async function submitAsk<O>(ask: (q: string) => Promise<O>, question: string, askedAt: number, nowAt: () => number): Promise<{ show: boolean; reply: O }> {
  const reply = await ask(question);
  return { show: replyBelongsHere(askedAt, nowAt()), reply };
}

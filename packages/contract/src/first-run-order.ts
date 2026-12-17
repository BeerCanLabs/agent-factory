/**
 * ORDER (#1256): the one list of first-run steps. The Manager's soul, the first-run guide document, the console setup
 * guide, the tour and the readiness read all take their order and names from here, and one test pins them to it.
 * Dependency-free so the browser bundle can import it through the `./first-run-order` subpath.
 *
 * Channels come before linking because a person's channel id can only be linked to their factory id once an admin has
 * set up at least one channel to engage agents through; a new factory has none.
 */
export interface FirstRunStepDef {
  /** Stable id, used as the step key in the status read and the console. */
  id: string;
  /** The step name, shown everywhere. No colon or full stop: the soul and the guide put the explanation after it. */
  title: string;
  /** One sentence of why, in plain words. */
  why: string;
}

export const FIRST_RUN_ORDER = [
  { id: 'models', title: 'Add models', why: 'Add a model, make it the default and run its probe until it succeeds; nothing else works without one.' },
  { id: 'manager-model', title: 'Give the Factory Manager a model', why: 'The admin admits the Factory Manager once the default model has passed its probe, so it can answer.' },
  { id: 'agent-builder', title: 'Add the Agent Builder', why: 'Admit the Agent Builder so people have somewhere to be handed when they want a new agent.' },
  { id: 'channels', title: 'Set up channels', why: 'Set up at least one channel such as Slack or Discord to engage agents through; a new factory has none, and nobody can link an account until one exists.' },
  { id: 'link-ids', title: 'Link channel ids to factory ids', why: 'Link each person\'s id in those channels to their factory id so agents know who is talking.' },
  { id: 'hand-off', title: 'Hand off to the Agent Builder', why: 'Last, hand the admin to the Agent Builder to build the first agent.' },
] as const satisfies readonly FirstRunStepDef[];

export type FirstRunStepId = (typeof FIRST_RUN_ORDER)[number]['id'];
export const FIRST_RUN_IDS: readonly FirstRunStepId[] = FIRST_RUN_ORDER.map((s) => s.id);
export const firstRunTitle = (id: FirstRunStepId): string => FIRST_RUN_ORDER.find((s) => s.id === id)!.title;

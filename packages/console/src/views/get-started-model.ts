/**
 * Slice 4 (TSK-528, Dale's approved screen map, decision 3): the one Get started list. It is built from the shared first-run
 * order (what the factory reports done) plus the readiness checks that are not a step ("factory checks"). Every row that is
 * not done has a button to the screen that fixes it; a done row has a button too (change it, or chat with the agent it
 * turned on). No API path, issue number or office name is shown.
 */
import { FIRST_RUN_ORDER, type FirstRunStepId } from '@beercanlabs/factory-contract/first-run-order';
import type { ReadinessRead } from '../api/client.js';
import type { ScreenId } from '../components/Sidebar.js';
import type { ScreenTab } from '../copy/screen-routes.js';
import { FACTORY_MANAGER_ABOUT, FINLEY_ABOUT, agentDisplayName, agentState } from '../copy/plain-state.js';
import type { AgentState } from '../api/types.js';
import { ADMITTED_AGENT_ID } from '../api/client.js';
import { isDeployedState, type ModelStepState, type StaffPresence } from './setup-guide-model.js';
import { plainCause, plainCheckLabel } from './readiness-model.js';

/** Where a row's button goes: another screen (and tab or agent), or a step this page does in place. */
export type GetStartedTarget =
  | { kind: 'screen'; screen: ScreenId; tab?: ScreenTab; agentId?: string; /** GAP-458: open the Add an agent form on arrival. */ open?: 'add-agent' }
  | { kind: 'do'; step: GetStartedDo };

/**
 * GAP-440: what a row's button does on this page, without scrolling away: open the add-a-model window, run the test call,
 * turn staff on. GAP-444: `default-and-test` makes a listed model the default and runs its test call, for a factory that
 * has models but no default.
 */
export type GetStartedDo = 'connect-model' | 'default-and-test' | 'test-model' | 'admit-manager' | 'admit-builder' | 'admit-skill-builder' | 'admit-finley';

/**
 * GAP-449: the one set of setup step names. Get started, the docked tour, the greeting's walk and its offer all read
 * these, so no screen names a step differently. The factory's own first-run list keeps its ids and order; these are the
 * console's words for them, plus the console's own steps (the optional helpers, and deploying the first agent).
 */
export const SETUP_STEP_TITLES = {
  models: 'Connect an AI model',
  'manager-model': 'Turn on the Factory Manager',
  'agent-builder': 'Turn on the Agent Builder',
  'skill-builder': 'Turn on the Skill Builder',
  finley: `Turn on ${agentDisplayName({ id: 'finley', name: 'Chuck Finley' })}`,
  channels: 'Connect a chat app: Slack, Discord or Buzz',
  'link-ids': "Link people's chat accounts",
  'hand-off': 'Add your first agent',
  'deploy-agent': 'Deploy your first agent',
} as const;

export type SetupStepId = keyof typeof SETUP_STEP_TITLES;

/**
 * GAP-449: the required steps, fixed. They never change as setup goes on. The Agent Builder is optional from the start
 * (GAP-444: any agent counts, not only one the Agent Builder made), so adding an agent never changes what is required.
 */
export const SETUP_REQUIRED_IDS: readonly SetupStepId[] = ['models', 'manager-model', 'hand-off', 'deploy-agent'];

/** GAP-449: one sentence of why for each step, used by the greeting's walk. Plain words, no step numbers. */
const SETUP_STEP_WHY: Record<SetupStepId, string> = {
  models: 'Add a model for the factory, make it the default, and run a test call. Nothing else works without one.',
  'manager-model': 'The Factory Manager is the factory\'s built-in assistant. Turn it on once the model test passes, so it can answer in Chat.',
  'agent-builder': 'The Agent Builder interviews you and builds new agents. Turn it on so there is someone to build with.',
  'skill-builder': 'The Skill Builder turns a described task into a skill an agent can adopt.',
  finley: "He reads this factory's cloud bill and each agent's spend against its budget, and helps with budgets, budget approvers, and roles. He does not change a budget on his own.",
  channels: 'Optional. People can chat with agents in the console web interface. Connect a chat app (Slack, Discord or Buzz) later if you want one.',
  'link-ids': 'Optional. Needed only after a chat app is set up, so agents know who is talking there.',
  'hand-off': 'Build one with the Agent Builder, or add one yourself on the Agents page.',
  'deploy-agent': 'An added agent does nothing until it is deployed. Its page has the Deploy button.',
};

export interface GetStartedRow {
  id: string;
  title: string;
  done: boolean;
  optional: boolean;
  /** Shown before the title: "Optional", "Last", or "To fix" for a failing factory check (GAP-454). */
  lead?: 'Optional' | 'Last' | 'To fix';
  /** GAP-454: a failing factory check shown in the list with its own button; not a step, so it is not counted in "N of 4". */
  check?: true;
  /** GAP-440: the word a done row shows: "On" for staff turned on, "Done" for the rest. */
  doneLabel?: 'On' | 'Done';
  /** GAP-440: why the button cannot do its step yet (it is disabled). */
  waitFor?: string;
  /** GAP-444: one sentence of what the step's last try found ("Passed: test-small answered."), shown in the row. */
  note?: string;
  action: { label: string; target: GetStartedTarget };
  /** One sentence of why, for the greeting's walk. */
  why?: string;
  /** GAP-448: one line under the title saying what the step's subject is (the Factory Manager is an AI helper, not a person). */
  about?: string;
  /** GAP-449: the models the step lets the person choose from (cheapest first, with prices), and the one chosen. */
  choices?: ReadonlyArray<ModelChoice>;
  chosen?: string;
}

export const ALL_SET = 'All set. Your factory is ready.';

const chat = (agentId: string): GetStartedTarget => ({ kind: 'screen', screen: 'workbench', agentId });
const run = (step: GetStartedDo): GetStartedTarget => ({ kind: 'do', step });

function deployed(staff: ReadonlyArray<StaffPresence>, id: string): boolean {
  return staff.some((s) => (typeof s === 'string' ? s === id : s.id === id && isDeployedState(s.state)));
}

/** The house staff, by agent id. They are the factory's own, never "your first agent". */
const HOUSE_STAFF_IDS: ReadonlySet<string> = new Set([ADMITTED_AGENT_ID, 'agent-builder', 'skill-builder', 'personal-trainer', 'finley']);

/**
 * GAP-440: an agent someone built exists: not house staff, not one of the factory's own test fixtures, not retired.
 * The one place Get started asks "is there an agent"; its state comes from the shared `agentState` (GAP-439).
 */
export function builtAgentExists(staff: ReadonlyArray<StaffPresence>): boolean {
  return builtAgents(staff).length > 0;
}

/** GAP-449: the agents someone built (see builtAgentExists), in fleet order. */
export function builtAgents(staff: ReadonlyArray<StaffPresence>): StaffPresence[] {
  return staff.filter((a) => {
    if (typeof a === 'string') return !HOUSE_STAFF_IDS.has(a);
    if (HOUSE_STAFF_IDS.has(a.id) || a.fixture === true) return false;
    // GAP-439's one agent state says whether it is retiring; a stored RETIRED the console has no label for is retired too.
    return a.state === undefined || (agentState({ state: a.state as AgentState }) !== 'Retiring' && !a.state.startsWith('RETIRED'));
  });
}

/**
 * GAP-440: the one done map Get started, the pop-up and the docked tour all read. A step is done only from factory
 * state: the model test passed (the factory's read), the Factory Manager and the Agent Builder are deployed (on), and an
 * agent other than house staff exists. Unknown stays unknown.
 */
export function setupDone(done: Partial<Record<string, boolean>> | undefined | null, staff: ReadonlyArray<StaffPresence>): Record<string, boolean> | undefined {
  if (!done) return undefined;
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(done)) out[k] = v === true;
  out['manager-model'] = done['manager-model'] === true && deployed(staff, ADMITTED_AGENT_ID);
  out['agent-builder'] = done['agent-builder'] === true && deployed(staff, 'agent-builder');
  // GAP-444: any agent someone built completes the first-agent step, whether the Agent Builder made it or a person added it.
  out['hand-off'] = builtAgentExists(staff);
  // GAP-449: the first agent is deployed, so it can work.
  out['deploy-agent'] = builtAgents(staff).some((a) => typeof a !== 'string' && isDeployedState(a.state));
  return out;
}

/**
 * Model state the first row needs to pick its button (GAP-444): no model yet (open the add-a-model window), models but no
 * default (make one the default and test it, here), or a default (run the test call).
 */
export type GetStartedModel = 'no_model' | 'no_default' | 'has_default';

/** GAP-444: what the first row knows about models: the listed model it offers as the default, and the last test call. */
export interface GetStartedModelInfo {
  /** The model the row offers to make the default when there is none (GAP-449: the cheapest, or the one chosen). */
  candidate?: string | null;
  /** GAP-449: the factory's models the row lets the person choose from, cheapest first, with prices. */
  choices?: ReadonlyArray<ModelChoice>;
  /** The setup guide's model step state; its last test call becomes the row's note. */
  state?: ModelStepState;
}

type PricedModel = { name: string; scope?: string; price?: { inputPerMTok: number; outputPerMTok: number } };

/** GAP-449: one model the model step lets the person pick, with its price in plain words. */
export interface ModelChoice {
  name: string;
  /** "$0.15 in, $0.60 out per million tokens", or "No price set". */
  price: string;
}

/** GAP-449: a model's price, for sorting: input plus output per million tokens. A model with no price sorts last. */
function priceOf(m: PricedModel): number {
  const p = m.price;
  if (!p || !Number.isFinite(p.inputPerMTok) || !Number.isFinite(p.outputPerMTok)) return Number.POSITIVE_INFINITY;
  return p.inputPerMTok + p.outputPerMTok;
}

const dollars = (n: number): string => `$${n.toFixed(2)}`;

/** GAP-449: a model's price in plain words. */
export function priceText(m: PricedModel): string {
  return m.price && Number.isFinite(priceOf(m)) ? `${dollars(m.price.inputPerMTok)} in, ${dollars(m.price.outputPerMTok)} out per million tokens` : 'No price set';
}

/** GAP-449: the factory's own models (not a person's plan), cheapest first; equal prices keep the listed order. */
export function modelChoices(models: ReadonlyArray<PricedModel> | null | undefined): ModelChoice[] {
  return (models ?? [])
    .filter((m) => m.scope !== 'personal')
    .map((m, i) => ({ m, i }))
    .sort((a, b) => priceOf(a.m) - priceOf(b.m) || a.i - b.i)
    .map(({ m }) => ({ name: m.name, price: priceText(m) }));
}

/**
 * GAP-444: the factory's model, by name, that the row offers as the default: the factory's own, not a person's plan.
 * GAP-449: the cheapest by price, so the first test call costs the least.
 */
export function defaultCandidate(models: ReadonlyArray<PricedModel> | null | undefined): string | null {
  return modelChoices(models)[0]?.name ?? null;
}

/** GAP-444: the model state the row reads, from the default and the listed models. Unknown models count as none. */
export function modelKind(defaultModel: string | null | undefined, models: ReadonlyArray<unknown> | null | undefined): GetStartedModel {
  if (defaultModel) return 'has_default';
  return (models ?? []).length > 0 ? 'no_default' : 'no_model';
}

/** GAP-444: the row's sentence about the last test call of the default model, in plain words. */
export function modelNote(state: ModelStepState | undefined): string | undefined {
  if (!state) return undefined;
  const name = state.probe?.model;
  switch (state.status) {
    case 'passed':
      return `Passed: ${name} answered.`;
    case 'stale':
      return `Last passed more than 7 days ago: test ${name} again.`;
    case 'failed':
      return state.probe && Number.isFinite(state.probe.code) ? `Failed: ${name} did not answer (HTTP ${state.probe.code}). Check its provider on AI models, then test again.` : `Failed: the last test of ${name} cannot be read. Test again.`;
    default:
      return undefined;
  }
}

/** The setup steps, in the shared first-run order, with Chuck Finley after the Agent Builder. */
export function getStartedRows(rawDone: Partial<Record<string, boolean>> | undefined, staff: ReadonlyArray<StaffPresence> = [], model: GetStartedModel = 'no_model', info: GetStartedModelInfo = {}): GetStartedRow[] {
  const d = setupDone(rawDone, staff) ?? {};
  const anAgentExists = builtAgentExists(staff);
  const rows: GetStartedRow[] = [];
  for (const s of FIRST_RUN_ORDER) {
    const id = s.id as FirstRunStepId;
    const isDone = d[id] === true;
    // GAP-449: required means one thing, the fixed list (it matches the factory's own required steps).
    const optional = !SETUP_REQUIRED_IDS.includes(id);
    const base = { id, done: isDone, optional, ...(optional ? { lead: 'Optional' as const } : {}), ...(isDone ? { doneLabel: 'Done' as const } : {}) };
    switch (id) {
      case 'models': {
        // GAP-444: the button does the part that is missing. The add-a-model window opens only when no model exists.
        const note = modelNote(info.state);
        const setDefault = info.candidate ? `Use ${info.candidate} and test it` : 'Set a default and test it';
        const offerChoice = !isDone && model === 'no_default' && (info.choices?.length ?? 0) > 0;
        rows.push({
          ...base,
          ...(note ? { note } : {}),
          ...(offerChoice ? { choices: info.choices, chosen: info.candidate ?? undefined } : {}),
          title: SETUP_STEP_TITLES.models,
          why: SETUP_STEP_WHY.models,
          action: isDone
            ? { label: 'Change', target: { kind: 'screen', screen: 'models' } }
            : model === 'has_default'
              ? { label: 'Run a test call', target: run('test-model') }
              : model === 'no_default'
                ? { label: setDefault, target: run('default-and-test') }
                : { label: 'Connect a model', target: run('connect-model') },
        });
        break;
      }
      case 'manager-model':
        rows.push({
          ...base,
          ...(isDone ? { doneLabel: 'On' as const } : d.models === true ? {} : { waitFor: 'Needs a passing model test first.' }),
          title: SETUP_STEP_TITLES['manager-model'],
          why: SETUP_STEP_WHY['manager-model'],
          about: FACTORY_MANAGER_ABOUT,
          action: isDone ? { label: 'Chat', target: chat(ADMITTED_AGENT_ID) } : { label: 'Turn it on', target: run('admit-manager') },
        });
        break;
      case 'agent-builder': {
        // GAP-449: the Agent Builder is optional throughout, beside the Skill Builder (base carries Optional).
        rows.push({
          ...base,
          ...(isDone ? { doneLabel: 'On' as const } : d['manager-model'] === true ? {} : { waitFor: 'Turn on the Factory Manager first.' }),
          title: SETUP_STEP_TITLES['agent-builder'],
          why: SETUP_STEP_WHY['agent-builder'],
          action: isDone ? { label: 'Chat', target: chat('agent-builder') } : { label: 'Turn it on', target: run('admit-builder') },
        });
        // GAP-449: the other helpers are optional rows of the same list (they were a second list under it).
        const skillOn = deployed(staff, 'skill-builder');
        rows.push({ id: 'skill-builder', title: SETUP_STEP_TITLES['skill-builder'], done: skillOn, optional: true, lead: 'Optional', ...(skillOn ? { doneLabel: 'On' as const } : d['manager-model'] === true ? {} : { waitFor: 'Turn on the Factory Manager first.' }), why: SETUP_STEP_WHY['skill-builder'], action: skillOn ? { label: 'Chat', target: chat('skill-builder') } : { label: 'Turn it on', target: run('admit-skill-builder') } });
        const finleyOn = deployed(staff, 'finley');
        rows.push({ id: 'finley', title: SETUP_STEP_TITLES.finley, done: finleyOn, optional: true, lead: 'Optional', about: FINLEY_ABOUT, ...(finleyOn ? { doneLabel: 'On' as const } : {}), why: SETUP_STEP_WHY.finley, action: finleyOn ? { label: 'Chat', target: chat('finley') } : { label: 'Turn it on', target: run('admit-finley') } });
        break;
      }
      case 'channels':
        rows.push({ ...base, title: SETUP_STEP_TITLES.channels, why: SETUP_STEP_WHY.channels, action: { label: isDone ? 'Open chat apps' : 'Set up chat apps', target: { kind: 'screen', screen: 'channels' } } });
        break;
      case 'link-ids':
        rows.push({ ...base, title: SETUP_STEP_TITLES['link-ids'], why: SETUP_STEP_WHY['link-ids'], action: { label: 'Open Chat accounts', target: { kind: 'screen', screen: 'people', tab: 'chat-accounts' } } });
        break;
      case 'hand-off': {
        // GAP-444: any built agent counts, so the step is "Add your first agent". The Agent Builder is one way to do it;
        // the Agents page's Add an agent is the other, and it needs nothing turned on.
        const builderOn = deployed(staff, 'agent-builder');
        const agents: GetStartedTarget = { kind: 'screen', screen: 'fleet' };
        // GAP-458 (d5): "Add an agent" opens the form on Agents with the first click, not only the Agents page.
        const addAgent: GetStartedTarget = { kind: 'screen', screen: 'fleet', open: 'add-agent' };
        rows.push({
          ...base,
          title: SETUP_STEP_TITLES['hand-off'],
          why: SETUP_STEP_WHY['hand-off'],
          action: isDone ? { label: 'Open Agents', target: agents } : builderOn ? { label: 'Start', target: chat('agent-builder') } : { label: 'Add an agent', target: addAgent },
        });
        // GAP-449: deploying the first agent follows adding it, and is the last required step.
        const deployDone = d['deploy-agent'] === true;
        const first = builtAgents(staff)[0];
        const firstId = first === undefined ? undefined : typeof first === 'string' ? first : first.id;
        rows.push({
          id: 'deploy-agent',
          title: SETUP_STEP_TITLES['deploy-agent'],
          why: SETUP_STEP_WHY['deploy-agent'],
          done: deployDone,
          optional: false,
          lead: 'Last',
          ...(deployDone ? { doneLabel: 'Done' as const } : anAgentExists ? {} : { waitFor: 'Add your first agent first.' }),
          action: firstId ? { label: deployDone ? 'Open it' : 'Deploy it', target: chat(firstId) } : { label: 'Open Agents', target: agents },
        });
        break;
      }
    }
  }
  return rows;
}

/** "a, b and c". */
const listWords = (w: ReadonlyArray<string>): string => (w.length <= 1 ? w.join('') : `${w.slice(0, -1).join(', ')} and ${w[w.length - 1]}`);

/**
 * "3 of 5 required steps done. Left: ...", or the all-set line. GAP-449: "All set" only when every required step is done
 * and no factory check is failing; otherwise the line names what is left, steps and checks.
 */
export function getStartedProgress(rows: ReadonlyArray<GetStartedRow>, checks: ReadonlyArray<Pick<FactoryCheck, 'ok' | 'title'>> = []): { doneCount: number; total: number; allSet: boolean; text: string; left: string[] } {
  const required = rows.filter((r) => !r.optional && !r.check);
  const doneCount = required.filter((r) => r.done).length;
  const stepsLeft = required.filter((r) => !r.done).map((r) => r.title);
  const checksLeft = checks.filter((c) => !c.ok).map((c) => c.title);
  const left = [...stepsLeft, ...checksLeft];
  const allSet = left.length === 0;
  if (allSet) return { doneCount, total: required.length, allSet, left, text: ALL_SET };
  const steps = `${doneCount} of ${required.length} required steps done.`;
  const fix = checksLeft.length ? ` Still to fix: ${listWords(checksLeft)}.` : '';
  const todo = stepsLeft.length ? ` Left: ${listWords(stepsLeft)}.` : '';
  return { doneCount, total: required.length, allSet, left, text: `${steps}${todo}${fix}` };
}

export interface FactoryCheck {
  id: string;
  title: string;
  ok: boolean;
  /** One plain sentence of what is wrong, when it is not ok. */
  text?: string;
  action?: { label: string; target: GetStartedTarget };
}

/** Readiness rows that are already Get started steps, so they are not listed twice. */
const COVERED_BY_STEPS = new Set(['default_model', 'factory_manager', 'channels_configured', 'identity_linked']);

/** What each known check says when it fails, and where it is fixed. Its title is the readiness screen's (GAP-444). */
const CHECKS: Record<string, { text: string; action: { label: string; target: GetStartedTarget } }> = {
  sign_in_provider: {
    text: 'No sign-in method is live yet. One goes live after its test sign-in.',
    action: { label: 'Set up sign-in', target: { kind: 'screen', screen: 'security', tab: 'sign-in' } },
  },
  first_admin: {
    text: 'No active admin was found.',
    action: { label: 'Open People', target: { kind: 'screen', screen: 'people', tab: 'roles' } },
  },
  ledger_store: {
    text: 'The factory cannot read its activity log store.',
    action: { label: 'Open Problems', target: { kind: 'screen', screen: 'triage' } },
  },
};

/**
 * GAP-457 (#1417): why the default model's test call check fails, in plain words, from the factory's own reason
 * (`modelRouteRow` in packages/control-plane/src/readiness.ts), and the button that fixes it on this page.
 */
export function modelRouteCheck(detail: string): { text: string; action: { label: string; target: GetStartedTarget } } {
  const test = { label: 'Run a test call', target: run('test-model') };
  if (/no default model/.test(detail)) return { text: 'No default model is set, so there is nothing to test. Make a model the default on AI models.', action: { label: 'Open AI models', target: { kind: 'screen', screen: 'models' } } };
  const failedCode = detail.match(/failed \(HTTP (\d+)\)/);
  if (failedCode) return { text: `The last test call of the default model failed (HTTP ${failedCode[1]}). Check its provider on AI models, then run the test call again.`, action: test };
  if (/^stale/.test(detail)) return { text: 'The last test call that passed is more than 7 days old. Run it again.', action: test };
  return { text: 'The default model has not had a test call yet.', action: test };
}

/**
 * The factory checks under the fold: every readiness row that is not a step, never the server's fix text (it names API
 * paths). GAP-444: each title comes from the readiness screen's plain words (`plainCheckLabel`), so both screens say the
 * same thing and neither shows the factory's operator labels. Rows the factory does not check yet are listed as such,
 * without the issue that will add them.
 *
 * GAP-457 (#1417): every failing check says why in plain words, with its button. The default model's test call is the
 * model step itself, so while that step is not done the step's row names it (no second row for the same thing); once
 * the step is done a failing check is listed with its reason. `modelTest` is the guide's own read of the same test
 * record: when it is fresher and passed, a readiness read taken before the test does not list the check (round 4's
 * "This check does not pass yet." right under "Passed: test-small answered."). A check the console does not know says
 * the factory's reason in plain words and points to Problems.
 */
export function factoryChecks(read: ReadinessRead | null | undefined, opts: { modelStepDone?: boolean; modelTest?: ModelStepState['status'] } = {}): { checks: FactoryCheck[]; notChecked: string[] } {
  if (!read) return { checks: [], notChecked: [] };
  const checks = (read.rows ?? [])
    .filter((r) => !COVERED_BY_STEPS.has(r.id) && !(r.id === 'model_route' && opts.modelStepDone !== true))
    .map((r): FactoryCheck => {
      const ok = r.status === 'green' || (r.id === 'model_route' && opts.modelTest === 'passed');
      const title = plainCheckLabel(r.id, r.label);
      if (ok) return { id: r.id, title, ok };
      if (r.id === 'model_route') return { id: r.id, title, ok, ...modelRouteCheck(r.detail) };
      const known = CHECKS[r.id];
      if (known) return { id: r.id, title, ok, text: known.text, action: known.action };
      const cause = plainCause(r.detail ?? '').trim();
      const why = cause && cause !== 'ready' ? `The factory says: ${cause.replace(/\.$/, '')}.` : 'The factory gave no reason.';
      return { id: r.id, title, ok, text: `${why} Problems shows what to do.`, action: { label: 'Open Problems', target: { kind: 'screen', screen: 'triage' } } };
    });
  return { checks, notChecked: (read.notDelivered ?? []).map((n) => plainCheckLabel(n.id, n.label)) };
}

/**
 * GAP-454 (#1413): every failing check Get started names in its progress line is a row of the list, with its own button,
 * so its fix is where it is named and not only under Factory checks further down. Passing checks are not rows.
 */
export function failingCheckRows(checks: ReadonlyArray<FactoryCheck>): GetStartedRow[] {
  return checks
    .filter((c) => !c.ok)
    .map((c) => ({
      id: `fix-${c.id}`,
      title: c.title,
      done: false,
      optional: false,
      check: true as const,
      lead: 'To fix' as const,
      ...(c.text ? { note: c.text } : {}),
      action: c.action ?? { label: 'Open Problems', target: { kind: 'screen', screen: 'triage' } },
    }));
}

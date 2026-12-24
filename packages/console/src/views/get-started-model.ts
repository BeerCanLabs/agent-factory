/**
 * Slice 4 (TSK-528, Dale's approved screen map, decision 3): the one Get started list. It is built from the shared first-run
 * order (what the factory reports done) plus the readiness checks that are not a step ("factory checks"). Every row that is
 * not done has a button to the screen that fixes it; a done row has a button too (change it, or chat with the agent it
 * turned on). No API path, issue number or office name is shown.
 */
import { FIRST_RUN_ORDER, firstRunOptional, type FirstRunStepId } from '@beercanlabs/factory-contract/first-run-order';
import type { ReadinessRead } from '../api/client.js';
import type { ScreenId } from '../components/Sidebar.js';
import type { ScreenTab } from '../copy/screen-routes.js';
import { agentDisplayName, agentState } from '../copy/plain-state.js';
import type { AgentState } from '../api/types.js';
import { ADMITTED_AGENT_ID } from '../api/client.js';
import { isDeployedState, type StaffPresence } from './setup-guide-model.js';

/** Where a row's button goes: another screen (and tab or agent), or a step this page does in place. */
export type GetStartedTarget =
  | { kind: 'screen'; screen: ScreenId; tab?: ScreenTab; agentId?: string }
  | { kind: 'do'; step: GetStartedDo };

/** GAP-440: what a row's button does on this page, without scrolling away: open the add-a-model window, run the test call, turn staff on. */
export type GetStartedDo = 'connect-model' | 'test-model' | 'admit-manager' | 'admit-builder' | 'admit-finley';

export interface GetStartedRow {
  id: string;
  title: string;
  done: boolean;
  optional: boolean;
  /** Shown before the title: "Optional" or "Last". */
  lead?: 'Optional' | 'Last';
  /** GAP-440: the word a done row shows: "On" for staff turned on, "Done" for the rest. */
  doneLabel?: 'On' | 'Done';
  /** GAP-440: why the button cannot do its step yet (it is disabled). */
  waitFor?: string;
  action: { label: string; target: GetStartedTarget };
  /** One sentence of why, for the greeting's walk. */
  why?: string;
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
  return staff.some((a) => {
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
  out['hand-off'] = done['hand-off'] === true && builtAgentExists(staff);
  return out;
}

const FINLEY = agentDisplayName({ id: 'finley', name: 'Chuck Finley' });

/** Model state the first row needs to pick its button: add a model first, or run the test call. */
export type GetStartedModel = 'no_default' | 'has_default';

/** The setup steps, in the shared first-run order, with Chuck Finley after the Agent Builder. */
export function getStartedRows(rawDone: Partial<Record<string, boolean>> | undefined, staff: ReadonlyArray<StaffPresence> = [], model: GetStartedModel = 'no_default'): GetStartedRow[] {
  const d = setupDone(rawDone, staff) ?? {};
  const rows: GetStartedRow[] = [];
  for (const s of FIRST_RUN_ORDER) {
    const id = s.id as FirstRunStepId;
    const isDone = d[id] === true;
    const optional = firstRunOptional(id);
    const base = { id, done: isDone, optional, ...(optional ? { lead: 'Optional' as const } : {}), ...(isDone ? { doneLabel: 'Done' as const } : {}) };
    switch (id) {
      case 'models':
        rows.push({
          ...base,
          title: 'Connect an AI model',
          action: isDone
            ? { label: 'Change', target: { kind: 'screen', screen: 'models' } }
            : model === 'has_default' ? { label: 'Run a test call', target: run('test-model') } : { label: 'Connect a model', target: run('connect-model') },
        });
        break;
      case 'manager-model':
        rows.push({
          ...base,
          ...(isDone ? { doneLabel: 'On' as const } : d.models === true ? {} : { waitFor: 'Needs a passing model test first.' }),
          title: 'Turn on the Factory Manager',
          action: isDone ? { label: 'Chat', target: chat(ADMITTED_AGENT_ID) } : { label: 'Turn it on', target: run('admit-manager') },
        });
        break;
      case 'agent-builder': {
        rows.push({
          ...base,
          ...(isDone ? { doneLabel: 'On' as const } : d['manager-model'] === true ? {} : { waitFor: 'Turn on the Factory Manager first.' }),
          title: 'Turn on the Agent Builder',
          action: isDone ? { label: 'Chat', target: chat('agent-builder') } : { label: 'Turn it on', target: run('admit-builder') },
        });
        const finleyOn = deployed(staff, 'finley');
        rows.push({ id: 'finley', title: `Turn on ${FINLEY}`, done: finleyOn, optional: true, lead: 'Optional', ...(finleyOn ? { doneLabel: 'On' as const } : {}), why: "He reads this factory's cloud bill and each agent's spend against its budget, and helps with budgets, budget approvers, and roles. He does not change a budget on his own.", action: finleyOn ? { label: 'Chat', target: chat('finley') } : { label: 'Turn it on', target: run('admit-finley') } });
        break;
      }
      case 'channels':
        rows.push({ ...base, title: 'Connect Slack, Discord or Buzz', action: { label: isDone ? 'Open chat apps' : 'Set up chat apps', target: { kind: 'screen', screen: 'channels' } } });
        break;
      case 'link-ids':
        rows.push({ ...base, title: "Link people's chat accounts", action: { label: 'Open Chat accounts', target: { kind: 'screen', screen: 'people', tab: 'chat-accounts' } } });
        break;
      case 'hand-off': {
        const builderOn = deployed(staff, 'agent-builder');
        rows.push({
          ...base,
          lead: 'Last',
          ...(isDone || builderOn ? {} : { waitFor: 'Turn on the Agent Builder first.' }),
          title: 'Build your first agent with the Agent Builder',
          action: { label: isDone ? 'Build another' : 'Start', target: chat('agent-builder') },
        });
        break;
      }
    }
  }
  return rows;
}

/** "3 of 4 required steps done", or the all-set line. */
export function getStartedProgress(rows: ReadonlyArray<GetStartedRow>): { doneCount: number; total: number; allSet: boolean; text: string } {
  const required = rows.filter((r) => !r.optional);
  const doneCount = required.filter((r) => r.done).length;
  const allSet = doneCount === required.length;
  return { doneCount, total: required.length, allSet, text: allSet ? ALL_SET : `${doneCount} of ${required.length} required steps done` };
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

const CHECKS: Record<string, { title: string; text: string; action: { label: string; target: GetStartedTarget } }> = {
  sign_in_provider: {
    title: 'A sign-in method is set up',
    text: 'No sign-in method is live yet. One goes live after its test sign-in.',
    action: { label: 'Set up sign-in', target: { kind: 'screen', screen: 'security', tab: 'sign-in' } },
  },
  first_admin: {
    title: 'The factory has an admin',
    text: 'No active admin was found.',
    action: { label: 'Open People', target: { kind: 'screen', screen: 'people', tab: 'roles' } },
  },
  ledger_store: {
    title: 'The activity log can be read',
    text: 'The factory cannot read its activity log store.',
    action: { label: 'Open Problems', target: { kind: 'screen', screen: 'triage' } },
  },
};

/**
 * The factory checks under the fold: every readiness row that is not a step, worded here, never the server's fix text
 * (it names API paths). A row the console does not know keeps the server's label and points to Problems. Rows the
 * factory does not check yet are listed as such, without the issue that will add them.
 */
export function factoryChecks(read: ReadinessRead | null | undefined): { checks: FactoryCheck[]; notChecked: string[] } {
  if (!read) return { checks: [], notChecked: [] };
  const checks = read.rows
    .filter((r) => !COVERED_BY_STEPS.has(r.id))
    .map((r): FactoryCheck => {
      const known = CHECKS[r.id];
      const ok = r.status === 'green';
      if (known) return { id: r.id, title: known.title, ok, ...(ok ? {} : { text: known.text, action: known.action }) };
      return { id: r.id, title: r.label, ok, ...(ok ? {} : { text: 'This check does not pass yet.', action: { label: 'Open Problems', target: { kind: 'screen', screen: 'triage' } } }) };
    });
  return { checks, notChecked: read.notDelivered.map((n) => n.label) };
}

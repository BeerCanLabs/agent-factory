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
import { agentDisplayName } from '../copy/plain-state.js';
import { ADMITTED_AGENT_ID } from '../api/client.js';
import { isDeployedState, type StaffPresence } from './setup-guide-model.js';

/** Where a row's button goes: another screen (and tab or agent), or a step further down this page. */
export type GetStartedTarget =
  | { kind: 'screen'; screen: ScreenId; tab?: ScreenTab; agentId?: string }
  | { kind: 'step'; step: string };

export interface GetStartedRow {
  id: string;
  title: string;
  done: boolean;
  optional: boolean;
  /** Shown before the title: "Optional" or "Last". */
  lead?: 'Optional' | 'Last';
  action: { label: string; target: GetStartedTarget };
  /** One sentence of why, for the greeting's walk. */
  why?: string;
}

export const ALL_SET = 'All set. Your factory is ready.';

const chat = (agentId: string): GetStartedTarget => ({ kind: 'screen', screen: 'workbench', agentId });
const step = (id: string): GetStartedTarget => ({ kind: 'step', step: id });

function deployed(staff: ReadonlyArray<StaffPresence>, id: string): boolean {
  return staff.some((s) => (typeof s === 'string' ? s === id : s.id === id && isDeployedState(s.state)));
}

const FINLEY = agentDisplayName({ id: 'finley', name: 'Chuck Finley' });

/** The setup steps, in the shared first-run order, with Chuck Finley after the Agent Builder. */
export function getStartedRows(done: Partial<Record<string, boolean>> | undefined, staff: ReadonlyArray<StaffPresence> = []): GetStartedRow[] {
  const d = done ?? {};
  const rows: GetStartedRow[] = [];
  for (const s of FIRST_RUN_ORDER) {
    const id = s.id as FirstRunStepId;
    const isDone = d[id] === true;
    const optional = firstRunOptional(id);
    const base = { id, done: isDone, optional, ...(optional ? { lead: 'Optional' as const } : {}) };
    switch (id) {
      case 'models':
        rows.push({ ...base, title: 'Connect an AI model', action: isDone ? { label: 'Change', target: { kind: 'screen', screen: 'models' } } : { label: 'Connect a model', target: step(id) } });
        break;
      case 'manager-model':
        rows.push({ ...base, title: 'Turn on the Factory Manager', action: isDone ? { label: 'Chat', target: chat(ADMITTED_AGENT_ID) } : { label: 'Turn it on', target: step(id) } });
        break;
      case 'agent-builder': {
        rows.push({ ...base, title: 'Turn on the Agent Builder', action: isDone ? { label: 'Chat', target: chat('agent-builder') } : { label: 'Turn it on', target: step(id) } });
        const finleyOn = deployed(staff, 'finley');
        rows.push({ id: 'finley', title: `Turn on ${FINLEY}`, done: finleyOn, optional: true, lead: 'Optional', why: "He reads this factory's cloud bill and each agent's spend against its budget, and helps with budgets, budget approvers, and roles. He does not change a budget on his own.", action: finleyOn ? { label: 'Chat', target: chat('finley') } : { label: 'Turn it on', target: step('finley') } });
        break;
      }
      case 'channels':
        rows.push({ ...base, title: 'Connect Slack, Discord or Buzz', action: { label: isDone ? 'Open chat apps' : 'Set up chat apps', target: { kind: 'screen', screen: 'channels' } } });
        break;
      case 'link-ids':
        rows.push({ ...base, title: "Link people's chat accounts", action: { label: 'Open Chat accounts', target: { kind: 'screen', screen: 'people', tab: 'chat-accounts' } } });
        break;
      case 'hand-off':
        rows.push({
          ...base,
          lead: 'Last',
          title: 'Build your first agent with the Agent Builder',
          action: deployed(staff, 'agent-builder') ? { label: isDone ? 'Build another' : 'Start', target: chat('agent-builder') } : { label: 'Start', target: step('agent-builder') },
        });
        break;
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

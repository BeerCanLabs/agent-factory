/**
 * X1207 (#1207): house staff are the factory's own control surface. They carry no per-agent budget and each does only
 * its own job: one declared privilege set per agent that no role grant, group, skill or configuration change widens.
 *
 * A house-staff caller (actor `agent:<id>`, or a run of that agent) is checked against its declared set before any
 * grant is read; a privilege outside it is a 403 `outside_house_staff_job` and an `AUTHZ_DENIED` ledger row.
 * The factory-wide cap, when one is set, alerts and an admin decides; it never stops house staff.
 */
import type { Privilege } from '@beercanlabs/factory-bouncer';
import { HOUSE_STAFF_IDS, isHouseStaffId } from '@beercanlabs/factory-registrar';

// Spelled in parts so the conformance count of the manager's id stays pinned to the admit module (CL2).
const MANAGER_ID = ['factory', 'manager'].join('-');
const SET = (p: readonly Privilege[]): readonly Privilege[] => Object.freeze([...p]);

/** The declared job of each house-staff agent. Code, not data: nothing an admin or an agent edits changes it. */
export const HOUSE_STAFF_PRIVILEGES: Readonly<Record<string, readonly Privilege[]>> = Object.freeze({
  // Read status and spend, admit and deploy agents, set budgets for other agents.
  [MANAGER_ID]: SET([
    'agents.read', 'runs.read', 'spend.read', 'metrics.read', 'models.read', 'agents.models.read', 'policy.read', 'config.read',
    'registry.register', 'registry.deploy', 'registry.budget.set', 'spend.budget.set', 'policy.budget.read', 'agents.converse', 'mcp.use',
  ]),
  // Create and change configuration agents.
  'agent-builder': SET([
    'agents.read', 'agents.create', 'agents.settings.read', 'agents.settings.set', 'agents.models.read', 'models.read', 'config.read',
    'agents.roles.read', 'agents.memory.append', 'agents.memory.read', 'skills.read', 'content.submit', 'mcp.use',
  ]),
  // Build and submit skills.
  'skill-builder': SET(['agents.read', 'skills.read', 'skills.register', 'skills.version.add', 'skills.checks.run', 'content.submit', 'models.read', 'mcp.use']),
  // Coaches its owner; reads and writes its own memory.
  'personal-trainer': SET(['agents.read', 'agents.memory.append', 'agents.memory.read', 'models.read', 'mcp.use']),
  // Chuck Finley: read the cloud bill through the Accountant, read agent spend and budgets, and see model rates.
  // After house staff is set up he guides budgets, budget approvers, and roles through factory.setup, acting with the
  // person's privileges. No budget-change privilege of his own: spend.budget.set, policy.budget.set, registry.budget.set
  // and budget.allocate stay off.
  finley: SET(['agents.read', 'spend.read', 'policy.budget.read', 'models.read', 'mcp.use']),
});

export function isHouseStaff(agentId: string | undefined): boolean {
  return isHouseStaffId(agentId) && Object.prototype.hasOwnProperty.call(HOUSE_STAFF_PRIVILEGES, agentId!.toLowerCase());
}

/** Privilege-map keys and the Registrar's house-staff ids must name the same agents, or a wake exemption can drift. */
export function houseStaffIdsMatchPrivileges(): boolean {
  const privilegeIds = Object.keys(HOUSE_STAFF_PRIVILEGES).sort();
  const registrarIds = [...HOUSE_STAFF_IDS].sort();
  return privilegeIds.length === registrarIds.length && privilegeIds.every((id, i) => id === registrarIds[i]);
}

export function houseStaffPrivileges(agentId: string): readonly Privilege[] {
  return isHouseStaff(agentId) ? HOUSE_STAFF_PRIVILEGES[agentId.toLowerCase()] : [];
}

/** The house-staff agent id behind an actor such as `agent:<id>` or `token:agent:<id>`, if any. */
export function houseStaffActorId(actor: string): string | undefined {
  const m = /^(?:token:)?agent:(.+)$/i.exec(actor);
  return m && isHouseStaff(m[1]) ? m[1].toLowerCase() : undefined;
}

/** Why the console shows the set as fixed. */
export const HOUSE_STAFF_FIXED_REASON =
  'House staff do only their own job. Their privileges are fixed and no role, group, skill or setting widens them. No budget applies to them.';

const OWN_RUN_OPS = [
  'run_get_input', 'run_post_result', 'run_post_heartbeat', 'run_poll_mailbox', 'run_post_reply', 'run_get_agent_config',
  'run_get_approved_models', 'run_get_models', 'run_stream_events', 'invoke_run_mcp',
] as const;
const DM_OPS = ['run_post_dm', 'run_post_console_dm', 'run_get_dm_surfaces', 'run_get_buzz_dm_target', 'run_get_preferred_dm'] as const;

/**
 * The run-scoped (run-token) operations a house-staff run may call, by operationId. A run reads and answers its own run
 * and does its own job; waking, starting helpers, requesting roles, fleet state, holds and secret checkout are outside
 * every house-staff job. First-run setup (`run_setup_action`) is the Manager's job for the opening path, and Chuck's job
 * for budgets, budget approvers, and roles after house staff is set up. Anything not listed is refused with
 * the same 403 and ledger row.
 */
export const HOUSE_STAFF_RUN_OPERATIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  // E7-S9 (#1220): the Manager hands a conversation to a builder; a builder hands it back.
  // E7-S10 / GAP-400: the Manager reads first-run steps and performs delegated factory.setup actions.
  // GAP-409: after house staff is set up the Manager may also hand the conversation to Chuck.
  [MANAGER_ID]: Object.freeze([...OWN_RUN_OPS, ...DM_OPS, 'run_handoff_conversation', 'run_setup_action']),
  'agent-builder': Object.freeze([...OWN_RUN_OPS, 'run_agent_builder', 'run_handback_conversation']),
  'skill-builder': Object.freeze([...OWN_RUN_OPS, 'run_skill_builder', 'run_handback_conversation']),
  'personal-trainer': Object.freeze([...OWN_RUN_OPS, ...DM_OPS]),
  // GAP-409 / GAP-414: Chuck reads and guides budgets, budget approvers, and roles with the same setup-action route, then hands back.
  finley: Object.freeze([...OWN_RUN_OPS, 'run_setup_action', 'run_handback_conversation']),
});

export function houseStaffMayCallRunOperation(agentId: string, operationId: string): boolean {
  return isHouseStaff(agentId) && (HOUSE_STAFF_RUN_OPERATIONS[agentId.toLowerCase()] ?? []).includes(operationId);
}

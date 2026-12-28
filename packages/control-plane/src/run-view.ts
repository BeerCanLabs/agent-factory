/**
 * §6.6 AM5, §6.3.1 E9 (GAP-521): what a person sees of a run, a schedule or a held message.
 *
 * What was said to an agent, what it answered, its logs, its schedule prompts and its held messages belong to the
 * person who asked, the agent's owners, those who may decide the approval, and holders of `conversations.read-others`.
 * Everyone else with the read privilege sees metadata. Every route and MCP tool that shows one of these uses this file.
 */
import { authorize, type Approval } from '@beercanlabs/factory-bouncer';
import type { Principal } from '@beercanlabs/factory-auth';
import type { Run } from '@beercanlabs/factory-property-manager';
import type { ScheduledAction, ScheduleRequester } from '@beercanlabs/factory-timekeeper';
import { effectiveGrantsForActor, mayDecide, type FactoryState } from './app.js';
import { accountableLeadOf, explicitOwnerOf, ownersOf } from './config-store.js';
import { consoleAliasesFor, consoleReaderAliases } from './console-dm.js';
import { houseStaffActorId, houseStaffPrivileges } from './house-staff.js';
import { requesterOfRun } from './schedules.js';

/** Fields the control plane keeps on a stored run and never shows. */
export type StoredRun = Run & {
  /** GAP-520: the `Idempotency-Key` its result was posted with. */
  resultKey?: string;
  /** GAP-521: a second person's message was handled in this run, so no single person's reading covers all of it. */
  sharedByPeople?: boolean;
};

/** A run as its own agent, its owner or its asker sees it: everything but the control plane's own fields. */
export function shownRun(run: Run): Run {
  const { resultKey: _key, wakeKey: _wake, sharedByPeople: _shared, ...shown } = run as StoredRun;
  return shown;
}

/** An allowlist, so a field added to a run later is not shown until someone decides it is metadata. */
const RUN_METADATA = [
  'runId', 'agentId', 'state', 'actor', 'trigger', 'createdAt', 'updatedAt', 'startedAt', 'readyAt', 'lastHeartbeatAt',
  'model', 'exitCode', 'missing', 'rssMb', 'parentRunId', 'parentAgentId',
] as const satisfies readonly (keyof Run)[];

export type RunMetadata = Pick<Run, (typeof RUN_METADATA)[number]> & { error?: string; contentHidden: true };

/** Why the factory itself ended a run. Any other error text came from the agent and may repeat what it was told. */
const FACTORY_ERROR = /^(?:exit -?\d+$|[A-Z][A-Z_]{2,40}$|start failed: |start abandoned: |task lost: |activation check never started: )/;

function runMetadata(run: Run): RunMetadata {
  return { ...Object.fromEntries(RUN_METADATA.filter((k) => run[k] !== undefined).map((k) => [k, run[k]])), ...(run.error && FACTORY_ERROR.test(run.error) ? { error: run.error } : {}), contentHidden: true } as RunMetadata;
}

/** The names one requester is known by: a channel identity is also the person it is linked to. */
function namesOf(state: FactoryState, requester: ScheduleRequester | undefined): string[] {
  if (!requester || requester.kind === 'system') return [];
  if (requester.kind === 'principal') return [requester.actor];
  const linked = state.identityLinks?.resolveLink(requester.provider, requester.id)?.actor;
  return [...(linked ? [linked] : []), `${requester.provider}:${requester.id}`];
}

/** Who asked for a run. A helper run was asked for by whoever asked for its parent. Empty when no person did. */
function askersOf(state: FactoryState, run: Run): string[] {
  let top = run;
  for (let hops = 0; top.parentRunId && hops < 8; hops++) {
    const parent = state.runs.get(top.parentRunId);
    if (!parent) break;
    top = parent;
  }
  const requester = requesterOfRun(state, top);
  const names = namesOf(state, requester);
  // The verified caller is the same person, in the form their sign-in was recorded; not so once others joined the run.
  if (requester?.kind === 'principal' && top.caller?.actor && !isShared(state, run)) names.push(top.caller.actor);
  return names;
}

function isShared(state: FactoryState, run: Run): boolean {
  if ((run as StoredRun).sharedByPeople) return true;
  const parent = run.parentRunId ? state.runs.get(run.parentRunId) : undefined;
  return Boolean((parent as StoredRun | undefined)?.sharedByPeople);
}

/** True when `sender` is not the person this run was started for. */
export function isAnotherPerson(state: FactoryState, run: Run, sender: ScheduleRequester): boolean {
  const known = new Set(askersOf(state, run).flatMap((a) => [...consoleAliasesFor(a, state.principals)]).map((a) => a.toLowerCase()));
  return !namesOf(state, sender).some((n) => [...consoleAliasesFor(n, state.principals)].some((a) => known.has(a.toLowerCase())));
}

type Reader = { is(names: readonly (string | undefined)[]): boolean; owns(agentId: string): boolean; readsOthers(agentId: string): boolean };

function readerOf(state: FactoryState, principal: Principal): Reader {
  const aliases = new Set([...consoleReaderAliases(state, principal)].map((a) => a.toLowerCase()));
  const is = (names: readonly (string | undefined)[]) => names.some((n) => n !== undefined && aliases.has(n.toLowerCase()));
  const house = houseStaffActorId(principal.actor);
  return {
    is,
    owns: (agentId) => is([...ownersOf(state, agentId), accountableLeadOf(state, agentId), explicitOwnerOf(state, agentId)]),
    readsOthers: (agentId) => {
      if (house && !houseStaffPrivileges(house).includes('conversations.read-others')) return false;
      const granted = effectiveGrantsForActor(state, principal.actor);
      if (!granted.ok) return false;
      return authorize({ principal, privilege: 'conversations.read-others', resource: { agentId, ...(granted.grants ? { grants: granted.grants } : {}) } }).allowed;
    },
  };
}

/** Why a reader may see a run's content: it is theirs, they own the agent, or they may read other people's. */
type RunAccess = { as: 'asker' | 'owner' | 'reader'; askers: string[]; /** Someone other than the agent itself speaks in it. */ hasPeople: boolean };

function runAccess(state: FactoryState, principal: Principal, run: Run): RunAccess | undefined {
  const reader = readerOf(state, principal);
  const askers = askersOf(state, run);
  const shared = isShared(state, run);
  const about = { askers, hasPeople: askers.length > 0 || shared };
  if (reader.is(askers) && !shared) return { as: 'asker', ...about };
  if (reader.owns(run.agentId)) return { as: 'owner', ...about };
  if (reader.readsOthers(run.agentId)) return { as: 'reader', ...about };
  return undefined;
}

/** A run in a list or in the answer to a change: content only when it is the reader's own, or no person speaks in it. */
export function listedRun(state: FactoryState, principal: Principal, run: Run): Run | RunMetadata {
  const access = runAccess(state, principal, run);
  return access && (access.as === 'asker' || !access.hasPeople) ? shownRun(run) : runMetadata(run);
}

/**
 * Opening one run (or its logs). True when the reader may see its content; reading what another person said is written
 * to the ledger before anything is shown.
 */
export function openRunContent(state: FactoryState, principal: Principal, run: Run): boolean {
  const access = runAccess(state, principal, run);
  if (!access) return false;
  if (access.as === 'reader' || (access.as === 'owner' && access.hasPeople)) {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: run.agentId,
      runId: run.runId,
      type: 'action',
      action: access.as === 'reader' ? 'CONVERSATION_READ_BY_ADMIN' : 'CONVERSATION_READ_BY_OWNER',
      actor: principal.actor,
      ...(access.askers[0] ? { subject: access.askers[0] } : {}),
    });
  }
  return true;
}

export function openedRun(state: FactoryState, principal: Principal, run: Run): Run | RunMetadata {
  return openRunContent(state, principal, run) ? shownRun(run) : runMetadata(run);
}

/** Whether a list may show a run's error text (e.g. as an incident's message). */
export function mayListRunError(state: FactoryState, principal: Principal, run: Run): boolean {
  return listedRun(state, principal, run).error === run.error;
}

/** A schedule: its prompt is what someone asked the agent to do. */
export function scheduleView<T extends ScheduledAction>(state: FactoryState, principal: Principal, schedule: T): T | (Omit<T, 'prompt' | 'requestedBy'> & { contentHidden: true }) {
  const reader = readerOf(state, principal);
  if (reader.is(namesOf(state, schedule.requestedBy)) || reader.owns(schedule.agentId) || reader.readsOthers(schedule.agentId)) return schedule;
  const { prompt: _prompt, requestedBy: _by, ...rest } = schedule;
  return { ...rest, contentHidden: true };
}

/** A held message (E9): exactly what would be sent, and what the approver wrote back. */
export function heldApprovalView(state: FactoryState, principal: Principal, approval: Approval): Approval | (Omit<Approval, 'request' | 'notes'> & { contentHidden: true }) {
  if (approval.kind !== 'held' || mayDecide(state, principal, approval.approvalId).ok) return approval;
  const reader = readerOf(state, principal);
  const run = state.runs.get(approval.runId);
  if ((run && !isShared(state, run) && reader.is(askersOf(state, run))) || reader.owns(approval.agentId) || reader.readsOthers(approval.agentId)) return approval;
  const { request: _request, notes: _notes, ...rest } = approval;
  return { ...rest, contentHidden: true };
}

/**
 * §6.20 AS7 (GAP-571): an admin approves once what an add-on may set up, and the add-on then adds each product itself.
 *
 *   GET    /api/v1/addons/:name/setup-approval   What is approved and every team the add-on added (admin)
 *   PUT    /api/v1/addons/:name/setup-approval   Approve (admin): { teamPrefix, newTeamsPerDay?, agents: [{ agent, serveTeams, workflows, hookTeams?, workspace? }] }
 *   DELETE /api/v1/addons/:name/setup-approval   Withdraw (admin). What was added stays
 *   POST   /api/v1/addons/:name/setup-approval/resume   Let it add new teams again after it was paused (admin)
 *   GET    /api/v1/addons/:name/teams            What is approved, and the teams this person may change
 *   PUT    /api/v1/addons/:name/teams/:teamId    Add or change one team: { name, members, repositories }
 *   DELETE /api/v1/addons/:name/teams/:teamId    Remove a team the add-on added, with the entries it added for it
 *
 * The last three take only a person's access token issued to this add-on's own sign-in client (AS5). That token proves who
 * the person is and which client they signed in with, not that the add-on's server sent the request: the person could
 * send it by hand. So the factory limits by itself what one person can do: only within the approval, and only to teams
 * they added, belong to, or manage as an admin.
 *
 * Every check is made again, and every record and policy written, without a pause in between, so two requests at the
 * same time keep each other's entries.
 */
import type http from 'node:http';
import { join } from 'node:path';
import { addonOAuthClientId, addonSetupApproval, agentTeamsIssue, ciJobsIssue, MAX_AGENT_TEAMS, MAX_CI_JOBS, isCiRepository, isTeamId, teamFields, type AddonSetupApproval, type CiJob, type Team, type WorkspaceSetting } from '@beercanlabs/factory-contract';
import { authorize } from '@beercanlabs/factory-bouncer';
import { payloadHash, StateDir } from '@beercanlabs/factory-ledger';
import { isHouseStaffId, SYSTEM_SERVICE_IDS, TeamStoreError } from '@beercanlabs/factory-registrar';
import type { AgentPolicy } from '@beercanlabs/factory-gatekeeper/policy';
import { authorizationGrantsFor, identify, json, readJson, requirePrivilege, type FactoryState } from './app.js';
import { addonsOf } from './addons.js';
import { authMethodOf, requestAccessJwt } from './auth-method.js';
import { recordConfig } from './config-store.js';
import { repositoryChecker } from './github-repo-check.js';
import { isAmong, mayActFor, teamsServedBy, type TeamChoice } from './teams.js';
import { webhookSecretOf } from './webhook-triggers.js';
import { agentsByTeam, agentsServing } from './team-routes.js';

type AgentJob = CiJob & { agent: string };
/** A repository approved for an agent's workspace, on jobs for the team. */
type AgentWorkspace = { agent: string; repository: string };
/** One team the add-on added. `agents` and `jobs` are only the entries it added itself, so only those are ever removed. */
type SetupTeam = {
  id: string;
  createdBy: string;
  createdAt: string;
  repositories: string[];
  agents: string[];
  jobs: AgentJob[];
  /** Kept here alone, never in a policy, so no save of a policy can lose it. */
  workspaces?: AgentWorkspace[];
  /** Agents whose signed webhook may name this team, although the approval says so no more. */
  hookAgents?: string[];
  /** The person who added it has been in it. Since then only who is in it counts, so taking that person off ends what they may do. */
  creatorJoined?: true;
  /** Being made: its row in the ledger may still be missing. */
  creating?: true;
};
type SetupRecord = {
  addon: string;
  approval?: AddonSetupApproval & { approvedBy: string; approvedAt: string };
  teams: SetupTeam[];
  /** Every agent an approval of this add-on ever named, also after it was withdrawn. */
  agentsNamed?: string[];
  /** When it added each new team of the last 24 hours. A removed team stays in it. */
  newTeams?: string[];
  /** The circuit breaker is tripped since then; only an admin takes this away. */
  pausedSince?: string;
};

const APPROVAL_PATH = /^\/api\/v1\/addons\/([a-z0-9-]{1,64})\/setup-approval$/;
const RESUME_PATH = /^\/api\/v1\/addons\/([a-z0-9-]{1,64})\/setup-approval\/resume$/;
const TEAMS_PATH = /^\/api\/v1\/addons\/([a-z0-9-]{1,64})\/teams$/;
const TEAM_PATH = /^\/api\/v1\/addons\/([a-z0-9-]{1,64})\/teams\/([a-z0-9-]{1,64})$/;
const MAX_REPOSITORIES = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * A policy is not filled beyond this. A request body may have 256 KB, so an admin can still send the whole policy back,
 * with a revision, some spacing and entries of their own. 500 products with two CI jobs each are about 90 KB.
 */
const MAX_POLICY_BYTES = 200 * 1024;
/** Whom an add-on may put in a team: people. A service, an agent or a token is an admin's to add. */
const PEOPLE = /^(user|group):/;

type Store = { records: Map<string, SetupRecord>; files?: StateDir<SetupRecord> };
const stores = new WeakMap<FactoryState, Store>();

/** The records, one file per add-on beside the add-on's own (R2). */
function storeOf(state: FactoryState): Store {
  const have = stores.get(state);
  if (have) return have;
  const files = state.addonsDir
    ? new StateDir<SetupRecord>(join(state.addonsDir, 'setup'), {
        parse: (raw, name) => {
          const r = raw as SetupRecord | null;
          if (!r || r.addon !== name || !Array.isArray(r.teams)) throw new Error('not an add-on setup record');
          if (r.approval) {
            const { approvedBy: _by, approvedAt: _at, ...approval } = r.approval;
            const checked = addonSetupApproval(approval);
            if (!checked.ok) throw new Error(checked.message);
          }
          return r;
        },
      })
    : undefined;
  const store: Store = { records: files?.load() ?? new Map(), ...(files ? { files } : {}) };
  for (const [addon, record] of store.records) {
    let r = record;
    // A crash may lie between a policy and the record, so an entry that is not in the policy is nobody's. Sent again, it is added and recorded again.
    for (const agent of claimedAgents(r)) if (state.policies.has(agent) && !state.policies.isDamaged(agent)) r = withoutClaims(r, agent, entriesOf(agent, state.policies.get(agent)));
    store.records.set(addon, r);
  }
  stores.set(state, store);
  return store;
}

const claimedAgents = (r: SetupRecord): Set<string> => new Set(r.teams.flatMap((t) => [...t.agents, ...t.jobs.map((j) => j.agent), ...(t.workspaces ?? []).map((w) => w.agent), ...(t.hookAgents ?? [])]));

/** What one agent's policy holds of what an add-on can add: its teams, and its CI jobs by key. */
const entriesOf = (agent: string, policy: AgentPolicy) => ({ teams: new Set(policy.teams ?? []), jobs: new Set((policy.ciJobs ?? []).map((j) => jobKey({ ...j, agent }))) });
type Entries = ReturnType<typeof entriesOf>;

/** The record without the claims on this agent's policy that `there` does not hold; the same object when nothing goes. */
function withoutClaims(record: SetupRecord, agent: string, there: Entries): SetupRecord {
  let changed = false;
  const teams = record.teams.map((t) => {
    const agents = t.agents.filter((a) => a !== agent || there.teams.has(t.id));
    const jobs = t.jobs.filter((j) => j.agent !== agent || there.jobs.has(jobKey(j)));
    // An agent that serves the team no more loses the team's repositories as well.
    const workspaces = (t.workspaces ?? []).filter((w) => w.agent !== agent || there.teams.has(t.id));
    const hookAgents = (t.hookAgents ?? []).filter((a) => a !== agent || there.teams.has(t.id));
    if (agents.length === t.agents.length && jobs.length === t.jobs.length && workspaces.length === (t.workspaces ?? []).length && hookAgents.length === (t.hookAgents ?? []).length) return t;
    changed = true;
    return { ...t, agents, jobs, ...(t.workspaces ? { workspaces } : {}), ...(t.hookAgents ? { hookAgents } : {}) };
  });
  return changed ? { ...record, teams } : record;
}

/** The entries an add-on added to this policy that are in it now and would not be in `after`. */
export function claimedEntriesDropped(state: FactoryState, agent: string, now: AgentPolicy, after: AgentPolicy): { teams: string[]; ciJobs: CiJob[] } {
  const [here, next] = [entriesOf(agent, now), entriesOf(agent, after)];
  const teams = new Set<string>();
  const jobs = new Map<string, CiJob>();
  for (const r of storeOf(state).records.values()) {
    for (const t of r.teams) {
      if (t.agents.includes(agent) && here.teams.has(t.id) && !next.teams.has(t.id)) teams.add(t.id);
      for (const { agent: of, ...job } of t.jobs) {
        const key = jobKey({ ...job, agent: of });
        if (of === agent && here.jobs.has(key) && !next.jobs.has(key)) jobs.set(key, job);
      }
    }
  }
  return { teams: [...teams], ciJobs: [...jobs.values()] };
}

/** An admin saved this policy. What it took away is the add-on's no more: the same entry, made later, is the admin's own. */
export function releaseClaims(state: FactoryState, agent: string, before: AgentPolicy, after: AgentPolicy): void {
  const [was, is] = [entriesOf(agent, before), entriesOf(agent, after)];
  const there: Entries = { teams: new Set([...is.teams].filter((t) => was.teams.has(t))), jobs: new Set([...is.jobs].filter((k) => was.jobs.has(k))) };
  for (const record of storeOf(state).records.values()) {
    const next = withoutClaims(record, agent, there);
    // The policy is saved and stays so. A start compares the record with it.
    if (next !== record) keep(state, next);
  }
}

/** Saves what an admin's own change means for a record. That change is made already, so a failed write is only said; the next one writes it. */
function keep(state: FactoryState, record: SetupRecord): void {
  const { records, files } = storeOf(state);
  records.set(record.addon, record);
  try {
    files?.write(record.addon, record);
  } catch (err) {
    console.error(`[addon-setup] ${record.addon}: the record of what it added could not be saved: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** An admin changed who is in a team. Once the person who added it has been in it, being taken off counts for them too. */
export function noteMembers(state: FactoryState, team: Team): void {
  const record = [...storeOf(state).records.values()].find((r) => team.addedBy === `addon:${r.addon}`);
  const mine = record?.teams.find((t) => t.id === team.id);
  if (!record || !mine || mine.creatorJoined || !isAmong(state, mine.createdBy, team.members)) return;
  keep(state, { ...record, teams: record.teams.map((t) => (t === mine ? { ...t, creatorJoined: true } : t)) });
}

/** The same after somebody joined a group: a team may name the group. */
export function noteGroupMembers(state: FactoryState): void {
  for (const team of state.teams?.list() ?? []) if (team.addedBy) noteMembers(state, team);
}

/**
 * What this add-on set up. After a stop before the team was made, an admin may have made one with the same id. That team
 * has no mark of the add-on, so it is the admin's, and the unfinished entry is nothing.
 */
function recordOf(state: FactoryState, addon: string): SetupRecord {
  const record = storeOf(state).records.get(addon) ?? { addon, teams: [] };
  const teams = record.teams.filter((t) => {
    const team = state.teams?.get(t.id);
    return !team || team.addedBy === `addon:${addon}`;
  });
  return teams.length === record.teams.length ? record : { ...record, teams };
}

const lastDay = (record: SetupRecord): string[] => (record.newTeams ?? []).filter((at) => Date.parse(at) > Date.now() - DAY_MS);

/**
 * The team of a signed webhook call that names one (RT9). The signature proves the caller holds the agent's webhook secret,
 * and with `hookTeams` an admin said that this holder may act for the teams of that add-on. A team that was there when the
 * admin took this back keeps it, as it keeps its agents and jobs. Any other team is refused, never left out: the job would
 * run with the wrong memory. Where no add-on was ever approved for the agent and no team ever had this id, it is a field of the
 * caller's own, as it was before AS7.
 */
export function hookTeam(state: FactoryState, agentId: string, requested: unknown): TeamChoice {
  if (requested === undefined || requested === null) return { ok: true };
  const addon = hookTeamsAddon(state, agentId);
  if (addon && typeof requested === 'string' && teamsServedBy(state, agentId).includes(requested)) {
    const record = recordOf(state, addon);
    const team = record.teams.find((t) => t.id === requested);
    if (team && hookMayName(record, team, agentId)) return { ok: true, teamId: requested };
  }
  if (!everSetUp(state, agentId) && !(typeof requested === 'string' && state.teams?.isUsed(requested))) return { ok: true };
  const what = addon ? `only a team that ${addon} made and that ${agentId} serves, while an admin allowed this` : 'no team: no admin allowed it';
  return { ok: false, status: 403, body: { error: 'team_not_allowed', message: `a call to this webhook may name ${what}` } };
}

/** True when an approval of an add-on that is still here names or named this agent. */
const everSetUp = (state: FactoryState, agentId: string): boolean =>
  [...storeOf(state).records.values()].some((r) => r.agentsNamed?.includes(agentId) || r.approval?.agents.some((a) => a.agent === agentId) || claimedAgents(r).has(agentId));

const hooksApproved = (record: SetupRecord, agentId: string): boolean => record.approval?.agents.some((a) => a.agent === agentId && a.hookTeams) ?? false;
const hookMayName = (record: SetupRecord, team: SetupTeam, agentId: string): boolean => hooksApproved(record, agentId) || (team.hookAgents ?? []).includes(agentId);

/** The one add-on that may name a team on this agent's webhook. A second one is refused: they would share the secret. */
const hookTeamsAddon = (state: FactoryState, agentId: string): string | undefined =>
  [...storeOf(state).records.keys()].find((addon) => {
    const record = recordOf(state, addon);
    return hooksApproved(record, agentId) || record.teams.some((t) => t.hookAgents?.includes(agentId) && state.teams?.has(t.id));
  });

/** Before an approval ends or gets narrower: the teams a webhook may name now stay so. */
function keepHooks(state: FactoryState, record: SetupRecord, next?: AddonSetupApproval): SetupTeam[] {
  const ending = (record.approval?.agents ?? []).filter((a) => a.hookTeams && !next?.agents.some((b) => b.agent === a.agent && b.hookTeams)).map((a) => a.agent);
  return record.teams.map((t) => {
    const agents = ending.filter((a) => !t.hookAgents?.includes(a) && teamsServedBy(state, a).includes(t.id));
    return agents.length ? { ...t, hookAgents: [...(t.hookAgents ?? []), ...agents] } : t;
  });
}

/**
 * True when this stored secret signs a webhook that may name a team. Whoever writes it can start that agent for every team of
 * the add-on, so writing it takes what the approval took. Asked by name: another agent may declare the same one.
 */
export function signsForTeams(state: FactoryState, secretName: string): boolean {
  const named = [...storeOf(state).records.values()].flatMap((r) => [...(r.approval?.agents ?? []).filter((a) => a.hookTeams).map((a) => a.agent), ...r.teams.flatMap((t) => t.hookAgents ?? [])]);
  return [...new Set(named)].some((id) => {
    const agent = state.agents.get(id);
    return agent !== undefined && webhookSecretOf(state, agent) === secretName && hookTeamsAddon(state, id) !== undefined;
  });
}

/**
 * RT10: the workspace setting of one run: the agent's own, and on a job for a team an add-on made, that team's repositories
 * too. It is worked out for each run and written nowhere, so it ends with the team, the repository or the agent's place in it.
 */
export function workspaceForRun(state: FactoryState, run: { agentId: string; teamId?: string }): WorkspaceSetting | undefined {
  const own = state.policies.has(run.agentId) ? state.policies.get(run.agentId).workspace : undefined;
  if (!own || !run.teamId || !teamsServedBy(state, run.agentId).includes(run.teamId)) return own;
  const repositories = [...own.repositories];
  for (const addon of storeOf(state).records.keys()) {
    for (const w of recordOf(state, addon).teams.find((t) => t.id === run.teamId)?.workspaces ?? []) {
      if (w.agent === run.agentId && !repositories.some((r) => sameRepo(r, w.repository))) repositories.push(w.repository);
    }
  }
  return { ...own, repositories };
}

function save(state: FactoryState, record: SetupRecord): void {
  const { records, files } = storeOf(state);
  files?.write(record.addon, record);
  records.set(record.addon, record);
}

const saveTeam = (state: FactoryState, addon: string, team: SetupTeam, newAt?: string): void => {
  const record = recordOf(state, addon);
  save(state, { ...record, ...(newAt ? { newTeams: [...lastDay(record), newAt] } : {}), teams: [...record.teams.filter((t) => t.id !== team.id), team] });
};

/**
 * AS7: the approval belongs to the installed product. Without this, another one under the same name could manage these teams.
 * Returns the teams it had added, which stay.
 */
export function forgetAddonSetup(state: FactoryState, addon: string, actor: string): string[] {
  const { records, files } = storeOf(state);
  if (!records.has(addon) && !files?.isDamaged(addon)) return [];
  const left = recordOf(state, addon).teams.map((t) => t.id).filter((id) => state.teams?.has(id));
  const approved = records.get(addon)?.approval;
  files?.remove(addon);
  records.delete(addon);
  if (approved) state.ledger.append({ timestamp: new Date().toISOString(), agentId: `addon:${addon}`, type: 'action', action: 'ADDON_SETUP_WITHDRAWN', actor });
  return left;
}

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

type Person = { actor: string; admin: boolean; /** May switch a paused add-on back on, so the breaker does not hold this person up or count what they add. */ mayResume: boolean; /** The sign-in was narrowed to a few rights. */ narrowed: boolean };

/** The person signed in through this add-on, or undefined when the caller is anybody else. */
async function personOf(state: FactoryState, req: http.IncomingMessage, addon: string): Promise<{ who?: Person; caller?: string }> {
  const id = await identify(req, state);
  if (!id.ok) return {};
  const { principal } = id;
  const clientId = addonOAuthClientId(addon);
  const client = state.mcpOAuthStore?.getClient(clientId);
  const throughAddon = authMethodOf(req) === 'access-jwt' && requestAccessJwt.get(req)?.clientId === clientId && client?.firstParty === true && !client.blocked;
  if (!throughAddon || !principal.actor.startsWith('user:') || principal.onBehalfOf) return { caller: principal.actor };
  const grants = authorizationGrantsFor(state, principal);
  if (!grants.ok) throw new Refusal(grants.status, grants.error, 'the grants could not be read');
  const holds = (privilege: 'policy.set' | 'groups.manage' | 'addons.manage'): boolean => authorize({ principal, privilege, ...(grants.grants ? { resource: { grants: grants.grants } } : {}) }).allowed;
  const admin = holds('groups.manage');
  // The same three as for the resume route (changeApproval).
  const mayResume = admin && holds('policy.set') && holds('addons.manage');
  return { who: { actor: principal.actor, admin, mayResume, narrowed: principal.keyScopes !== undefined }, caller: principal.actor };
}

/** The person who added a team counts until they have been in it, and until it is made. From then on, who is in it does. */
const mayManage = (state: FactoryState, who: Person, team: SetupTeam): boolean =>
  who.admin || mayActFor(state, who.actor, team.id) || (team.createdBy === who.actor && (!team.creatorJoined || !state.teams?.has(team.id)));

const jobKey = (j: AgentJob): string => `${j.agent} ${j.repository.toLowerCase()} ${j.workflow} ${j.ref}`;
const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * A repository belongs to one product: its agents work in it for that product's team. So nobody adds one that a team of any
 * add-on has, unless they may change that team too. What this team has already, it keeps.
 */
function refuseTaken(state: FactoryState, who: Person, teamId: string, before: SetupTeam | undefined, sent: string[]): void {
  const added = sent.filter((r) => !before?.repositories.some((had) => sameRepo(had, r)));
  if (!added.length || who.admin) return;
  for (const addon of storeOf(state).records.keys()) {
    for (const t of recordOf(state, addon).teams) {
      // A deleted team holds nothing; its product is added again with another id.
      if (t.id === teamId || (!state.teams?.has(t.id) && state.teams?.isUsed(t.id)) || mayManage(state, who, t)) continue;
      const repository = added.find((r) => t.repositories.some((had) => sameRepo(had, r)));
      if (repository) throw new Refusal(409, 'repository_taken', `${repository} already belongs to another product. Ask somebody in that product's team, or an admin`);
    }
  }
}

/** Entries another team added too: two products may share a repository. */
function claimedByOthers(state: FactoryState, addon: string, teamId: string): Set<string> {
  const keys = new Set<string>();
  for (const r of storeOf(state).records.values()) for (const t of r.teams) if (r.addon !== addon || t.id !== teamId) for (const j of t.jobs) keys.add(jobKey(j));
  return keys;
}

const withJobs = (policy: AgentPolicy, jobs: CiJob[]): AgentPolicy => {
  const { ciJobs: _was, ...rest } = policy;
  return jobs.length || policy.ciJobs ? { ...rest, ciJobs: jobs } : rest;
};

function repositoriesOf(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_REPOSITORIES || !raw.every(isCiRepository)) throw new Refusal(400, 'invalid_repositories', `repositories must list at most ${MAX_REPOSITORIES} repositories, each as owner/name`);
  if (new Set((raw as string[]).map((r) => r.toLowerCase())).size !== raw.length) throw new Refusal(400, 'invalid_repositories', 'a repository is listed twice');
  return [...(raw as string[])];
}

/** `approval` is missing when it does not cover the team any more, or one of its agents is missing, and the request only takes something away. */
type Plan = { approval?: AddonSetupApproval; before?: SetupTeam; team?: Team; fields: Pick<Team, 'name' | 'members'> };

/** True when the request takes a member or a repository off and brings nothing new. */
function onlyRemoves(team: Team, before: SetupTeam, body: Record<string, unknown>): boolean {
  const { name, members, repositories } = body;
  if (name !== undefined && name !== team.name) return false;
  if (members !== undefined && !(Array.isArray(members) && members.every((m) => team.members.includes(m)))) return false;
  if (repositories !== undefined && !(Array.isArray(repositories) && repositories.every((r) => before.repositories.some((had) => sameRepo(had, String(r)))))) return false;
  // The same again takes nothing off. It may be there to finish what a stop left half made, so it must not look done.
  return (members !== undefined && team.members.some((m) => !(members as unknown[]).includes(m))) || (repositories !== undefined && before.repositories.some((had) => !(repositories as unknown[]).some((r) => sameRepo(had, String(r)))));
}

/** The checked name and members. A member an admin added may be sent back; a new one is a person or a group. */
function fieldsOf(body: Record<string, unknown>, team: Team | undefined, who: Person): Pick<Team, 'name' | 'members'> {
  let fields: Pick<Team, 'name' | 'members'>;
  try {
    const { name, members } = body;
    fields = teamFields({ name, members }, team);
  } catch (err) {
    throw new Refusal(400, 'invalid_team', err instanceof Error ? err.message : String(err));
  }
  if (!who.admin && team?.members.length && !fields.members.length) throw new Refusal(409, 'last_member', 'nobody would be left in this team. Put somebody else in it first, remove the team, or ask an admin');
  const other = fields.members.find((m) => !PEOPLE.test(m) && !team?.members.includes(m));
  if (other) throw new Refusal(400, 'invalid_team', `members: an add-on adds people and groups only, as user:<id> or group:<id>; an admin adds ${other}`);
  return fields;
}

const paused = (addon: string, perDay: number, since: string): Refusal =>
  new Refusal(409, 'new_teams_paused', `${addon} can add no new team now: more than ${perDay} new teams within 24 hours is more than an admin expects. An admin can switch it back on. The teams it has are not affected`, { pausedSince: since });

/** What the factory can hold for one agent. No admin chose these numbers. */
const full = (agent: string, what: string): Refusal => new Refusal(409, 'agent_full', `the factory is full for ${agent}: ${what}. This is all the factory can hold, not a limit somebody set`, { agent });

/** Everything that decides whether this person may make this change now. Nothing here waits. */
function plan(state: FactoryState, addon: string, who: Person, teamId: string, body: Record<string, unknown>, sent: string[] = []): Plan {
  if (!addonsOf(state).has(addon)) throw new Refusal(404, 'addon_not_installed', `no add-on ${addon} is installed`);
  const teams = state.teams;
  if (!teams) throw new Refusal(503, 'teams_unavailable', 'this factory keeps no teams');
  storeOf(state).files?.assertWritable(addon);
  const { approval, teams: added, pausedSince } = recordOf(state, addon);
  const before = added.find((t) => t.id === teamId);
  const team = teams.get(teamId);
  const covered = approval !== undefined && isTeamId(teamId) && teamId.startsWith(approval.teamPrefix) && teamId !== approval.teamPrefix;
  if (!covered) {
    // Taking people or repositories off is never held up: it only makes less possible.
    if (before && team && mayManage(state, who, before) && onlyRemoves(team, before, body)) return { before, team, fields: fieldsOf(body, team, who) };
    if (!approval) throw new Refusal(403, 'setup_not_approved', `no admin has approved ${addon} to set up products, or the approval was withdrawn. Members and repositories can still be taken off a team it added`);
    throw new Refusal(403, 'team_outside_approval', `the approval is for team ids that begin with ${approval.teamPrefix}`);
  }
  // Recorded, but never a team: the factory stopped in between. Then this request makes it. An id that is used up is said to
  // everyone, as it is for one this add-on never had: no team is behind it any more.
  if (before && !team && teams.isUsed(teamId)) throw new Refusal(409, 'team_id_used', `the team ${teamId} was deleted, or its record cannot be read; its id is not used again. DELETE /api/v1/addons/${addon}/teams/${teamId} frees its place; then add the product with another id`);
  if (before && !mayManage(state, who, before)) throw new Refusal(403, 'not_your_team', 'only the people in this team, the person who added it while they have not been in it, and an admin may change it');
  if (!before && team) throw new Refusal(409, 'team_exists', `${teamId} is a team this add-on did not add`);
  if (!before && pausedSince && !who.mayResume) throw paused(addon, approval.newTeamsPerDay, pausedSince);
  const fields = fieldsOf(body, team, who);
  if (!before && teams.isUsed(teamId)) throw new Refusal(409, 'team_id_used', `${teamId} was the id of an earlier team, whose memory is kept; choose another id`);
  refuseTaken(state, who, teamId, before, sent);
  for (const { agent } of approval.agents) {
    if (state.agents.has(agent) && state.policies.has(agent) && !state.policies.isDamaged(agent)) continue;
    // Taking something off needs none of them. Nothing is added then, on the other agents neither.
    if (before && team && onlyRemoves(team, before, body)) return { before, team, fields };
    throw new Refusal(409, 'agent_unavailable', `${agent} is in the approval but is not on the factory, or has no policy of its own; an admin has to change one or the other`, { agent });
  }
  return { approval, ...(before ? { before } : {}), ...(team ? { team } : {}), fields };
}

/** Asks GitHub, as each agent that is to start a job or copy the code, whether its app is on the repository and which branch is the default. */
async function defaultBranches(state: FactoryState, approval: AddonSetupApproval, repositories: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const check = repositoryChecker(state);
  const asked = approval.agents.filter((a) => a.workflows.length || a.workspace).flatMap(({ agent, workflows }) => repositories.map((repository) => ({ agent, repository, starts: workflows.length > 0 })));
  // A few at a time: at most 20 repositories, but up to 50 agents.
  for (let i = 0; i < asked.length; i += 10) {
    await Promise.all(asked.slice(i, i + 10).map(async ({ agent, repository, starts }) => {
      const found = await check(agent, repository);
      // Only a CI job needs a branch it can name.
      if (!found.ok && !starts && found.error === 'default_branch_not_supported') return;
      if (!found.ok) throw new Refusal(found.status, found.error, found.message, { agent, repository });
      out.set(`${agent} ${repository}`, found.branch);
    }));
  }
  return out;
}

async function putTeam(state: FactoryState, addon: string, who: Person, teamId: string, body: Record<string, unknown>): Promise<{ created: boolean; answer: unknown }> {
  for (const k of Object.keys(body)) if (!['name', 'members', 'repositories'].includes(k)) throw new Refusal(400, 'unknown_field', `an add-on may send name, members and repositories; not ${k.slice(0, 40)}`);
  const sent = repositoriesOf(body.repositories);
  const first = plan(state, addon, who, teamId, body, sent).approval;
  const branches = first ? await defaultBranches(state, first, sent ?? []) : new Map<string, string>();

  // Asking GitHub took time: decide again on what is true now. From here to the last write nothing waits.
  const { approval, before, team: had, fields } = plan(state, addon, who, teamId, body, sent);
  const now = new Date().toISOString();
  const repositories = sent ?? before?.repositories ?? [];
  const approved = approval?.agents ?? [];
  const wanted: AgentJob[] = [];
  for (const { agent, workflows } of approved) {
    for (const repository of sent ?? []) {
      const ref = branches.get(`${agent} ${repository}`);
      if (workflows.length && !ref) throw new Refusal(409, 'setup_approval_changed', 'the approval changed while this was running; send it again');
      for (const workflow of workflows) wanted.push({ agent, repository, workflow, ref: ref! });
    }
  }
  const mine = before?.jobs ?? [];
  const others = claimedByOthers(state, addon, teamId);
  const wantedKeys = new Set(wanted.map(jobKey));
  // Its own entries that no longer hold: the repository was taken off, or its default branch is another one now.
  const stale = sent ? mine.filter((j) => !wantedKeys.has(jobKey(j)) && (!repositories.some((r) => sameRepo(r, j.repository)) || wanted.some((w) => w.agent === j.agent && w.workflow === j.workflow && sameRepo(w.repository, j.repository)))) : [];
  const staleKeys = new Set(stale.map(jobKey));
  const kept = mine.filter((j) => !staleKeys.has(jobKey(j)));
  const claimed = new Set(kept.map(jobKey));
  const next: SetupTeam = { id: teamId, createdBy: before?.createdBy ?? who.actor, createdAt: before?.createdAt ?? now, repositories, agents: [...(before?.agents ?? [])], jobs: [...kept] };
  // Repositories for a workspace: gone with the repository, new only within the approval.
  const wasOpen = before?.workspaces ?? [];
  const open = wasOpen.filter((w) => repositories.some((r) => sameRepo(r, w.repository)));
  const closed = wasOpen.filter((w) => !open.includes(w));
  const opened: AgentWorkspace[] = approved.filter((a) => a.workspace).flatMap(({ agent }) => (sent ?? []).map((repository) => ({ agent, repository }))).filter((n) => !open.some((w) => w.agent === n.agent && sameRepo(w.repository, n.repository)));
  if (open.length || opened.length) next.workspaces = [...open, ...opened];
  if (before?.hookAgents) next.hookAgents = before.hookAgents;
  if (before?.creatorJoined || isAmong(state, next.createdBy, [...(had?.members ?? []), ...fields.members])) next.creatorJoined = true;

  const policies = new Map<string, AgentPolicy>();
  for (const agent of new Set([...approved.map((a) => a.agent), ...stale.map((j) => j.agent)])) {
    if (!state.policies.has(agent)) continue;
    const policy = state.policies.get(agent);
    const listed = policy.ciJobs ?? [];
    let jobs = listed.filter((j) => { const key = jobKey({ ...j, agent }); return !staleKeys.has(key) || others.has(key); });
    const have = new Set(jobs.map((j) => jobKey({ ...j, agent })));
    for (const job of wanted.filter((w) => w.agent === agent)) {
      const key = jobKey(job);
      const { agent: _agent, ...entry } = job;
      // An entry that is there already and that no add-on added is an admin's. It is used, and never taken away.
      const own = !have.has(key) || others.has(key);
      if (!have.has(key)) jobs = [...jobs, entry];
      if (own && !claimed.has(key)) next.jobs.push(job);
    }
    let served = policy.teams ?? [];
    if (approved.some((a) => a.agent === agent && a.serveTeams) && !served.includes(teamId)) {
      served = [...served, teamId];
      if (!next.agents.includes(agent)) next.agents.push(agent);
    }
    if (served.length > MAX_AGENT_TEAMS) throw full(agent, `one agent can serve ${MAX_AGENT_TEAMS} teams`);
    if (jobs.length > MAX_CI_JOBS) throw full(agent, `one agent can have ${MAX_CI_JOBS} CI jobs`);
    const issue = ciJobsIssue(jobs) ?? agentTeamsIssue(served);
    if (issue) throw new Refusal(409, 'agent_full', `${agent}: ${issue}`, { agent });
    if (served.length !== (policy.teams ?? []).length || jobs.length !== listed.length || jobs.some((j, i) => j !== listed[i])) {
      const filled = { ...withJobs(policy, jobs), ...(served.length ? { teams: served } : {}) };
      const bytes = (p: AgentPolicy) => Buffer.byteLength(JSON.stringify(p));
      if (bytes(filled) > MAX_POLICY_BYTES && bytes(filled) > bytes(policy)) throw full(agent, `its policy would be longer than ${MAX_POLICY_BYTES / 1024} KB, and an admin could not save it any more`);
      policies.set(agent, filled);
    }
  }

  const renamed = !had || had.name !== fields.name || had.members.join('\n') !== fields.members.join('\n');
  const recorded = !before || JSON.stringify(before) !== JSON.stringify(next);
  // Sent again and nothing is different: nothing to write, and nothing to put in the ledger.
  if (!renamed && !recorded && !policies.size) return { created: false, answer: shown(state, recordOf(state, addon), next, agentsServing(state, teamId)) };

  const saved = recordOf(state, addon);
  const counts = !before && !who.mayResume;
  if (counts && approval) {
    const added = lastDay(saved);
    if (added.length >= approval.newTeamsPerDay) {
      save(state, { ...saved, newTeams: added, pausedSince: now });
      // The event bus takes this row to the admins, as it does a budget alert (inspector/events.ts).
      state.ledger.append({ timestamp: now, agentId: `addon:${addon}`, type: 'action', action: 'ADDON_SETUP_PAUSED', actor: who.actor });
      throw paused(addon, approval.newTeamsPerDay, now);
    }
  }

  // The record goes first and names every entry that is about to exist, so after a crash the same request finishes it.
  const creating = !had || before?.creating === true;
  if (recorded) saveTeam(state, addon, { ...next, jobs: [...next.jobs, ...stale], ...(creating ? { creating } : {}) }, counts ? now : undefined);
  let team = had;
  if (renamed) {
    try {
      team = had ? state.teams!.update(teamId, fields) : state.teams!.create({ id: teamId, ...fields }, `addon:${addon}`);
    } catch (err) {
      if (recorded) save(state, saved);
      if (err instanceof TeamStoreError) throw new Refusal(409, err.code, err.message);
      throw err;
    }
  }
  if (team && (renamed || creating)) ledger(state, 'factory', creating ? 'TEAM_CREATED' : 'TEAM_UPDATED', who.actor, team);
  setPolicies(state, policies, who.actor);
  workspaceRows(state, 'WORKSPACE_REPOSITORY_APPROVED', who.actor, teamId, opened);
  workspaceRows(state, 'WORKSPACE_REPOSITORY_REMOVED', who.actor, teamId, closed);
  ledger(state, `addon:${addon}`, 'ADDON_TEAM_SET', who.actor, next);
  if (stale.length || creating) saveTeam(state, addon, next);
  await recordChanged(state, [...policies.keys()], who.actor, `add-on ${addon} set up ${teamId}`);
  return { created: !had, answer: shown(state, recordOf(state, addon), next, agentsServing(state, teamId)) };
}

async function deleteTeam(state: FactoryState, addon: string, who: Person, teamId: string): Promise<unknown> {
  storeOf(state).files?.assertWritable(addon);
  const record = recordOf(state, addon);
  const team = record.teams.find((t) => t.id === teamId);
  if (!team) throw new Refusal(404, 'team_not_found', `${addon} added no team ${teamId.slice(0, 64)}`);
  if (!mayManage(state, who, team)) throw new Refusal(403, 'not_your_team', 'only the people in this team, the person who added it while they have not been in it, and an admin may remove it');
  const elsewhere = agentsServing(state, teamId).filter((a) => !team.agents.includes(a));
  if (elsewhere.length) throw new Refusal(409, 'team_in_use', 'an admin gave this team to other agents; an admin takes it off them first', { agents: elsewhere });
  const others = claimedByOthers(state, addon, teamId);
  const gone = new Set(team.jobs.map(jobKey).filter((k) => !others.has(k)));
  const policies = new Map<string, AgentPolicy>();
  for (const agent of new Set([...team.agents, ...team.jobs.map((j) => j.agent)])) {
    if (!state.policies.has(agent)) continue;
    const policy = state.policies.get(agent);
    const jobs = (policy.ciJobs ?? []).filter((j) => !gone.has(jobKey({ ...j, agent })));
    const served = (policy.teams ?? []).filter((t) => t !== teamId || !team.agents.includes(agent));
    if (jobs.length === (policy.ciJobs ?? []).length && served.length === (policy.teams ?? []).length) continue;
    policies.set(agent, { ...withJobs(policy, jobs), ...(policy.teams ? { teams: served } : {}) });
  }
  setPolicies(state, policies, who.actor);
  if (state.teams?.delete(teamId)) ledger(state, 'factory', 'TEAM_DELETED', who.actor, { id: teamId });
  save(state, { ...record, teams: record.teams.filter((t) => t.id !== teamId) });
  workspaceRows(state, 'WORKSPACE_REPOSITORY_REMOVED', who.actor, teamId, team.workspaces ?? []);
  ledger(state, `addon:${addon}`, 'ADDON_TEAM_REMOVED', who.actor, team);
  await recordChanged(state, [...policies.keys()], who.actor, `add-on ${addon} removed ${teamId}`);
  return { deleted: true, id: teamId };
}

function setPolicies(state: FactoryState, policies: Map<string, AgentPolicy>, actor: string): void {
  for (const [agentId, policy] of policies) {
    state.policies.set(agentId, policy);
    state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'POLICY_UPDATED', actor });
  }
}

async function recordChanged(state: FactoryState, agents: string[], actor: string, reason: string): Promise<void> {
  for (const id of agents) if (state.agents.has(id)) await recordConfig(state, id, { actor, reason });
  if (agents.length) void state.ready?.tick();
}

function ledger(state: FactoryState, agentId: string, action: string, actor: string, team: { id: string }): void {
  state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action, actor, teamId: team.id, payloadSha256: payloadHash(team) });
}

/** One row for each agent and repository; `requestId` names the repository. */
function workspaceRows(state: FactoryState, action: string, actor: string, teamId: string, workspaces: AgentWorkspace[]): void {
  for (const { agent, repository } of workspaces) state.ledger.append({ timestamp: new Date().toISOString(), agentId: agent, type: 'action', action, actor, teamId, requestId: `repository:${repository}` });
}

/** One team as it is now: who is in it, which agents serve it, and the CI jobs the add-on added for it. */
function shown(state: FactoryState, record: SetupRecord, t: SetupTeam, agents: string[]): unknown {
  const team = state.teams?.get(t.id);
  return { id: t.id, name: team?.name ?? null, members: team?.members ?? [], agents, repositories: t.repositories, ciJobs: t.jobs, workspaces: t.workspaces ?? [], hookAgents: agents.filter((a) => hookMayName(record, t, a)), createdBy: t.createdBy, createdAt: t.createdAt };
}

const approvalShown = (state: FactoryState, addon: string, see: (t: SetupTeam) => boolean) => {
  const record = recordOf(state, addon);
  const { approval, teams, pausedSince } = record;
  const serving = agentsByTeam(state);
  const newTeams = { perDay: approval?.newTeamsPerDay ?? null, addedLast24Hours: lastDay(record).length, paused: pausedSince !== undefined, pausedSince: pausedSince ?? null };
  return { addon, approval: approval ?? null, newTeams, teamsUsed: teams.length, teams: teams.filter(see).map((t) => shown(state, record, t, serving.get(t.id) ?? [])) };
};

/** Why an admin's approval cannot name this agent, or undefined. */
function agentProblem(state: FactoryState, id: string): string | undefined {
  const agent = state.agents.get(id);
  if (!agent || agent.ephemeral) return `there is no agent ${id}`;
  if (agent.isBuiltin || agent.category === 'builtin' || SYSTEM_SERVICE_IDS.has(id) || isHouseStaffId(id)) return `${id} is one of the factory's own agents`;
  return undefined;
}

async function readApproval(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, addon: string): Promise<void> {
  if (!(await requirePrivilege(req, res, state, 'addons.read'))) return;
  if (!addonsOf(state).has(addon)) throw new Refusal(404, 'addon_not_installed', `no add-on ${addon} is installed`);
  json(res, 200, approvalShown(state, addon, () => true));
}

async function changeApproval(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, addon: string, change: 'approve' | 'withdraw' | 'resume'): Promise<void> {
  // What is handed on here is the right to keep teams and to set policy, so the one who hands it on holds both.
  if (!(await requirePrivilege(req, res, state, 'policy.set'))) return;
  if (!(await requirePrivilege(req, res, state, 'groups.manage'))) return;
  const principal = await requirePrivilege(req, res, state, 'addons.manage');
  if (!principal) return;
  const { actor } = principal;
  const body = change === 'approve' ? await readJson(req) : undefined;
  if (!addonsOf(state).has(addon)) throw new Refusal(404, 'addon_not_installed', `no add-on ${addon} is installed`);
  storeOf(state).files?.assertWritable(addon);
  const { approval: was, ...record } = recordOf(state, addon);
  const at = new Date().toISOString();
  if (change === 'resume') {
    if (record.pausedSince) {
      // Counting starts afresh.
      const { pausedSince: _since, newTeams: _added, ...rest } = record;
      save(state, { ...rest, ...(was ? { approval: was } : {}) });
      state.ledger.append({ timestamp: at, agentId: `addon:${addon}`, type: 'action', action: 'ADDON_SETUP_RESUMED', actor });
    }
    return json(res, 200, approvalShown(state, addon, () => true));
  }
  if (change === 'withdraw') {
    if (was) {
      save(state, { ...record, teams: keepHooks(state, { ...record, approval: was }) });
      state.ledger.append({ timestamp: at, agentId: `addon:${addon}`, type: 'action', action: 'ADDON_SETUP_WITHDRAWN', actor });
    }
    return json(res, 200, approvalShown(state, addon, () => true));
  }
  const checked = addonSetupApproval(body);
  if (!checked.ok) throw new Refusal(400, 'invalid_approval', checked.message);
  for (const { agent, hookTeams } of checked.value.agents) {
    const problem = agentProblem(state, agent);
    if (problem) throw new Refusal(422, 'agent_not_eligible', problem, { agent });
    const other = hookTeams ? hookTeamsAddon(state, agent) : undefined;
    if (other && other !== addon) throw new Refusal(409, 'hook_teams_taken', `${other} may already name teams on ${agent}'s webhook, and both would use the same secret. Only one add-on can do this for an agent`, { agent, addon: other });
  }
  save(state, { ...record, teams: keepHooks(state, { ...record, ...(was ? { approval: was } : {}) }, checked.value), agentsNamed: [...new Set([...(record.agentsNamed ?? []), ...checked.value.agents.map((a) => a.agent)])], approval: { ...checked.value, approvedBy: actor, approvedAt: at } });
  state.ledger.append({ timestamp: at, agentId: `addon:${addon}`, type: 'action', action: 'ADDON_SETUP_APPROVED', actor, payloadSha256: payloadHash(checked.value) });
  json(res, 200, approvalShown(state, addon, () => true));
}

/** Answers a refusal; anything else is a fault and goes on. */
function refuse(res: http.ServerResponse, err: unknown): void {
  if (!(err instanceof Refusal)) throw err;
  json(res, err.status, { error: err.code, message: err.message, ...err.extra });
}

/** Runs `work` for a person signed in through the add-on, and for nobody else. A refusal of a known caller is recorded. */
async function asPerson(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, addon: string, work: (who: Person) => Promise<void>): Promise<void> {
  const { who, caller } = await personOf(state, req, addon);
  if (!caller) return json(res, 401, { error: 'unauthorized' });
  try {
    if (!who) throw new Refusal(403, 'addon_sign_in_required', `only a person signed in through ${addon} may do this. An admin uses /api/v1/teams and the agent's policy`);
    // A token narrowed to a few rights was not given for this.
    if (who.narrowed) throw new Refusal(403, 'insufficient_scope', 'sign in to the add-on with the scope "admin"; it adds no rights to the person');
    await work(who);
  } catch (err) {
    if (err instanceof Refusal && err.status === 403) state.ledger.append({ timestamp: new Date().toISOString(), agentId: `addon:${addon}`, type: 'action', action: 'ADDON_SETUP_REFUSED', actor: caller, reason: err.code });
    throw err;
  }
}

export async function handleAddonSetup(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const approval = path.match(APPROVAL_PATH);
  const resume = path.match(RESUME_PATH);
  const teams = path.match(TEAMS_PATH);
  const one = path.match(TEAM_PATH);
  if (!approval && !resume && !teams && !one) return false;
  res.setHeader('cache-control', 'no-store');
  try {
    if (approval && req.method === 'GET') {
      await readApproval(state, req, res, approval[1]);
      return true;
    }
    if (approval && req.method === 'PUT') {
      await changeApproval(state, req, res, approval[1], 'approve');
      return true;
    }
    if (approval && req.method === 'DELETE') {
      await changeApproval(state, req, res, approval[1], 'withdraw');
      return true;
    }
    if (resume && req.method === 'POST') {
      await changeApproval(state, req, res, resume[1], 'resume');
      return true;
    }
    if (teams && req.method === 'GET') {
      await asPerson(state, req, res, teams[1], async (who) => json(res, 200, approvalShown(state, teams[1], (t) => mayManage(state, who, t))));
      return true;
    }
    if (one && req.method === 'PUT') {
      await asPerson(state, req, res, one[1], async (who) => {
        const { created, answer } = await putTeam(state, one[1], who, one[2], await readJson(req));
        json(res, created ? 201 : 200, { team: answer });
      });
      return true;
    }
    if (one && req.method === 'DELETE') {
      await asPerson(state, req, res, one[1], async (who) => json(res, 200, await deleteTeam(state, one[1], who, one[2])));
      return true;
    }
  } catch (err) {
    refuse(res, err);
    return true;
  }
  return false;
}

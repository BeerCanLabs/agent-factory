/**
 * §6.20 AS7 (GAP-571): an admin approves once what an add-on may set up, and the add-on then adds each product itself.
 *
 *   GET    /api/v1/addons/:name/setup-approval   What is approved and every team the add-on added (admin)
 *   PUT    /api/v1/addons/:name/setup-approval   Approve (admin): { teamPrefix, maxTeams, agents: [{ agent, serveTeams, workflows }] }
 *   DELETE /api/v1/addons/:name/setup-approval   Withdraw (admin). What was added stays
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
import { addonOAuthClientId, addonSetupApproval, agentTeamsIssue, ciJobsIssue, isCiRepository, isTeamId, teamFields, type AddonSetupApproval, type CiJob, type Team } from '@beercanlabs/factory-contract';
import { authorize } from '@beercanlabs/factory-bouncer';
import { payloadHash, StateDir } from '@beercanlabs/factory-ledger';
import { isHouseStaffId, SYSTEM_SERVICE_IDS, TeamStoreError } from '@beercanlabs/factory-registrar';
import type { AgentPolicy } from '@beercanlabs/factory-gatekeeper/policy';
import { authorizationGrantsFor, identify, json, readJson, requirePrivilege, type FactoryState } from './app.js';
import { addonsOf } from './addons.js';
import { authMethodOf, requestAccessJwt } from './auth-method.js';
import { recordConfig } from './config-store.js';
import { defaultBranchForAgent } from './github-repo-check.js';
import { mayActFor } from './teams.js';
import { agentsServing } from './team-routes.js';

type AgentJob = CiJob & { agent: string };
/** One team the add-on added. `agents` and `jobs` are only the entries it added itself, so only those are ever removed. */
type SetupTeam = { id: string; createdBy: string; createdAt: string; repositories: string[]; agents: string[]; jobs: AgentJob[] };
type SetupRecord = { addon: string; approval?: AddonSetupApproval & { approvedBy: string; approvedAt: string }; teams: SetupTeam[] };

const APPROVAL_PATH = /^\/api\/v1\/addons\/([a-z0-9-]{1,64})\/setup-approval$/;
const TEAMS_PATH = /^\/api\/v1\/addons\/([a-z0-9-]{1,64})\/teams$/;
const TEAM_PATH = /^\/api\/v1\/addons\/([a-z0-9-]{1,64})\/teams\/([a-z0-9-]{1,64})$/;
const MAX_REPOSITORIES = 20;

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
  stores.set(state, store);
  return store;
}

const recordOf = (state: FactoryState, addon: string): SetupRecord => storeOf(state).records.get(addon) ?? { addon, teams: [] };

function save(state: FactoryState, record: SetupRecord): void {
  const { records, files } = storeOf(state);
  files?.write(record.addon, record);
  records.set(record.addon, record);
}

const saveTeam = (state: FactoryState, addon: string, team: SetupTeam): void => {
  const record = recordOf(state, addon);
  save(state, { ...record, teams: [...record.teams.filter((t) => t.id !== team.id), team] });
};

/** AS7: the approval belongs to the installed product. Without it, another one under the same name could manage these teams. */
export function forgetAddonSetup(state: FactoryState, addon: string, actor: string): void {
  const { records, files } = storeOf(state);
  if (!records.has(addon) && !files?.isDamaged(addon)) return;
  const approved = records.get(addon)?.approval;
  files?.remove(addon);
  records.delete(addon);
  if (approved) state.ledger.append({ timestamp: new Date().toISOString(), agentId: `addon:${addon}`, type: 'action', action: 'ADDON_SETUP_WITHDRAWN', actor });
}

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

type Person = { actor: string; admin: boolean };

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
  const admin = authorize({ principal, privilege: 'groups.manage', ...(grants.grants ? { resource: { grants: grants.grants } } : {}) }).allowed;
  // A token narrowed to a few rights was not given for this.
  if (principal.keyScopes) throw new Refusal(403, 'insufficient_scope', 'sign in to the add-on with the scope "admin"; it adds no rights to the person');
  return { who: { actor: principal.actor, admin }, caller: principal.actor };
}

const mayManage = (state: FactoryState, who: Person, team: SetupTeam): boolean => who.admin || team.createdBy === who.actor || mayActFor(state, who.actor, team.id);

const jobKey = (j: AgentJob): string => `${j.agent} ${j.repository.toLowerCase()} ${j.workflow} ${j.ref}`;
const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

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

type Plan = { approval: AddonSetupApproval; before?: SetupTeam; fields: Pick<Team, 'name' | 'members'> };

/** Everything that decides whether this person may make this change now. Nothing here waits. */
function plan(state: FactoryState, addon: string, who: Person, teamId: string, body: Record<string, unknown>): Plan {
  if (!addonsOf(state).has(addon)) throw new Refusal(404, 'addon_not_installed', `no add-on ${addon} is installed`);
  const teams = state.teams;
  if (!teams) throw new Refusal(503, 'teams_unavailable', 'this factory keeps no teams');
  storeOf(state).files?.assertWritable(addon);
  const { approval, teams: added } = recordOf(state, addon);
  if (!approval) throw new Refusal(403, 'setup_not_approved', `no admin has approved ${addon} to set up products, or the approval was withdrawn`);
  if (!isTeamId(teamId) || !teamId.startsWith(approval.teamPrefix) || teamId === approval.teamPrefix) throw new Refusal(403, 'team_outside_approval', `the approval is for team ids that begin with ${approval.teamPrefix}`);
  const before = added.find((t) => t.id === teamId);
  if (before && !mayManage(state, who, before)) throw new Refusal(403, 'not_your_team', 'only the person who added this team, its members and an admin may change it');
  if (before && !teams.has(teamId)) throw new Refusal(409, 'team_id_used', `an admin deleted ${teamId}; its id is not used again`);
  if (!before && teams.has(teamId)) throw new Refusal(409, 'team_exists', `${teamId} is a team this add-on did not add`);
  if (!before && added.length >= approval.maxTeams) throw new Refusal(409, 'team_limit_reached', `the approval is for at most ${approval.maxTeams} teams; an admin can raise it`);
  let fields: Pick<Team, 'name' | 'members'>;
  try {
    const { name, members } = body;
    fields = teamFields({ name, members }, before ? teams.get(teamId) : undefined);
  } catch (err) {
    throw new Refusal(400, 'invalid_team', err instanceof Error ? err.message : String(err));
  }
  for (const { agent } of approval.agents) {
    if (!state.agents.has(agent) || !state.policies.has(agent) || state.policies.isDamaged(agent)) throw new Refusal(409, 'agent_unavailable', `${agent} is in the approval but is not on the factory, or has no policy of its own; an admin has to change one or the other`, { agent });
  }
  return { approval, ...(before ? { before } : {}), fields };
}

/** Asks GitHub, as each agent that is to start a job, whether its app is on the repository and which branch is the default. */
async function defaultBranches(state: FactoryState, approval: AddonSetupApproval, repositories: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const asked = approval.agents.filter((a) => a.workflows.length).flatMap(({ agent }) => repositories.map((repository) => ({ agent, repository })));
  // A few at a time: at most 20 repositories, but up to 50 agents.
  for (let i = 0; i < asked.length; i += 10) {
    await Promise.all(asked.slice(i, i + 10).map(async ({ agent, repository }) => {
      const found = await defaultBranchForAgent(state, agent, repository);
      if (!found.ok) throw new Refusal(found.status, found.error, found.message, { agent, repository });
      out.set(`${agent} ${repository}`, found.branch);
    }));
  }
  return out;
}

async function putTeam(state: FactoryState, addon: string, who: Person, teamId: string, body: Record<string, unknown>): Promise<{ created: boolean; answer: unknown }> {
  for (const k of Object.keys(body)) if (!['name', 'members', 'repositories'].includes(k)) throw new Refusal(400, 'unknown_field', `an add-on may send name, members and repositories; not ${k.slice(0, 40)}`);
  const sent = repositoriesOf(body.repositories);
  const branches = await defaultBranches(state, plan(state, addon, who, teamId, body).approval, sent ?? []);

  // Asking GitHub took time: decide again on what is true now. From here to the last write nothing waits.
  const { approval, before, fields } = plan(state, addon, who, teamId, body);
  const now = new Date().toISOString();
  const repositories = sent ?? before?.repositories ?? [];
  const wanted: AgentJob[] = [];
  for (const { agent, workflows } of approval.agents) {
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

  const policies = new Map<string, AgentPolicy>();
  for (const agent of new Set([...approval.agents.map((a) => a.agent), ...stale.map((j) => j.agent)])) {
    if (!state.policies.has(agent)) continue;
    const policy = state.policies.get(agent);
    const had = policy.ciJobs ?? [];
    let jobs = had.filter((j) => { const key = jobKey({ ...j, agent }); return !staleKeys.has(key) || others.has(key); });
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
    if (approval.agents.some((a) => a.agent === agent && a.serveTeams) && !served.includes(teamId)) {
      served = [...served, teamId];
      if (!next.agents.includes(agent)) next.agents.push(agent);
    }
    const full = ciJobsIssue(jobs) ?? agentTeamsIssue(served);
    if (full) throw new Refusal(409, 'agent_full', `${agent}: ${full}`, { agent });
    if (served.length !== (policy.teams ?? []).length || jobs.length !== had.length || jobs.some((j, i) => j !== had[i])) {
      policies.set(agent, { ...withJobs(policy, jobs), ...(served.length ? { teams: served } : {}) });
    }
  }

  // The record goes first and names every entry that is about to exist, so after a crash the same request finishes it.
  const saved = recordOf(state, addon);
  saveTeam(state, addon, stale.length ? { ...next, jobs: [...next.jobs, ...stale] } : next);
  let team: Team;
  try {
    team = before ? state.teams!.update(teamId, fields) : state.teams!.create({ id: teamId, ...fields });
  } catch (err) {
    save(state, saved);
    if (err instanceof TeamStoreError) throw new Refusal(409, err.code, err.message);
    throw err;
  }
  ledger(state, 'factory', before ? 'TEAM_UPDATED' : 'TEAM_CREATED', who.actor, team);
  setPolicies(state, policies, who.actor);
  if (stale.length) saveTeam(state, addon, next);
  ledger(state, `addon:${addon}`, 'ADDON_TEAM_SET', who.actor, next);
  await recordChanged(state, [...policies.keys()], who.actor, `add-on ${addon} set up ${teamId}`);
  return { created: !before, answer: shown(state, next) };
}

async function deleteTeam(state: FactoryState, addon: string, who: Person, teamId: string): Promise<unknown> {
  storeOf(state).files?.assertWritable(addon);
  const record = recordOf(state, addon);
  const team = record.teams.find((t) => t.id === teamId);
  if (!team) throw new Refusal(404, 'team_not_found', `${addon} added no team ${teamId.slice(0, 64)}`);
  if (!mayManage(state, who, team)) throw new Refusal(403, 'not_your_team', 'only the person who added this team, its members and an admin may remove it');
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

/** One team as it is now: who is in it, which agents serve it, and the CI jobs the add-on added for it. */
function shown(state: FactoryState, t: SetupTeam): unknown {
  const team = state.teams?.get(t.id);
  return { id: t.id, name: team?.name ?? null, members: team?.members ?? [], agents: agentsServing(state, t.id), repositories: t.repositories, ciJobs: t.jobs, createdBy: t.createdBy, createdAt: t.createdAt };
}

const approvalShown = (state: FactoryState, addon: string, see: (t: SetupTeam) => boolean) => {
  const { approval, teams } = recordOf(state, addon);
  return { addon, approval: approval ?? null, teamsUsed: teams.length, teams: teams.filter(see).map((t) => shown(state, t)) };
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

async function changeApproval(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, addon: string, change: 'approve' | 'withdraw'): Promise<void> {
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
  if (change === 'withdraw') {
    if (was) {
      save(state, record);
      state.ledger.append({ timestamp: at, agentId: `addon:${addon}`, type: 'action', action: 'ADDON_SETUP_WITHDRAWN', actor });
    }
    return json(res, 200, approvalShown(state, addon, () => true));
  }
  const checked = addonSetupApproval(body);
  if (!checked.ok) throw new Refusal(400, 'invalid_approval', checked.message);
  for (const { agent } of checked.value.agents) {
    const problem = agentProblem(state, agent);
    if (problem) throw new Refusal(422, 'agent_not_eligible', problem, { agent });
  }
  save(state, { ...record, approval: { ...checked.value, approvedBy: actor, approvedAt: at } });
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
    await work(who);
  } catch (err) {
    if (err instanceof Refusal && err.status === 403) state.ledger.append({ timestamp: new Date().toISOString(), agentId: `addon:${addon}`, type: 'action', action: 'ADDON_SETUP_REFUSED', actor: caller, reason: err.code });
    throw err;
  }
}

export async function handleAddonSetup(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const approval = path.match(APPROVAL_PATH);
  const teams = path.match(TEAMS_PATH);
  const one = path.match(TEAM_PATH);
  if (!approval && !teams && !one) return false;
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

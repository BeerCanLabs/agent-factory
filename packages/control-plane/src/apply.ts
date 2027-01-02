/**
 * Applying an agent's configuration (DESIGN_AUTHORITY.md §6.14 SK4, §6.8 L3/L4; the Landlord's side).
 *
 * What runs is exactly the configuration: an image built from the agent's source at its commit plus each adopted skill
 * at its approved version's pinned commit, admitted and deployed. `runDeploy` is the one place that does it: the deploy
 * route calls it for a source change, and `applyConfig` calls it when the adopted skills change (an adoption, a removal,
 * a retirement). No code is ever loaded at runtime, and nothing needs a pull request.
 *
 * The Registrar decides what is admitted (`admit`) and the provider builds and provisions; this file sequences them and
 * records the outcome on the agent and in the ledger. The control plane is one process, so the "apply again" flags below
 * are in memory.
 */
import { SYSTEM_SERVICE_IDS, admissionOf, admit, beginAdmission, pinSource, recordAgentBuild, stateAfterRefusal, interruptedAdmission, type AgentRecord, type ConfigSkill } from '@beercanlabs/factory-registrar';
import { redactSecrets } from '@beercanlabs/factory-ledger';
import { AdmissionRefusedError, ownMindPrefix, SKILLS_MANIFEST_ENV, SKILLS_MANIFEST_PATH, type BuildProgress, type BuildSkill, type SourceRef } from '@beercanlabs/factory-property-manager';
import { type FactoryState } from './app.js';
import { recordConfig } from './config-store.js';
import { registryOf } from '@beercanlabs/factory-registrar';
import { skillRegistry } from './skills.js';
import { runActivationSmoke } from './smoke.js';

/** SK4: the skills to build into the agent's image: its configuration's adopted skills, each approved, unretired and pinned. */
export function buildSkillsFor(state: FactoryState, agentId: string): { ok: true; skills: BuildSkill[] } | { ok: false; error: 'skill_unavailable'; message: string } {
  const registry = skillRegistry(state);
  const skills: BuildSkill[] = [];
  for (const adopted of state.configs?.current(agentId)?.skills ?? []) {
    const rec = registry.get(adopted.id, adopted.version);
    if (!rec) {
      return { ok: false, error: 'skill_unavailable', message: `${adopted.id}@${adopted.version} is not registered; an agent can be built only with approved, unretired skills (SK1, SK6)` };
    }
    const usable = !rec.retired && rec.status !== 'rejected' && (rec.status === 'approved' || Boolean(rec.packageHash && rec.tests === 'passed'));
    if (!usable) {
      const why = rec.retired ? 'is retired' : `is ${rec.status}`;
      return { ok: false, error: 'skill_unavailable', message: `${adopted.id}@${adopted.version} ${why}; an agent can be built only with approved, unretired skills (SK1, SK6)` };
    }
    if (rec.packageHash) {
      skills.push({
        id: rec.id,
        version: rec.version,
        packageHash: rec.packageHash,
        repo: rec.repo || '',
        path: rec.path || '.',
        commit: rec.commit || rec.packageHash,
      });
    } else {
      skills.push({ id: rec.id, version: rec.version, repo: rec.repo, path: rec.path, commit: rec.commit });
    }
  }
  return { ok: true, skills };
}

const pins = (skills: ReadonlyArray<{ id: string; version: string }>): string =>
  [...skills].map((s) => `${s.id}@${s.version}`).sort().join(',');

/** True when the deployed image already contains exactly these skills. */
export const sameSkills = (a: ReadonlyArray<{ id: string; version: string }>, b: ReadonlyArray<{ id: string; version: string }>): boolean => pins(a) === pins(b);

export type DeployJob = {
  agent: AgentRecord;
  actor: string;
  source: SourceRef;
  skills: BuildSkill[];
  /** The agent's state before this deploy: what a refused build leaves it in. */
  previousState: AgentRecord['state'];
  /**
   * True when this deploy applies a skills change to a running agent (`applyConfig`), false for the deploy route.
   * An apply must not unpause an agent that someone paused for another reason, so the state it had is put back; and if
   * it fails after a good build, the agent goes back to that state too, because the image and compute it was running
   * are still in place. The deploy route keeps its old behavior: a deploy of a paused agent brings it online, and a
   * failure after the build leaves the agent in `ERROR`.
   */
  isApply: boolean;
};

export type DeployResult = 'deployed' | 'refused' | 'failed';

/** Called before the record names the new version: what the agent runs now, until the deploy has ended. */
export function keepLastGood(agent: AgentRecord): void {
  if (agent.lastGood) return; // a conversion kept it already, from before it changed the source
  const { artifact, deployedCommit, deployedSkills, deployedRuntime, deployedWorkspace, createdFrom, repo, commit } = agent;
  agent.lastGood = structuredClone({ artifact, deployedCommit, deployedSkills, deployedRuntime, deployedWorkspace, createdFrom, repo, commit });
}

/** Puts back what the agent ran before a deploy that did not succeed. */
export function restoreLastGood(agent: AgentRecord): void {
  if (!agent.lastGood) return;
  for (const key of ['deployedCommit', 'deployedSkills', 'deployedRuntime', 'deployedWorkspace', 'createdFrom', 'repo', 'commit'] as const) delete agent[key];
  Object.assign(agent, agent.lastGood);
  delete agent.lastGood;
  delete (agent as { pendingConfig?: unknown }).pendingConfig; // of a conversion that was cut off
}

/** A pause or isolation set while a deploy ran: the agent's state is `DEPLOYING` from the start, so anything else was set since. */
export const stoppedDuring = (agent: AgentRecord): boolean => agent.state === 'PAUSED' || agent.state === 'ISOLATED';

function row(state: FactoryState, agentId: string, action: string, actor: string, commit?: string, requestId?: string): void {
  state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action, actor, ...(commit ? { commit } : {}), ...(requestId ? { requestId } : {}) });
}

/**
 * Admits, builds, provisions and registers one agent's image (L3, L4), and records the outcome. The caller has already set
 * the agent `DEPLOYING` and saved it. Never throws: a refusal or a failure is recorded on the agent and in the ledger.
 */
/**
 * Agents with a deploy running. The agent's `state` says `DEPLOYING` too, but a pause or isolation set meanwhile replaces
 * it, and a second deploy must not start beside the first, so this is the record of whether one is running.
 */
const deploying = new WeakMap<FactoryState, Map<string, Promise<void>>>();
export const isDeploying = (state: FactoryState, agentId: string): boolean => deploying.get(state)?.has(agentId) === true;
/** Resolves when the deploy of this agent that runs now has ended; at once when there is none. */
export const deployEnded = async (state: FactoryState, agentId: string): Promise<void> => deploying.get(state)?.get(agentId);

export async function runDeploy(state: FactoryState, job: DeployJob): Promise<DeployResult> {
  let running = deploying.get(state);
  if (!running) deploying.set(state, (running = new Map()));
  let ended!: () => void;
  running.set(job.agent.id, new Promise((resolve) => (ended = resolve)));
  try {
    return await deploy(state, job);
  } finally {
    running.delete(job.agent.id);
    ended();
    // A skills change that arrived while this deploy ran (from either entry point) is applied now, so it is never dropped.
    applyQueued(state, job.agent.id);
  }
}

/** Starts the apply that came in while a deploy of this agent ran, if one did. For the code that ran that deploy. */
export function applyQueued(state: FactoryState, agentId: string): void {
  const next = applyAgain.get(state)?.get(agentId);
  if (!next) return;
  applyAgain.get(state)!.delete(agentId);
  try {
    const out = applyConfig(state, agentId, next.actor, `${next.reason} (queued)`, next.firstDeploy ? { firstDeploy: true } : {});
    if (out.status === 'started' || out.status === 'pending') void out.done.then(next.end);
    else next.end(out.status);
  } catch (err) {
    console.error(`[control-plane] could not start applying ${agentId}:`, err);
    next.end('failed');
  }
}

/** RT10: the workspace image, when this agent's own policy gives it a workspace. */
export function workspaceImageFor(state: FactoryState, agentId: string): string | undefined {
  return state.policies.has(agentId) && state.policies.get(agentId).workspace ? state.workspaceImage : undefined;
}

/**
 * The image an agent created from a configuration runs (CF6, SK4, TSK-272): the pinned shared runtime image itself, or,
 * when it has adopted skills, that image with the skills layered on by the provider's build. There is no agent source
 * to build, so nothing else is admitted. A provider without the build refuses, so no such agent runs without its skills.
 */
async function buildConfigured(
  state: FactoryState,
  agentId: string,
  skills: BuildSkill[],
  workspace: string | undefined,
  onBuild?: (build: BuildProgress) => void,
  sharedRuntime = state.sharedRuntime,
): Promise<string> {
  // RT10: an agent with a workspace runs the workspace image, which is the same runtime with git and build tools.
  const pin = sharedRuntime && workspace ? { ...sharedRuntime, image: workspace } : sharedRuntime;
  if (!pin) throw new Error('the shared runtime is not configured (FACTORY_RUNTIME_IMAGE and FACTORY_RUNTIME_COMMIT)');
  if (skills.length === 0) return pin.image;
  const build = state.deployProvider?.buildSkillsImage;
  if (!build) throw new Error('this deployment cannot build an image with skills on the shared runtime (skills_image_not_supported)');
  return build.call(state.deployProvider, agentId, { image: pin.image, commit: pin.commit, ...(workspace ? { workspace: true } : {}) }, skills, onBuild ? { onBuild } : undefined);
}

async function deploy(state: FactoryState, job: DeployJob): Promise<DeployResult> {
  const { agent, actor, source, skills, previousState } = job;
  const agentId = agent.id;
  const commit = source.commit;
  const dp = state.deployProvider!;
  // The pin may change while this runs (a rollout that supersedes another): what is recorded is what was deployed.
  const sharedRuntime = state.sharedRuntime;
  const ended = () => {
    delete agent.admission?.held;
    delete agent.lastGood;
    registryOf(state).save(agent);
  };
  const withSkills = skills.length > 0 ? ` with ${skills.length} skill(s)` : '';
  console.log(`[control-plane] Admission build for ${agentId} at ${commit}${withSkills}...`);
  const onBuild = (update: BuildProgress) => {
    const target = state.agents.get(agentId) ?? agent;
    target.builds = recordAgentBuild(target.builds, { ...update, commit });
    registryOf(state).save(target);
  };
  // Read once: a policy change while this builds is applied by the deploy that follows it.
  const workspace = agent.createdFrom === 'configuration' ? workspaceImageFor(state, agentId) : undefined;
  const outcome = await admit(source, {
    build: (src) =>
      agent.createdFrom === 'configuration'
        ? buildConfigured(state, agentId, skills, workspace, onBuild, sharedRuntime)
        : dp.buildImage(agentId, src, skills.length ? skills : undefined, { onBuild }),
    isRefusal: (err): err is AdmissionRefusedError => err instanceof AdmissionRefusedError,
    redact: (message) => redactSecrets(message, state.secretValues ?? []),
  });
  if (outcome.status === 'refused') {
    console.error(`[control-plane] Admission refused ${agentId}@${commit}: ${outcome.reason}: ${outcome.message}`);
    agent.admission = admissionOf(outcome);
    restoreLastGood(agent); // the deploy route re-pinned the source before the build
    // A refused new version leaves the running version in place (and a pause set while it built stays).
    if (!stoppedDuring(agent)) agent.state = stateAfterRefusal(agent, previousState);
    registryOf(state).save(agent);
    row(state, agentId, `AGENT_ADMISSION_REFUSED:${outcome.reason}`, actor, commit);
    return 'refused';
  }
  const imageUri = outcome.imageUri;
  /** Registers the image the agent ran before again; set while the compute may name the new one. */
  let registerPrevious: (() => Promise<void>) | undefined;
  try {
    keepLastGood(agent); // first: once the admission has ended, this is what says that a deploy runs
    // Still deploying: a save from here on must not lose the pause it started from (`held`).
    const held = agent.admission?.held;
    agent.admission = { ...admissionOf(outcome), ...(held ? { held } : {}) };
    row(state, agentId, 'AGENT_ADMITTED', actor, commit);
    console.log(`[control-plane] Provisioning identity for ${agentId}...`);
    const { identity, executionIdentity } = await dp.provisionIdentity(agentId, agent.requires, { memoryPrefix: ownMindPrefix(state.agents.values(), agent) });
    console.log(`[control-plane] Registering compute for ${agentId} with ${imageUri}...`);
    // SK4: the Landlord names where the skills manifest is; what the cartridge does with it is the cartridge's.
    const launchEnv = skills.length ? { [SKILLS_MANIFEST_ENV]: SKILLS_MANIFEST_PATH } : undefined;
    const prevArtifact = agent.artifact;
    const prevDeployedCommit = agent.deployedCommit;
    const prevDeployedSkills = agent.deployedSkills;
    const prevDeployedRuntime = agent.deployedRuntime ? { ...agent.deployedRuntime } : undefined;
    const prevLaunchEnv = agent.deployedSkills?.length ? { [SKILLS_MANIFEST_ENV]: SKILLS_MANIFEST_PATH } : undefined;

    const prevWorkspace = agent.deployedWorkspace;
    registerPrevious = async () => {
      if (!prevDeployedCommit || !prevArtifact) return;
      try {
        await dp.registerCompute(agentId, prevArtifact, agent.requires, identity, executionIdentity, agent.memoryPrefix ?? agentId, prevLaunchEnv, { workspace: Boolean(prevWorkspace) });
        delete agent.computeUncertain;
      } catch (rbErr) {
        console.error(`[control-plane] Rollback registerCompute failed for ${agentId}:`, rbErr);
      }
    };
    agent.computeUncertain = true;
    await dp.registerCompute(agentId, imageUri, agent.requires, identity, executionIdentity, agent.memoryPrefix ?? agentId, launchEnv, { workspace: Boolean(workspace) });
    agent.artifact = imageUri;
    if (workspace) agent.deployedWorkspace = workspace;
    else delete agent.deployedWorkspace;
    if (agent.createdFrom === 'configuration' && sharedRuntime) {
      agent.deployedRuntime = { repo: sharedRuntime.repo, commit: sharedRuntime.commit, image: sharedRuntime.image };
    }

    // Activation smoke gate (L4, TSK-281)
    const smokeRes = await runActivationSmoke(state, agent, skills, commit, actor);
    if (!smokeRes.ok) {
      console.error(`[control-plane] Activation smoke failed for ${agentId}@${commit}: ${smokeRes.error}`);
      if (prevDeployedCommit && prevArtifact) {
        await registerPrevious();
        agent.artifact = prevArtifact;
        agent.deployedCommit = prevDeployedCommit;
        agent.deployedSkills = prevDeployedSkills;
        if (prevWorkspace) agent.deployedWorkspace = prevWorkspace;
        else delete agent.deployedWorkspace;
        if (agent.createdFrom === 'configuration') {
          agent.deployedRuntime = prevDeployedRuntime;
          if (prevDeployedRuntime) {
            agent.repo = prevDeployedRuntime.repo;
            agent.commit = prevDeployedRuntime.commit;
          }
        } else if (agent.lastGood) {
          agent.repo = agent.lastGood.repo;
          agent.commit = agent.lastGood.commit;
        }
      } else {
        agent.artifact = '';
        delete agent.deployedCommit;
        delete agent.deployedSkills;
        delete agent.deployedRuntime;
        delete agent.deployedWorkspace;
        delete agent.computeUncertain;
      }
      if (!stoppedDuring(agent)) {
        if (!job.isApply) agent.state = 'ERROR';
        else agent.state = previousState;
      }
      ended();
      return 'failed';
    }

    const configuredSkills =
      (agent as { pendingConfig?: { skills?: ReadonlyArray<ConfigSkill> } }).pendingConfig?.skills ??
      state.configs?.current(agentId)?.skills ??
      [];
    const configSkillMap = new Map(configuredSkills.map((s) => [`${s.id}@${s.version}`, s]));
    agent.artifact = imageUri;
    agent.deployedCommit = commit;
    agent.deployedSkills = skills.map(({ id, version }) => {
      const c = configSkillMap.get(`${id}@${version}`);
      return c?.holds ? { id, version, holds: structuredClone(c.holds) } : { id, version };
    });
    if (agent.createdFrom === 'configuration' && sharedRuntime) {
      agent.repo = sharedRuntime.repo;
      agent.commit = sharedRuntime.commit;
      agent.deployedRuntime = {
        repo: sharedRuntime.repo,
        commit: sharedRuntime.commit,
        image: sharedRuntime.image,
      };
    } else if (agent.createdFrom !== 'configuration') {
      agent.repo = source.repo;
      agent.commit = commit;
    }
    registerPrevious = undefined;
    delete agent.computeUncertain;
    agent.provider = 'cloud';
    // SK6: an agent paused because it ran a skill is resumed once the image no longer has it.
    const resumed = agent.pausedForSkill !== undefined && !agent.deployedSkills.some((s) => s.id === agent.pausedForSkill);
    if (resumed) delete agent.pausedForSkill;
    // The state the deploy ends in. A pause set while it ran stays (the image may still have the skill; the queued apply
    // that follows rebuilds it). An apply puts back the pause the agent had. Otherwise the agent is online.
    const stoppedNow = stoppedDuring(agent);
    const heldBefore = job.isApply && (previousState === 'PAUSED' || previousState === 'ISOLATED');
    if (resumed) agent.state = previousState === 'ISOLATED' || agent.state === 'ISOLATED' ? 'ISOLATED' : 'SLEEPING';
    else if (!stoppedNow) agent.state = heldBefore ? previousState : 'SLEEPING'; // Officially online; a pause set meanwhile stays
    ended();
    row(state, agentId, 'AGENT_DEPLOYED', actor, commit);
    if (resumed) row(state, agentId, 'AGENT_RESUMED_AFTER_SKILL_CHANGE', actor, commit);
    return 'deployed';
  } catch (err) {
    console.error(`[control-plane] Deploy failed for ${agentId}:`, err);
    await registerPrevious?.();
    restoreLastGood(agent);
    // An apply that fails after a good build leaves the agent as it was: its image and compute are still in place.
    // The deploy route keeps `ERROR`.
    if (!stoppedDuring(agent)) {
      if (!job.isApply) agent.state = 'ERROR';
      else agent.state = previousState;
    }
    ended();
    row(state, agentId, 'AGENT_DEPLOY_FAILED', actor, commit);
    return 'failed';
  }
}

/** How a queued apply ended. */
export type QueuedResult = DeployResult | 'unchanged' | 'skipped';

export type ApplyOutcome =
  | { status: 'started'; done: Promise<DeployResult> }
  /** Queued behind the deploy that runs now; `done` resolves when the queued one has ended. */
  | { status: 'pending'; done: Promise<QueuedResult> }
  | { status: 'unchanged' | 'skipped' | 'failed'; reason: string };

type QueuedApply = { actor: string; reason: string; firstDeploy?: boolean; done: Promise<QueuedResult>; end: (result: QueuedResult) => void };

/** Agents whose configuration changed while a deploy was running: applied again when it ends. */
const applyAgain = new WeakMap<FactoryState, Map<string, QueuedApply>>();

/**
 * GAP-420: the states that show a never-deployed agent was admitted to run, so a runtime rollout may give it its first
 * deploy. An agent still held for policy and budget (`PENDING_BUDGET`, E7), not yet deployed by a person
 * (`PENDING_DEPLOY`), paused or isolated is never deployed by a rollout. House staff are never held in `PENDING_BUDGET`
 * (X1207), so this needs no separate staff rule.
 */
const FIRST_DEPLOY_STATES: ReadonlySet<string> = new Set(['SLEEPING', 'WORKING', 'ERROR']);

/**
 * Applies the agent's current configuration (SK4): when the skills it should run differ from the ones in the deployed
 * image, builds and deploys the new image. Does nothing for an agent that was never deployed (its first deploy builds
 * the skills in) unless `firstDeploy` is set (a runtime rollout, GAP-420), for a built-in agent, or when the image
 * already matches. A change that arrives during a deploy is applied when that deploy ends, so it is never dropped.
 */
export function applyConfig(
  state: FactoryState,
  agentId: string,
  actor: string,
  reason: string,
  opts: { firstDeploy?: boolean } = {},
): ApplyOutcome {
  const agent = state.agents.get(agentId);
  if (!agent) return { status: 'skipped', reason: 'unknown_agent' };
  if (agent.isBuiltin || SYSTEM_SERVICE_IDS.has(agent.id)) return { status: 'skipped', reason: 'builtin_agent' };
  if (agent.state === 'RETIRED_PENDING_PURGE' || agent.state === 'PURGED') return { status: 'skipped', reason: `agent_${agent.state.toLowerCase()}` };
  const requestId = `config:${agentId}:v${state.configs?.current(agentId)?.version ?? 0}`;

  if (agent.state === 'DEPLOYING' || isDeploying(state, agentId)) {
    let flags = applyAgain.get(state);
    if (!flags) applyAgain.set(state, (flags = new Map()));
    // GAP-420: a queued first deploy keeps its flag, so it is not dropped when it is replayed.
    const queued = flags.get(agentId);
    const firstDeploy = Boolean(opts.firstDeploy || queued?.firstDeploy);
    let end = queued?.end;
    const done = queued?.done ?? new Promise<QueuedResult>((resolve) => (end = resolve));
    flags.set(agentId, { actor, reason, ...(firstDeploy ? { firstDeploy } : {}), done, end: end! });
    return { status: 'pending', done };
  }
  // Never deployed: its first deploy builds the skills in. (Checked after the deploy-in-progress case above, so a skill
  // adopted while that first deploy builds is applied when it ends, not dropped.) GAP-420: a runtime rollout passes
  // `firstDeploy`, so a configuration agent with a configuration but no deployedCommit is deployed onto the new pin,
  // but only when its state shows it was admitted to run (never past the policy and budget gate, E7).
  if (!agent.deployedCommit) {
    if (!opts.firstDeploy) return { status: 'skipped', reason: 'not_deployed' };
    if (!FIRST_DEPLOY_STATES.has(agent.state)) return { status: 'skipped', reason: `not_deployed_${agent.state.toLowerCase()}` };
  }

  const built = buildSkillsFor(state, agentId);
  if (!built.ok) {
    row(state, agentId, 'AGENT_CONFIG_APPLY_FAILED', actor, undefined, requestId);
    console.error(`[control-plane] cannot apply ${agentId}: ${built.message}`);
    return { status: 'failed', reason: built.error };
  }
  // CF6: an agent created from a configuration runs the pinned runtime image; one with adopted skills runs it with the
  // skills layered on (TSK-272), built only by a provider that can, never from a repository as if it were a cartridge.
  const configured = agent.createdFrom === 'configuration';
  if (configured) {
    const runtimeMatches =
      Boolean(state.sharedRuntime) &&
      agent.deployedCommit === state.sharedRuntime!.commit &&
      (!agent.deployedRuntime ||
        (agent.deployedRuntime.repo === state.sharedRuntime!.repo &&
          agent.deployedRuntime.commit === state.sharedRuntime!.commit &&
          agent.deployedRuntime.image === state.sharedRuntime!.image));
    if (!agent.computeUncertain && sameSkills(agent.deployedSkills ?? [], built.skills) && runtimeMatches && agent.deployedWorkspace === workspaceImageFor(state, agentId)) {
      return { status: 'unchanged', reason: 'image_matches' };
    }
  } else {
    if (!agent.computeUncertain && sameSkills(agent.deployedSkills ?? [], built.skills)) {
      return { status: 'unchanged', reason: 'image_matches' };
    }
  }
  if (configured && !state.sharedRuntime) {
    row(state, agentId, 'AGENT_CONFIG_APPLY_SKIPPED', actor, undefined, requestId);
    return { status: 'skipped', reason: 'shared_runtime_not_configured' };
  }
  if (configured && built.skills.length > 0 && !state.deployProvider?.buildSkillsImage) {
    row(state, agentId, 'AGENT_CONFIG_APPLY_SKIPPED', actor, undefined, requestId);
    return { status: 'skipped', reason: 'skills_image_not_supported' };
  }

  if (!state.deployProvider) {
    row(state, agentId, 'AGENT_CONFIG_APPLY_SKIPPED', actor, undefined, requestId);
    return { status: 'skipped', reason: 'deploy_provider_not_configured' };
  }
  // L4 / E7: a policy owner must have set this agent's own policy, with a route, before it deploys.
  if (!state.policies.has(agentId) || state.policies.get(agentId).routes.length === 0) {
    row(state, agentId, 'AGENT_CONFIG_APPLY_SKIPPED', actor, undefined, requestId);
    return { status: 'skipped', reason: 'policy_required' };
  }
  // With an uncertain compute, what last ran is put back: a commit whose deploy failed is never deployed unattended.
  const pinned = agent.computeUncertain && agent.deployedCommit ? { commit: agent.deployedCommit } : {};
  const pin = configured ? ({ ok: true, source: { repo: state.sharedRuntime!.repo, commit: state.sharedRuntime!.commit } } as const) : pinSource(agent, pinned);
  if (!pin.ok) {
    row(state, agentId, 'AGENT_CONFIG_APPLY_SKIPPED', actor, undefined, requestId);
    return { status: 'skipped', reason: pin.error };
  }

  const previousState = agent.state;
  agent.state = 'DEPLOYING';
  agent.admission = beginAdmission(pin.source.commit, undefined, previousState);
  registryOf(state).save(agent);
  row(state, agentId, 'AGENT_CONFIG_APPLY_STARTED', actor, pin.source.commit, requestId);

  const done = runDeploy(state, { agent, actor, source: pin.source, skills: built.skills, previousState, isApply: true })
    .then((result) => {
      row(state, agentId, result === 'deployed' ? 'AGENT_CONFIG_APPLIED' : 'AGENT_CONFIG_APPLY_FAILED', actor, pin.source.commit, requestId);
      return result;
    })
    .catch((err): DeployResult => {
      console.error(`[control-plane] apply of ${agentId} failed:`, err);
      return 'failed';
    });
  return { status: 'started', done };
}

/** Applies in the background after a configuration change; a failure is logged and ledgered, never raised at the caller. */
export function triggerApply(state: FactoryState, agentId: string, actor: string, reason: string, opts: { firstDeploy?: boolean } = {}): void {
  try {
    const out = applyConfig(state, agentId, actor, reason, opts);
    if (out.status === 'started') void out.done;
  } catch (err) {
    console.error(`[control-plane] could not start applying ${agentId}:`, err);
  }
}


/**
 * #346: a deploy runs in this process's memory, so a control-plane restart mid-deploy kills it and leaves the persisted
 * agent `DEPLOYING` with its admission `building`, which `applyConfig` treats as "a deploy is running" forever. At
 * startup, every such agent is recovered: its last good image is still recorded (`deployedCommit` changes only when a
 * deploy succeeds), so it goes back to `SLEEPING`, or to the pause or isolation it had (a never-deployed agent to `ERROR`), the interrupted admission is
 * recorded as refused, what it ran before the deploy is put back when its smoke check had begun, a ledger row says so, and its configuration is applied again so it converges on the current
 * shared runtime. An agent that is not deploying but whose compute may name another image than its record (a rollback
 * that failed) is applied again too, once per start. Returns the ids of both.
 */
export function recoverInterruptedDeploys(state: FactoryState, opts: { reapply?: boolean } = {}): string[] {
  const recovered: string[] = [];
  const uncertain: string[] = [];
  for (const agent of state.agents.values()) {
    if (agent.state === 'RETIRED_PENDING_PURGE' || agent.state === 'PURGED' || isDeploying(state, agent.id)) continue;
    // `lastGood` too: a person may have paused the agent while its smoke check ran.
    // An admission that never ended too: a run that began and ended meanwhile replaced `DEPLOYING`.
    if (agent.state !== 'DEPLOYING' && !agent.lastGood && agent.admission?.status !== 'building') {
      if (agent.computeUncertain && agent.deployedCommit) uncertain.push(agent.id);
      continue;
    }
    const cutOff = agent.commit;
    restoreLastGood(agent);
    if (agent.commit !== cutOff) void recordConfig(state, agent.id, { actor: 'system:control-plane', reason: `deploy of ${cutOff} was cut off` });
    // What the compute names is not known: the apply below registers it again even when the record matches.
    if (agent.deployedCommit) agent.computeUncertain = true;
    const commit = agent.admission?.commit;
    if (!stoppedDuring(agent)) agent.state = agent.deployedCommit ? agent.admission?.held ?? 'SLEEPING' : 'ERROR';
    agent.admission = interruptedAdmission(commit ?? agent.deployedCommit ?? 'unknown');
    registryOf(state).save(agent);
    row(state, agent.id, 'AGENT_DEPLOY_INTERRUPTED', 'system:control-plane', commit);
    console.warn(`[control-plane] deploy of ${agent.id} was interrupted by a restart; now ${agent.state}`);
    recovered.push(agent.id);
  }
  if (opts.reapply !== false) {
    for (const id of recovered) if (state.agents.get(id)?.deployedCommit) triggerApply(state, id, 'system:control-plane', 'resume interrupted deploy');
    for (const id of uncertain) triggerApply(state, id, 'system:control-plane', 'register the recorded version again');
  }
  return [...recovered, ...uncertain];
}

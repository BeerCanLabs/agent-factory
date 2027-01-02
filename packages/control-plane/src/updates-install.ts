/**
 * "Install update" (§6.8 L3 to L5, GAP-526): deploys the release the factory offered, and nothing else.
 *
 * The offered release is one full commit. Installing it is an ordinary deploy: admitted, built, checked and only then
 * registered. The agent's record names the new commit and version once that deploy has succeeded. A run going on at
 * that moment finishes on the version it started with; the next one starts on the new one. A deploy that fails leaves
 * the agent, and its record, as they were.
 */
import { SYSTEM_SERVICE_IDS, beginAdmission, pinSource, registryOf, type AgentRecord } from '@beercanlabs/factory-registrar';
import { buildSkillsFor, isDeploying, runDeploy } from './apply.js';
import type { FactoryState } from './app.js';
import { recordConfig } from './config-store.js';
import { FULL_COMMIT, checkAgentUpdate } from './updates.js';

type Outcome = { status: number; body: Record<string, unknown> };
const refuse = (status: number, error: string, message: string): Outcome => ({ status, body: { error, message } });

export async function installOfferedUpdate(state: FactoryState, agent: AgentRecord, body: Record<string, unknown>, actor: string): Promise<Outcome> {
  if (agent.isBuiltin || SYSTEM_SERVICE_IDS.has(agent.id)) return refuse(400, 'builtin_agent', 'Built-in agents are deployed with the platform');
  const asked = (field: 'commit' | 'version', offered: string | undefined) => body[field] === undefined || (offered !== undefined && body[field] === offered);
  const notOffered = () => refuse(409, 'not_the_offered_release', 'Only the release the factory offers can be installed. Check for updates and try again.');

  // An offer without a full commit (made before offers were resolved, or when GitHub could not be read) is read again.
  if (!agent.offeredCommit || !FULL_COMMIT.test(agent.offeredCommit)) {
    if (body.commit !== undefined && body.commit !== agent.offeredCommit) return notOffered();
    const before = agent.offeredVersion;
    Object.assign(agent, await checkAgentUpdate(agent, process.env.FACTORY_AGENT_SOURCE_TOKEN, state.releaseFetch));
    registryOf(state).save(agent);
    if (before !== undefined && agent.offeredVersion !== before) return notOffered();
  } else if (!asked('commit', agent.offeredCommit)) return notOffered();
  if (!asked('version', agent.offeredVersion)) return notOffered();
  const commit = agent.offeredCommit;
  const version = agent.offeredVersion;
  if (!commit || !FULL_COMMIT.test(commit)) return refuse(409, 'no_commit_available', "The offered release's commit could not be read. Try again later.");
  if (commit === agent.deployedCommit) return refuse(409, 'no_update_available', 'The offered release is already installed');

  if (agent.state === 'DEPLOYING' || isDeploying(state, agent.id) || agent.state === 'RETIRED_PENDING_PURGE' || agent.state === 'PURGED') {
    return refuse(409, 'invalid_state', `Agent is ${agent.state}`);
  }
  const pin = pinSource(agent, { commit });
  if (!pin.ok) return refuse(pin.error === 'commit_required' ? 409 : 400, pin.error, pin.message);
  if (!state.policies.has(agent.id) || state.policies.get(agent.id).routes.length === 0) {
    return refuse(409, 'policy_required', 'Set the agent policy with at least one route before deploying');
  }
  if (!state.deployProvider) return refuse(501, 'deploy_provider_not_configured', 'No deploy provider bound. Configure a DeployProvider for your target cloud.');
  const built = buildSkillsFor(state, agent.id);
  if (!built.ok) return refuse(409, built.error, built.message);

  const previousState = agent.state;
  agent.state = 'DEPLOYING';
  agent.admission = beginAdmission(commit, undefined, previousState);
  // Fields of an update staged before this rule; nothing reads them as deployed any more.
  delete agent.pendingDrain;
  delete agent.stagedCommit;
  delete agent.stagedVersion;
  registryOf(state).save(agent);
  void runDeploy(state, { agent, actor, source: pin.source, skills: built.skills, previousState, isApply: true })
    .then(async (result) => {
      if (result !== 'deployed') return;
      agent.commit = commit;
      if (version) agent.installedVersion = version;
      agent.updateAvailable = false;
      registryOf(state).save(agent);
      await recordConfig(state, agent.id, { actor, reason: `update to ${version ?? commit}` });
    })
    .catch((err) => console.error(`[control-plane] update of ${agent.id} failed:`, err));
  return { status: 202, body: { ok: true, status: 'deploying', agentId: agent.id, commit, version } };
}

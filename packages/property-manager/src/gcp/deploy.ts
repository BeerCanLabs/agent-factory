import type { BuildOptions, BuildSkill, ComputeOptions, DeployProvider, PurgeComputeResult, RuntimeBase, SourceRef } from '../runtime.js';
import { buildAgentImage, buildSkillsImage, readAgentBuild } from './cloudbuild.js';
import { deleteAgentServiceAccount, provisionAgentServiceAccount } from './iam.js';
import { deleteAgentJob, readAgentRunLogs, registerAgentJob } from './cloudrun.js';

export function gcpDeployProvider(): DeployProvider {
  return {
    rolloutsAtOnce: 4,
    async buildImage(agentId: string, source: SourceRef, skills?: BuildSkill[], opts?: BuildOptions): Promise<string> {
      return buildAgentImage(agentId, source, { skills, onBuild: opts?.onBuild });
    },

    async buildSkillsImage(agentId: string, base: RuntimeBase, skills: BuildSkill[], opts?: BuildOptions): Promise<string> {
      return buildSkillsImage(agentId, base, skills, { onBuild: opts?.onBuild });
    },

    async provisionIdentity(agentId: string, secrets: string[], opts?: { memoryPrefix?: string }): Promise<{ identity: string; executionIdentity?: string }> {
      const saEmail = await provisionAgentServiceAccount(agentId, secrets, { memoryPrefix: opts?.memoryPrefix });
      return { identity: saEmail };
    },

    async provisionHelperCompute(computeId: string, imageUri: string): Promise<void> {
      const saEmail = await provisionAgentServiceAccount(computeId, [], { memory: false });
      await registerAgentJob(computeId, imageUri, [], saEmail, computeId, { FACTORY_MEMORY: 'false' });
    },

    async registerCompute(
      agentId: string,
      imageUri: string,
      secrets: string[],
      identity: string,
      _executionIdentity?: string,
      memoryPrefix?: string,
      launchEnv?: Record<string, string>,
      opts?: ComputeOptions,
    ): Promise<void> {
      await registerAgentJob(agentId, imageUri, secrets, identity, memoryPrefix ?? agentId, launchEnv, { workspace: opts?.workspace });
    },

    readRunLogs(agentId, taskHandle, opts) {
      return readAgentRunLogs(agentId, taskHandle, opts);
    },

    readBuild(agentId, buildId, opts) {
      return readAgentBuild(agentId, buildId, opts);
    },

    async purgeCompute(agentId: string): Promise<PurgeComputeResult> {
      const deregisteredTaskDefinitions = await deleteAgentJob(agentId);
      const deletedRoles = await deleteAgentServiceAccount(agentId);
      return {
        deletedRoles,
        deregisteredTaskDefinitions,
        deletedImageTags: [],
      };
    },
  };
}

import type { BuildOptions, BuildSkill, ComputeOptions, DeployProvider, PurgeComputeResult, RuntimeBase, SourceRef } from '../runtime.js';
import { buildAgentImage, buildSkillsImage, readAgentBuild } from './codebuild.js';
import { deleteAgentRoles, listAgentTaskRoleIds, provisionAgentRoles, readAgentTaskRole, reconcileAgentTaskRole, retireAgentTaskRole } from './iam.js';
import { deregisterAgentTaskDefinitions, readAgentRunLogs, registerAgentTaskDefinition } from './ecs.js';
import { deleteAgentEcrImages } from './ecr.js';

export function awsDeployProvider(): DeployProvider {
  return {
    // #336: the SDK clients retry a throttled call only their default two times, and with those defaults a whole fleet at once
    // still ended in "Rate exceeded".
    rolloutsAtOnce: 2,
    async buildImage(agentId: string, source: SourceRef, skills?: BuildSkill[], opts?: BuildOptions): Promise<string> {
      return buildAgentImage(agentId, source, { skills, onBuild: opts?.onBuild });
    },

    async buildSkillsImage(agentId: string, base: RuntimeBase, skills: BuildSkill[], opts?: BuildOptions): Promise<string> {
      return buildSkillsImage(agentId, base, skills, { onBuild: opts?.onBuild });
    },

    async provisionIdentity(agentId: string, secrets: string[], opts?: { memoryPrefix?: string }): Promise<{ identity: string; executionIdentity?: string }> {
      const { taskRoleArn, executionRoleArn } = await provisionAgentRoles(agentId, secrets, { memoryPrefix: opts?.memoryPrefix });
      return { identity: taskRoleArn, executionIdentity: executionRoleArn };
    },

    readIdentity: (agentId: string, opts?: { memoryPrefix?: string }) => readAgentTaskRole(agentId, opts),
    reconcileIdentity: (agentId: string, opts: { memoryPrefix?: string; narrow?: boolean }) => reconcileAgentTaskRole(agentId, opts),
    listIdentities: listAgentTaskRoleIds,
    retireIdentity: retireAgentTaskRole,

    async provisionHelperCompute(computeId: string, imageUri: string): Promise<void> {
      const { taskRoleArn, executionRoleArn } = await provisionAgentRoles(computeId, [], { memory: false });
      await registerAgentTaskDefinition(computeId, imageUri, [], taskRoleArn, executionRoleArn, computeId, { FACTORY_MEMORY: 'false' });
    },

    async registerCompute(
      agentId: string,
      imageUri: string,
      secrets: string[],
      identity: string,
      executionIdentity?: string,
      memoryPrefix?: string,
      launchEnv?: Record<string, string>,
      opts?: ComputeOptions,
    ): Promise<void> {
      await registerAgentTaskDefinition(agentId, imageUri, secrets, identity, executionIdentity ?? identity, memoryPrefix ?? agentId, launchEnv, { workspace: opts?.workspace });
    },

    readRunLogs(agentId, taskHandle, opts) {
      return readAgentRunLogs(agentId, taskHandle, opts);
    },

    readBuild(agentId, buildId, opts) {
      return readAgentBuild(agentId, buildId, opts);
    },

    async purgeCompute(agentId: string): Promise<PurgeComputeResult> {
      const deletedRoles = await deleteAgentRoles(agentId);
      const deregisteredTaskDefinitions = await deregisterAgentTaskDefinitions(agentId);
      const deletedImageTags = await deleteAgentEcrImages(agentId);
      return {
        deletedRoles,
        deregisteredTaskDefinitions,
        deletedImageTags,
      };
    },
  };
}

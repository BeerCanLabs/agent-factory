/**
 * RT10: the size of a container that has a workspace. Builds need more than a chat agent's container. Half of the memory
 * may hold files, because an agent's files are kept in memory (BR1): the copied repositories and what a build makes.
 */
/**
 * BR1: a workspace's container starts as root, in one small program that keeps the right to change user and no other. It
 * starts the agent as the usual user and the workspace's commands as another. Named here rather than left to the image, so
 * that an image without that program starts nothing, instead of running the agent as root. The same as in its Dockerfile.
 */
export const WORKSPACE_LAUNCH = {
  user: '0:0',
  entrypoint: ['/opt/factory/workspace/as-builder', '--launch', '/opt/factory/workspace/entry.sh'],
  command: ['node', '/opt/factory/workspace/start.mjs', 'python3', '-m', 'runtime'],
} as const;

export type WorkspaceSize = { cpuUnits: number; memoryMiB: number; tmpMiB: number };

/** What both clouds accept for each size of processor, in MiB of memory. 1024 units are one processor. */
const MEMORY_FOR: Record<number, { from: number; to: number }> = {
  1024: { from: 2048, to: 4096 },
  2048: { from: 4096, to: 8192 },
  4096: { from: 8192, to: 16384 },
};

export function workspaceSize(env: NodeJS.ProcessEnv = process.env): WorkspaceSize {
  const cpuUnits = Number(env.FACTORY_WORKSPACE_CPU?.trim() || '1024');
  const memoryMiB = Number(env.FACTORY_WORKSPACE_MEMORY_MIB?.trim() || '4096');
  const fits = MEMORY_FOR[cpuUnits];
  if (!fits) throw new Error(`FACTORY_WORKSPACE_CPU must be ${Object.keys(MEMORY_FOR).join(', ')}, not ${env.FACTORY_WORKSPACE_CPU}`);
  if (!Number.isInteger(memoryMiB) || memoryMiB % 1024 !== 0 || memoryMiB < fits.from || memoryMiB > fits.to) {
    throw new Error(`FACTORY_WORKSPACE_MEMORY_MIB must be a multiple of 1024 from ${fits.from} to ${fits.to} with FACTORY_WORKSPACE_CPU ${cpuUnits}, not ${env.FACTORY_WORKSPACE_MEMORY_MIB}`);
  }
  return { cpuUnits, memoryMiB, tmpMiB: memoryMiB / 2 };
}

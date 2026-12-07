import { BatchDeleteImageCommand, ECRClient, ListImagesCommand } from '@aws-sdk/client-ecr';
import { AWS_SDK_TIMEOUT_MS, sendWithSdkTimeout } from './sdk-timeout.js';
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const defaultEcrClients = new Map<string, ECRClient>();

function sharedEcrClient(region: string | undefined): ECRClient {
  const key = region ?? '';
  let client = defaultEcrClients.get(key);
  if (!client) {
    client = new ECRClient({ region });
    defaultEcrClients.set(key, client);
  }
  return client;
}

/**
 * #726: the default `exec` speaks the ECR SDK, not an `aws` subprocess. It takes the argument lists the CLI took
 * (`ecr list-images`, `ecr batch-delete-image`) and answers the CLI's JSON; errors carry the SDK error name, which the
 * caller matches (`RepositoryNotFoundException`). The seam stays so tests keep their fakes.
 */
export async function sdkEcrExec(
  file: string,
  args: string[],
  client?: { send(command: any, options?: { abortSignal?: AbortSignal }): Promise<any> },
  timeoutMs = AWS_SDK_TIMEOUT_MS,
): Promise<{ stdout: string }> {
  if (file !== 'aws' || args[0] !== 'ecr') throw new Error(`unsupported call: ${file} ${args[0] ?? ''}`);
  const op = args[1];
  if (op !== 'list-images' && op !== 'batch-delete-image') throw new Error(`unsupported call: ecr ${op ?? ''}`);
  const value = (flag: string) => (args.indexOf(flag) >= 0 ? args[args.indexOf(flag) + 1] : undefined);
  const region = value('--region') ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  const ecr = client ?? sharedEcrClient(region);
  const repositoryName = value('--repository-name');
  const registryId = value('--registry-id');
  try {
    if (op === 'list-images') {
      const filter = (value('--filter') ?? '').split('=')[1] as 'TAGGED' | 'UNTAGGED' | undefined;
      const imageIds: unknown[] = [];
      let nextToken: string | undefined;
      do {
        const page = await sendWithSdkTimeout(
          'ECR ListImages',
          (abortSignal) =>
            ecr.send(
              new ListImagesCommand({ repositoryName, ...(registryId ? { registryId } : {}), ...(filter ? { filter: { tagStatus: filter } } : {}), ...(nextToken ? { nextToken } : {}) }),
              { abortSignal },
            ),
          timeoutMs,
        );
        imageIds.push(...(page.imageIds ?? []));
        nextToken = page.nextToken;
      } while (nextToken);
      return { stdout: JSON.stringify({ imageIds }) };
    }
    const i = args.indexOf('--image-ids');
    const ids: string[] = [];
    for (let j = i + 1; i >= 0 && j < args.length && !args[j].startsWith('--'); j++) ids.push(args[j]);
    const imageIds = ids.map((id) => (id.startsWith('imageDigest=') ? { imageDigest: id.slice('imageDigest='.length) } : { imageTag: id.replace(/^imageTag=/, '') }));
    const out = await sendWithSdkTimeout(
      'ECR BatchDeleteImage',
      (abortSignal) => ecr.send(new BatchDeleteImageCommand({ repositoryName, ...(registryId ? { registryId } : {}), imageIds }), { abortSignal }),
      timeoutMs,
    );
    return { stdout: JSON.stringify(out) };
  } catch (err: any) {
    throw new Error(`An error occurred (${err?.name ?? err?.Code ?? 'Error'}) when calling the ecr ${op} operation: ${err?.message ?? String(err)}`);
  }
}

/**
 * TSK-341 (GAP-250): Deletes ECR image tags matching the agent's builds.
 * Tags follow imageTagFor: <agentId>-<commit12> or <agentId>-<commit12>-<skillsHash12>.
 * Strict regex ensures purging `ada` NEVER deletes tags for `ada-helper`.
 */
export async function deleteAgentEcrImages(
  agentId: string,
  opts?: {
    ecrRepoUri?: string;
    exec?: (file: string, args: string[]) => Promise<{ stdout: string }>;
  }
): Promise<string[]> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(agentId)) {
    throw new Error(`Invalid agent ID for ECR image deletion: ${agentId}`);
  }
  const ecrRepoUri = opts?.ecrRepoUri ?? process.env.FACTORY_ECR_REPO_URI;
  if (!ecrRepoUri || !ecrRepoUri.trim()) {
    return [];
  }
  const exec = opts?.exec ?? sdkEcrExec;

  const slash = ecrRepoUri.lastIndexOf('/');
  const repositoryName = slash >= 0 ? ecrRepoUri.slice(slash + 1) : ecrRepoUri;

  let registryId: string | undefined;
  if (slash >= 0) {
    const host = ecrRepoUri.slice(0, slash);
    const m = host.match(/^([0-9]{12})\.dkr\.ecr\./);
    if (m) registryId = m[1];
  }

  const listArgs = [
    'ecr',
    'list-images',
    '--repository-name',
    repositoryName,
    '--filter',
    'tagStatus=TAGGED',
    '--output',
    'json',
  ];
  if (registryId) {
    listArgs.push('--registry-id', registryId);
  }
  const region = process.env.AWS_REGION;
  if (region) {
    listArgs.push('--region', region);
  }

  let listOutput: string;
  try {
    const res = await exec('aws', listArgs);
    listOutput = res.stdout;
  } catch (err: any) {
    if (/RepositoryNotFoundException/i.test(err?.message ?? '') || /RepositoryNotFoundException/i.test(err?.stderr ?? '')) {
      return [];
    }
    throw err;
  }

  let parsed: { imageIds?: Array<{ imageTag?: string }> } = {};
  try {
    parsed = JSON.parse(listOutput);
  } catch {
    return [];
  }

  const tagPattern = new RegExp(`^${escapeRegExp(agentId)}-[0-9a-f]{12}(?:-[0-9a-f]{12})?$`);
  const matchingTags = (parsed.imageIds ?? [])
    .map((img) => img.imageTag)
    .filter((t): t is string => typeof t === 'string' && tagPattern.test(t));

  if (matchingTags.length === 0) {
    return [];
  }

  const deletedTags: string[] = [];
  const CHUNK_SIZE = 100;
  for (let i = 0; i < matchingTags.length; i += CHUNK_SIZE) {
    const chunk = matchingTags.slice(i, i + CHUNK_SIZE);
    const deleteArgs = [
      'ecr',
      'batch-delete-image',
      '--repository-name',
      repositoryName,
      '--image-ids',
      ...chunk.map((tag) => `imageTag=${tag}`),
      '--output',
      'json',
    ];
    if (registryId) {
      deleteArgs.push('--registry-id', registryId);
    }
    if (region) {
      deleteArgs.push('--region', region);
    }
    try {
      const res = await exec('aws', deleteArgs);
      const delParsed = JSON.parse(res.stdout);
      const delList = (delParsed.imageIds ?? []).map((img: any) => img.imageTag).filter(Boolean);
      deletedTags.push(...delList);
    } catch (err: any) {
      if (/RepositoryNotFoundException/i.test(err?.message ?? '') || /RepositoryNotFoundException/i.test(err?.stderr ?? '')) {
        break;
      }
      throw err;
    }
  }

  return deletedTags;
}

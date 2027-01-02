import { DescribeImagesCommand, ECRClient } from '@aws-sdk/client-ecr';
import { sendWithSdkTimeout } from './sdk-timeout.js';

/** The ECR client these lookups use; tests pass a fake. */
export type EcrSend = { send(command: any, options?: { abortSignal?: AbortSignal }): Promise<any> };

const ECR_REPO = /^(\d{12})\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?\/([^:@\s]+)$/;
const DIGEST = /@sha256:[0-9a-f]{64}$/;
const clients = new Map<string, ECRClient>();

function clientFor(region: string): ECRClient {
  let client = clients.get(region);
  if (!client) clients.set(region, (client = new ECRClient({ region })));
  return client;
}

/** The digest `tag` points at in an ECR repository, or undefined when the repository has no such tag. Any other failure throws. */
export async function ecrTagDigest(repositoryUri: string, tag: string, opts: { ecr?: EcrSend } = {}): Promise<string | undefined> {
  const m = ECR_REPO.exec(repositoryUri);
  if (!m) throw new Error(`${repositoryUri} is not an ECR repository`);
  const ecr = opts.ecr ?? clientFor(m[2]);
  try {
    const out = await sendWithSdkTimeout('ECR DescribeImages', (abortSignal) =>
      ecr.send(new DescribeImagesCommand({ registryId: m[1], repositoryName: m[3], imageIds: [{ imageTag: tag }] }), { abortSignal }),
    );
    return out.imageDetails?.[0]?.imageDigest;
  } catch (err) {
    if ((err as { name?: string })?.name === 'ImageNotFoundException') return undefined;
    throw err;
  }
}

/** L4: `<repository>@sha256:...` for an image an agent's compute may name. A tag in ECR is resolved; anything else is refused. */
export async function pinnedEcrImage(image: string, opts: { ecr?: EcrSend } = {}): Promise<string> {
  if (DIGEST.test(image)) return image;
  const colon = image.lastIndexOf(':');
  const repository = image.slice(0, colon);
  if (colon < 0 || !ECR_REPO.test(repository)) throw new Error(`agent compute needs an image named by digest, or by a tag in this account's registry: ${image}`);
  const digest = await ecrTagDigest(repository, image.slice(colon + 1), opts);
  if (!digest) throw new Error(`the image ${image} is not in the registry`);
  return `${repository}@${digest}`;
}

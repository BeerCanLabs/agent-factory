import { GoogleAuth } from 'google-auth-library';

/** The authenticated client these lookups use; tests pass a fake. */
export type GcpRegistryClient = { request(opts: { url: string; method: 'GET' }): Promise<{ data?: any }> };

const AR_REPO = /^([a-z0-9-]+)-docker\.pkg\.dev\/([^/\s]+)\/([^/\s]+)\/([^:@\s]+)$/;
const DIGEST = /@sha256:[0-9a-f]{64}$/;
const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });

/** The digest `tag` points at in Artifact Registry, or undefined when there is no such tag. Any other failure throws. */
export async function arTagDigest(repositoryUri: string, tag: string, opts: { client?: GcpRegistryClient } = {}): Promise<string | undefined> {
  const m = AR_REPO.exec(repositoryUri);
  if (!m) throw new Error(`${repositoryUri} is not an Artifact Registry image`);
  const [, location, project, repository, image] = m;
  const client = opts.client ?? ((await auth.getClient()) as unknown as GcpRegistryClient);
  const url = `https://artifactregistry.googleapis.com/v1/projects/${project}/locations/${location}/repositories/${repository}/packages/${encodeURIComponent(image)}/tags/${encodeURIComponent(tag)}`;
  try {
    const { data } = await client.request({ url, method: 'GET' });
    const digest = /\/versions\/(sha256:[0-9a-f]{64})$/.exec(String(data?.version ?? ''))?.[1];
    if (!digest) throw new Error(`Artifact Registry returned no digest for ${repositoryUri}:${tag}`);
    return digest;
  } catch (err) {
    const e = err as { code?: number | string; response?: { status?: number } };
    if (Number(e.response?.status ?? e.code) === 404) return undefined;
    throw err;
  }
}

/** L4: `<image>@sha256:...` for an image an agent's job may name. A tag in Artifact Registry is resolved; anything else is refused. */
export async function pinnedArImage(image: string, opts: { client?: GcpRegistryClient } = {}): Promise<string> {
  if (DIGEST.test(image)) return image;
  const colon = image.lastIndexOf(':');
  const repository = image.slice(0, colon);
  if (colon < 0 || !AR_REPO.test(repository)) throw new Error(`an agent job needs an image named by digest, or by a tag in Artifact Registry: ${image}`);
  const digest = await arTagDigest(repository, image.slice(colon + 1), opts);
  if (!digest) throw new Error(`the image ${image} is not in the registry`);
  return `${repository}@${digest}`;
}

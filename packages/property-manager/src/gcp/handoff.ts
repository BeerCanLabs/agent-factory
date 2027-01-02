/**
 * The hand-off bucket between Cloud Build stages (DESIGN_AUTHORITY.md §6.8 L3; landing-zones/gcp/cloudbuild.tf), and the
 * account each stage runs as. The counterpart of ../aws/handoff.ts: the test stage gets links, never bucket access. Plain
 * REST with the control plane's own token, so the control plane can use it without a Google SDK.
 */
import { createHash } from 'node:crypto';
import { handoffBucket, newHandoffFolder, type BuildHandoff } from '../aws/handoff.js';

export type GcpBuildHandoff = BuildHandoff;

const METADATA = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default';
const LINK_SECONDS = 3600;
const encode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The accounts of the three stages. The landing zone names them after the publisher's, which the control plane is given. */
export function stageAccounts(env: NodeJS.ProcessEnv = process.env): { source: string; sandbox: string; publish: string } {
  const publish = env.FACTORY_BUILDER_SA;
  // Without an account of its own a build would run as the project's default one, which can do far more.
  if (!publish) throw new Error('FACTORY_BUILDER_SA environment variable is not set');
  const named = (over: string | undefined, suffix: string) => {
    if (over) return over;
    if (!publish.includes('-cb@')) throw new Error('the build stage accounts are not known: set FACTORY_SOURCE_BUILDER_SA and FACTORY_SANDBOX_BUILDER_SA');
    return publish.replace('-cb@', `-cb-${suffix}@`);
  };
  return { source: named(env.FACTORY_SOURCE_BUILDER_SA, 'source'), sandbox: named(env.FACTORY_SANDBOX_BUILDER_SA, 'sandbox'), publish };
}

/** Signature Version 4 in the query string, for one Cloud Storage object. `sign` returns the hex signature of the text. */
export async function presignGcs(
  req: { method: 'GET' | 'PUT'; bucket: string; key: string; account: string; headers?: Record<string, string> },
  sign: (text: string) => Promise<string>,
  now: Date = new Date(),
): Promise<string> {
  const host = 'storage.googleapis.com';
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const scope = `${stamp.slice(0, 8)}/auto/storage/goog4_request`;
  const headers = Object.entries({ host, ...req.headers }).sort(([a], [b]) => (a < b ? -1 : 1));
  const signed = headers.map(([k]) => k).join(';');
  const query = Object.entries({
    'X-Goog-Algorithm': 'GOOG4-RSA-SHA256',
    'X-Goog-Credential': `${req.account}/${scope}`,
    'X-Goog-Date': stamp,
    'X-Goog-Expires': String(LINK_SECONDS),
    'X-Goog-SignedHeaders': signed,
  }).map(([k, v]) => `${encode(k)}=${encode(v)}`).sort().join('&');
  const path = `/${req.bucket}/${req.key.split('/').map(encode).join('/')}`;
  const canonical = [req.method, path, query, ...headers.map(([k, v]) => `${k}:${v}`), '', signed, 'UNSIGNED-PAYLOAD'].join('\n');
  const text = ['GOOG4-RSA-SHA256', stamp, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
  return `https://${host}${path}?${query}&X-Goog-Signature=${await sign(text)}`;
}

export function gcsHandoff(opts: { bucket?: string; fetch?: typeof fetch; token?: () => Promise<string>; account?: () => Promise<string> } = {}): GcpBuildHandoff {
  const bucket = opts.bucket ?? handoffBucket();
  const request = opts.fetch ?? fetch;
  const metadata = async (path: string) => {
    const res = await request(`${METADATA}/${path}`, { headers: { 'Metadata-Flavor': 'Google' } });
    if (!res.ok) throw new Error(`GCP metadata request failed (${res.status})`);
    return res.text();
  };
  const token = opts.token ?? (async () => (JSON.parse(await metadata('token')) as { access_token: string }).access_token);
  const account = opts.account ?? (async () => (await metadata('email')).trim());
  const call = async (what: string, url: string, body: BodyInit, type: string) => {
    const res = await request(url, { method: 'POST', headers: { authorization: `Bearer ${await token()}`, 'content-type': type }, body });
    if (!res.ok) throw new Error(`${what} failed (${res.status})`);
    return (await res.json()) as Record<string, unknown>;
  };
  const link = async (method: 'GET' | 'PUT', key: string, headers?: Record<string, string>) => {
    const email = await account();
    return presignGcs({ method, bucket, key, account: email, headers }, async (text) => {
      const out = await call('signing a build link', `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(email)}:signBlob`, JSON.stringify({ payload: Buffer.from(text).toString('base64') }), 'application/json');
      return Buffer.from(String(out.signedBlob), 'base64').toString('hex');
    });
  };
  return {
    bucket,
    folder: newHandoffFolder,
    readUrl: (key) => link('GET', key),
    writeOnceUrl: (key) => link('PUT', key, { 'x-goog-if-generation-match': '0' }),
    async put(key, body) {
      await call('storing a build input', `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${encodeURIComponent(key)}`, new Uint8Array(body), 'application/octet-stream');
    },
  };
}

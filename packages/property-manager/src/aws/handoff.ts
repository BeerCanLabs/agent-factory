/**
 * The hand-off bucket between build stages (DESIGN_AUTHORITY.md §6.8 L3; landing-zones/aws/codebuild.tf). A stage that runs
 * submitted code has no access to the bucket: it gets a link to read one object, and one that can store one object once.
 */
import { randomUUID } from 'node:crypto';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export interface BuildHandoff {
  readonly bucket: string;
  /** A new folder for one build, e.g. `agents/<uuid>`. */
  folder(kind: 'agents' | 'skills'): string;
  readUrl(key: string): Promise<string>;
  /** Stores the object once: the uploader must send `If-None-Match: *`, and a second upload is refused. */
  writeOnceUrl(key: string): Promise<string>;
  put(key: string, body: Buffer): Promise<void>;
}

const LINK_SECONDS = 3600;
const PAYLOAD_HASH = 'x-amz-content-sha256';

/**
 * A link to one S3 object, signed by the SDK's own signer. Every header in `headers` is part of the signature, so a request
 * without it is refused.
 */
export async function s3Link(
  s3: S3Client,
  req: { method: 'GET' | 'PUT'; host: string; key: string; headers?: Record<string, string> },
  opts: { expiresIn?: number; signingDate?: Date } = {},
): Promise<string> {
  const path = `/${req.key.split('/').map(encodeURIComponent).join('/')}`;
  const own = new Set([PAYLOAD_HASH]);
  const signer = await s3.config.signer();
  // The client's signer is Signature Version 4, which can put the signature in the query; its declared type only names `sign`.
  const { query } = await (signer as unknown as { presign(request: object, options: object): Promise<{ query: Record<string, string> }> }).presign(
    { method: req.method, protocol: 'https:', hostname: req.host, path, query: {}, headers: { host: req.host, ...req.headers, [PAYLOAD_HASH]: 'UNSIGNED-PAYLOAD' } },
    { expiresIn: opts.expiresIn ?? LINK_SECONDS, ...(opts.signingDate ? { signingDate: opts.signingDate } : {}), unhoistableHeaders: own, unsignableHeaders: own },
  );
  return `https://${req.host}${path}?${new URLSearchParams(query)}`;
}

/** The bucket's name follows the mind bucket's, as codebuild.tf names it; FACTORY_BUILD_HANDOFF_BUCKET overrides it. */
export function handoffBucket(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.FACTORY_BUILD_HANDOFF_BUCKET;
  if (named) return named;
  const mind = (env.FACTORY_MIND_BUCKET ?? '').replace(/^(?:gcs|gs):\/\//, '');
  if (!mind.includes('-mind-')) throw new Error('the build hand-off bucket is not known: set FACTORY_BUILD_HANDOFF_BUCKET');
  return mind.replace('-mind-', '-build-handoff-');
}

export const newHandoffFolder = (kind: 'agents' | 'skills'): string => `${kind}/${randomUUID()}`;

export function s3Handoff(opts: { bucket?: string; region?: string; client?: S3Client } = {}): BuildHandoff {
  const bucket = opts.bucket ?? handoffBucket();
  const region = opts.region ?? process.env.AWS_REGION ?? 'us-east-1';
  const s3 = opts.client ?? new S3Client({ region });
  const host = `${bucket}.s3.${region}.amazonaws.com`;
  return {
    bucket,
    folder: newHandoffFolder,
    readUrl: (key) => s3Link(s3, { method: 'GET', host, key }),
    writeOnceUrl: (key) => s3Link(s3, { method: 'PUT', host, key, headers: { 'if-none-match': '*' } }),
    async put(key, body) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body }));
    },
  };
}

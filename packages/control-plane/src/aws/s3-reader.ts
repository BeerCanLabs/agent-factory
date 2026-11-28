/**
 * The control plane's read-side S3 access for start-up (agent-factory fast-start, GAP-288).
 *
 * The kernel packages (ledger, registrar) hold no cloud SDK (GAP-014) and read S3 through the AWS CLI unless a reader is
 * injected. A CLI call starts a Python interpreter: on the 0.5 vCPU control-plane task `aws s3 sync` of the 810 configuration
 * objects took 51 s and each `s3api list-objects-v2` of the ledger anchors about 5 s. This reader does the same reads over
 * one keep-alive SDK client, in parallel. It never writes, deletes, or tags anything.
 */
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import type { S3ObjectReader } from '@beercanlabs/factory-ledger';

/** The two commands used; tests pass a fake with the same shape. */
export type S3ReadClient = {
  send(command: ListObjectsV2Command | GetObjectCommand): Promise<{
    Contents?: Array<{ Key?: string; ETag?: string }>;
    IsTruncated?: boolean;
    NextContinuationToken?: string;
    Body?: { transformToString: (encoding?: string) => Promise<string> };
  }>;
};

export function sdkS3Reader(client?: S3ReadClient): S3ObjectReader {
  const s3: S3ReadClient =
    client ?? (new S3Client({ region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION, maxAttempts: 5 }) as unknown as S3ReadClient);
  const listObjects = async (bucket: string, prefix: string) => {
    const objects: Array<{ key: string; etag?: string }> = [];
    let token: string | undefined;
    do {
      const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ...(token ? { ContinuationToken: token } : {}) }));
      for (const o of page.Contents ?? []) if (o.Key) objects.push({ key: o.Key, ...(o.ETag ? { etag: o.ETag } : {}) });
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return objects;
  };
  return {
    listObjects,
    listKeys: async (bucket, prefix) => (await listObjects(bucket, prefix)).map((o) => o.key),
    async getText(bucket, key) {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!res.Body) throw new Error(`s3://${bucket}/${key}: empty response`);
      return res.Body.transformToString('utf-8');
    },
  };
}

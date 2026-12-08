/**
 * #726: the control plane's AWS access without an `aws` subprocess.
 *
 * The kernel packages (ledger, registrar, bouncer, inspector, property-manager) hold no cloud SDK (GAP-014) and talk to
 * AWS through an `AwsCli`-shaped seam: `(args) => Promise<stdout>`. Left to their defaults each call starts the Python
 * `aws` CLI, about 0.5 CPU-seconds apiece on the 0.5 vCPU task (bug #723). This is the seam implemented over the AWS SDK
 * v3: it takes the same argument lists the CLI took and answers the same JSON (S3, SQS and EventBridge share one service
 * model between the CLI and the SDK, so field names match), over keep-alive clients created on first use. The kernel
 * code, and its tests with their fakes, are unchanged.
 *
 * Only the operations the factory uses are served; anything else is an error, never a subprocess. Errors keep the CLI's
 * shape (`An error occurred (<Code>) when calling the <Op> operation: ...`) plus the HTTP status, because callers match
 * on `NoSuchKey`, `NotFound`, `PreconditionFailed`, `404` and `412`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';

export type AwsCli = (args: string[]) => Promise<string>;

/** The one method used; tests pass fakes with this shape. */
export type SdkClient = { send(command: any, options?: { abortSignal?: AbortSignal }): Promise<any> };

export type SdkAwsCliOptions = {
  region?: string;
  s3?: SdkClient;
  sqs?: SdkClient;
  events?: SdkClient;
  /** Per-call timeout; SQS long polls get their wait time on top. */
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 30_000;
const SYNC_CONCURRENCY = 16;
const DELETE_BATCH = 1000;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function need(args: string[], name: string): string {
  const v = flag(args, name);
  if (v === undefined) throw new Error(`missing ${name}`);
  return v;
}

function s3Uri(uri: string): { bucket: string; prefix: string } {
  const m = uri.match(/^s3:\/\/([^/]+)\/?(.*)$/);
  if (!m) throw new Error(`not an s3:// uri: ${uri}`);
  return { bucket: m[1], prefix: m[2] };
}

function cliError(op: string, err: unknown): Error {
  const e = err as { name?: string; Code?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  const code = e?.name ?? e?.Code ?? 'Error';
  const status = e?.$metadata?.httpStatusCode;
  const out = new Error(`An error occurred (${code}) when calling the ${op} operation: ${e?.message ?? String(err)}${status ? ` (HTTP ${status})` : ''}`);
  (out as { cause?: unknown }).cause = err;
  return out;
}

/** Parse `--flag val` and boolean flags from `s3 sync` / `s3 rm`, rejecting unsupported options rather than ignoring them. */
function parseS3Args(op: 'sync' | 'rm', args: string[], allowedBoolFlags: ReadonlySet<string>): { positionals: string[]; flags: Set<string> } {
  const positionals: string[] = [];
  const flags = new Set<string>();
  for (let i = 2; i < args.length; i++) {
    const a = args[i];
    if (a === '--region') {
      if (i + 1 >= args.length) throw new Error('missing --region');
      i++;
      continue;
    }
    if (a.startsWith('--')) {
      if (!allowedBoolFlags.has(a)) throw new Error(`unsupported AWS call: s3 ${op} ${a}`);
      flags.add(a);
      continue;
    }
    positionals.push(a);
  }
  return { positionals, flags };
}

export function sdkAwsCli(opts: SdkAwsCliOptions = {}): AwsCli {
  const region = opts.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || undefined;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let s3c = opts.s3;
  let sqsc = opts.sqs;
  let evc = opts.events;
  const s3 = () => (s3c ??= new S3Client({ region, maxAttempts: 5 }));
  const sqs = () => (sqsc ??= new SQSClient({ region, maxAttempts: 3 }));
  const events = () => (evc ??= new EventBridgeClient({ region, maxAttempts: 3 }));

  async function withTimeout<T>(op: string, extraMs: number, fn: (abortSignal: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    const limit = timeoutMs + extraMs;
    return await new Promise<T>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        const timeoutErr = Object.assign(new Error(`${op} timed out after ${limit}ms`), { name: 'TimeoutError' });
        abort.abort(timeoutErr);
        rejectPromise(cliError(op, timeoutErr));
      }, limit);
      fn(abort.signal).then(
        (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        (err) => {
          clearTimeout(timer);
          rejectPromise(cliError(op, err));
        },
      );
    });
  }

  async function send(client: SdkClient, op: string, command: unknown, extraMs = 0): Promise<any> {
    return withTimeout(op, extraMs, (abortSignal) => client.send(command, { abortSignal }));
  }

  async function getObjectBytes(bucket: string, key: string): Promise<{ meta: Record<string, unknown>; bytes: Uint8Array }> {
    return withTimeout('GetObject', 0, async (abortSignal) => {
      const res = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal });
      if (!res.Body) throw new Error(`s3://${bucket}/${key}: empty response`);
      const bytes: Uint8Array = await res.Body.transformToByteArray();
      const { Body: _body, ...meta } = res;
      return { meta, bytes };
    });
  }

  async function listAll(bucket: string, prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await send(s3(), 'ListObjectsV2', new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ...(token ? { ContinuationToken: token } : {}) }));
      for (const o of page.Contents ?? []) if (o.Key) keys.push(o.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }

  async function s3api(op: string, args: string[]): Promise<string> {
    switch (op) {
      case 'put-object': {
        const retainRaw = flag(args, '--object-lock-retain-until-date');
        const retainDate = retainRaw !== undefined ? new Date(retainRaw) : undefined;
        if (retainDate && Number.isNaN(retainDate.getTime())) {
          throw new Error(`invalid --object-lock-retain-until-date: ${retainRaw}`);
        }
        const out = await send(
          s3(),
          'PutObject',
          new PutObjectCommand({
            Bucket: need(args, '--bucket'),
            Key: need(args, '--key'),
            Body: readFileSync(need(args, '--body')),
            ...(flag(args, '--content-type') ? { ContentType: flag(args, '--content-type') } : {}),
            ...(flag(args, '--checksum-algorithm') ? { ChecksumAlgorithm: flag(args, '--checksum-algorithm') as 'SHA256' } : {}),
            ...(flag(args, '--if-none-match') ? { IfNoneMatch: flag(args, '--if-none-match') } : {}),
            ...(flag(args, '--object-lock-mode') ? { ObjectLockMode: flag(args, '--object-lock-mode') as 'COMPLIANCE' } : {}),
            ...(retainDate ? { ObjectLockRetainUntilDate: retainDate } : {}),
          }),
        );
        return JSON.stringify(out);
      }
      case 'get-object': {
        // The CLI's trailing positional is the output file; it is written only when the object was read.
        const outFile = args[args.length - 1];
        if (args.length % 2 === 0 || outFile.startsWith('--')) throw new Error('get-object needs an output file');
        const { meta, bytes } = await getObjectBytes(need(args, '--bucket'), need(args, '--key'));
        mkdirSync(dirname(outFile), { recursive: true });
        writeFileSync(outFile, bytes);
        return JSON.stringify(meta);
      }
      case 'head-object':
        return JSON.stringify(await send(s3(), 'HeadObject', new HeadObjectCommand({ Bucket: need(args, '--bucket'), Key: need(args, '--key') })));
      case 'delete-object':
        return JSON.stringify(await send(s3(), 'DeleteObject', new DeleteObjectCommand({ Bucket: need(args, '--bucket'), Key: need(args, '--key') })));
      case 'list-objects-v2': {
        // One page per call (the CLI with `--no-paginate`); every caller loops on NextContinuationToken itself.
        const max = flag(args, '--max-keys');
        const page = await send(
          s3(),
          'ListObjectsV2',
          new ListObjectsV2Command({
            Bucket: need(args, '--bucket'),
            ...(flag(args, '--prefix') !== undefined ? { Prefix: flag(args, '--prefix') } : {}),
            ...(flag(args, '--continuation-token') ? { ContinuationToken: flag(args, '--continuation-token') } : {}),
            ...(max ? { MaxKeys: Number(max) } : {}),
          }),
        );
        return JSON.stringify(page);
      }
      default:
        throw new Error(`unsupported AWS call: s3api ${op}`);
    }
  }

  /** `s3 sync s3://bucket/prefix <dir>`: download every object under the prefix, in parallel, keeping relative paths. */
  async function s3Sync(args: string[]): Promise<string> {
    const { positionals } = parseS3Args('sync', args, new Set(['--only-show-errors', '--no-progress']));
    const [src, dest] = positionals;
    if (positionals.length !== 2 || !src?.startsWith('s3://') || !dest || dest.startsWith('s3://')) {
      throw new Error('unsupported AWS call: s3 sync (only s3:// to a local directory)');
    }
    const { bucket, prefix } = s3Uri(src);
    const syncPrefix = prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix;
    const root = resolve(dest);
    const keys = (await listAll(bucket, syncPrefix)).filter((k) => !k.endsWith('/'));
    let next = 0;
    const worker = async () => {
      while (next < keys.length) {
        const key = keys[next++];
        const rel = key.slice(syncPrefix.length);
        const target = resolve(join(root, rel));
        if (!rel || !target.startsWith(root + sep)) throw new Error(`refusing to write outside ${root}: ${key}`);
        const { bytes } = await getObjectBytes(bucket, key);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, bytes);
      }
    };
    await Promise.all(Array.from({ length: Math.min(SYNC_CONCURRENCY, keys.length) }, worker));
    return '';
  }

  /** `s3 rm s3://bucket/prefix --recursive`: delete every object (a delete marker on a versioned bucket). */
  async function s3Rm(args: string[]): Promise<string> {
    const { positionals, flags } = parseS3Args('rm', args, new Set(['--recursive', '--only-show-errors', '--no-progress']));
    if (!flags.has('--recursive')) throw new Error('unsupported AWS call: s3 rm without --recursive');
    const { bucket, prefix } = s3Uri(positionals[0] ?? '');
    const keys = await listAll(bucket, prefix);
    for (let i = 0; i < keys.length; i += DELETE_BATCH) {
      const out = await send(
        s3(),
        'DeleteObjects',
        new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys.slice(i, i + DELETE_BATCH).map((Key) => ({ Key })), Quiet: true } }),
      );
      const failed = (out.Errors ?? []) as Array<{ Key?: string; Code?: string; Message?: string }>;
      if (failed.length) throw new Error(`An error occurred (${failed[0].Code ?? 'Error'}) when calling the DeleteObjects operation: ${failed.length} object(s) not deleted, first ${failed[0].Key}: ${failed[0].Message ?? ''}`);
    }
    return '';
  }

  return async (args) => {
    const [service, op] = args;
    if (service === 's3api') return s3api(op, args);
    if (service === 's3' && op === 'sync') return s3Sync(args);
    if (service === 's3' && op === 'rm') return s3Rm(args);
    if (service === 'sqs' && op === 'receive-message') {
      const waitRaw = flag(args, '--wait-time-seconds');
      const waitSeconds = waitRaw !== undefined ? Number(waitRaw) : 0;
      if (!Number.isFinite(waitSeconds) || waitSeconds < 0) throw new Error(`invalid --wait-time-seconds: ${waitRaw}`);
      const maxRaw = flag(args, '--max-number-of-messages');
      const maxMessages = maxRaw !== undefined ? Number(maxRaw) : undefined;
      if (maxMessages !== undefined && (!Number.isFinite(maxMessages) || maxMessages < 1)) throw new Error(`invalid --max-number-of-messages: ${maxRaw}`);
      const out = await send(
        sqs(),
        'ReceiveMessage',
        new ReceiveMessageCommand({
          QueueUrl: need(args, '--queue-url'),
          ...(maxMessages !== undefined ? { MaxNumberOfMessages: maxMessages } : {}),
          ...(waitSeconds ? { WaitTimeSeconds: waitSeconds } : {}),
        }),
        waitSeconds * 1000,
      );
      return JSON.stringify(out);
    }
    if (service === 'sqs' && op === 'delete-message') {
      await send(sqs(), 'DeleteMessage', new DeleteMessageCommand({ QueueUrl: need(args, '--queue-url'), ReceiptHandle: need(args, '--receipt-handle') }));
      return '';
    }
    if (service === 'events' && op === 'put-events') {
      const out = await send(events(), 'PutEvents', new PutEventsCommand({ Entries: JSON.parse(need(args, '--entries')) }));
      return JSON.stringify(out);
    }
    throw new Error(`unsupported AWS call: ${service} ${op}`);
  };
}

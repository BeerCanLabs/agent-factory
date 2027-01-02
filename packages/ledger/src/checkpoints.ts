import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { LedgerEvent } from './sanitize.js';

const execFileAsync = promisify(execFile);

export type Checkpoint = {
  fromSeq: number;
  toSeq: number;
  prevHash: string;
  hash: string;
  rows: Array<LedgerEvent & { seq: number; prevHash: string; hash: string }>;
};

export type CheckpointRef = { toSeq: number; hash: string };

/**
 * Read-side S3 access, injected by the deployment (the control plane passes one built on the AWS SDK). The kernel holds no
 * cloud SDK (GAP-014); without a reader it falls back to the AWS CLI, which costs seconds of Python start-up per call on a
 * small Fargate task.
 */
export type S3ObjectReader = {
  /** Every key under `prefix`, across pages. */
  listKeys(bucket: string, prefix: string): Promise<string[]>;
  /** Every object under `prefix` with its ETag, across pages (an object's ETag changes when its content does). */
  listObjects?(bucket: string, prefix: string): Promise<Array<{ key: string; etag?: string }>>;
  /** The object's body as UTF-8 text. */
  getText(bucket: string, key: string): Promise<string>;
};

export type CheckpointSink = {
  write(c: Checkpoint): Promise<void>;
  list(): Promise<CheckpointRef[]>;
  /** Optional: reads all chained row JSON lines in sequence order to hydrate an ephemeral local ledger file on boot. */
  readAllRows?(): Promise<string[]>;
  /** Everything shipped so far in one object beside the checkpoints, for a start that has to read it all. */
  writeMerged?(c: Checkpoint): Promise<void>;
  /** The seq the newest merged object reaches; 0 without one. */
  mergedTo?(): Promise<number>;
  /** The same rows, where the ledger's disk outlives the instance: read only for a closed segment (LG3), never to fill in a live file. */
  readCopy?(): Promise<string[]>;
};

/** `ckpt-<toSeq zero-padded>-<hash>.jsonl`: listing alone yields every anchor, no reads needed. */
function keyFor(c: Pick<Checkpoint, 'toSeq' | 'hash'>): string {
  return `ckpt-${String(c.toSeq).padStart(12, '0')}-${c.hash}.jsonl`;
}

function parseKey(name: string): CheckpointRef | undefined {
  const m = name.match(/ckpt-(\d{12})-([0-9a-f]{64})\.jsonl$/);
  return m ? { toSeq: Number(m[1]), hash: m[2] } : undefined;
}

const mergedKeyFor = (c: Pick<Checkpoint, 'toSeq' | 'hash'>) => keyFor(c).replace(/^ckpt-/, 'merged-');

/** The merged object that reaches furthest. */
function newestMerged(names: readonly string[]): { name: string; toSeq: number } | undefined {
  let best: { name: string; toSeq: number } | undefined;
  for (const name of names) {
    const m = name.match(/merged-(\d{12})-[0-9a-f]{64}\.jsonl$/);
    if (m && (!best || Number(m[1]) > best.toSeq)) best = { name, toSeq: Number(m[1]) };
  }
  return best;
}

/** A merged object's text, when it holds every row it says it does. */
function wholeMerged(text: string): boolean {
  try {
    const head = JSON.parse(text.slice(0, text.indexOf('\n'))) as Checkpoint;
    return extractRowsFromCheckpointBodies([text]).length === head.toSeq - head.fromSeq + 1;
  } catch {
    return false;
  }
}

/** The rows of a segment: from its newest merged object and the checkpoints after it, or from every checkpoint. */
async function rowsFromStore(refs: CheckpointRef[], names: readonly string[], read: (name: string) => Promise<string>): Promise<string[]> {
  const merged = newestMerged(names);
  if (merged) {
    const text = await read(merged.name).catch(() => '');
    if (wholeMerged(text)) return extractRowsFromCheckpointBodies([text, ...(await sideBySide(refs.filter((r) => r.toSeq > merged.toSeq), (r) => read(keyFor(r))))]);
    console.error('[ledger] the merged checkpoint is not whole; reading every checkpoint');
  }
  return extractRowsFromCheckpointBodies(await sideBySide(refs, (r) => read(keyFor(r))));
}

function body(c: Checkpoint): string {
  return `${JSON.stringify({ fromSeq: c.fromSeq, toSeq: c.toSeq, prevHash: c.prevHash, hash: c.hash })}\n${c.rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

function extractRowsFromCheckpointBodies(bodies: string[]): string[] {
  const bySeq = new Map<number, string>();
  for (const text of bodies) {
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    // First line is the checkpoint header ({ fromSeq, toSeq, prevHash, hash }); subsequent lines are ChainedEvent rows.
    for (let i = 1; i < lines.length; i++) {
      try {
        const parsed = JSON.parse(lines[i]) as { seq?: number; hash?: string };
        if (typeof parsed.seq === 'number' && typeof parsed.hash === 'string') {
          bySeq.set(parsed.seq, lines[i]);
        }
      } catch {
        // ignore malformed line
      }
    }
  }
  return [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, line]) => line);
}

/**
 * Hydrates `filePath` from `sink` when `filePath` does not exist yet (or is empty), such as `/tmp/ledger.jsonl`
 * on a cold Cloud Run container boot where WORM checkpoints are stored in GCS.
 */
export async function hydrateLedgerFromSink(filePath: string, sink: CheckpointSink | undefined): Promise<number> {
  if (!sink?.readAllRows) return 0;
  if (existsSync(filePath) && statSync(filePath).size > 0) return 0;
  const rows = await sink.readAllRows();
  if (!rows.length) return 0;
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${rows.join('\n')}\n`, { encoding: 'utf8' });
  return rows.length;
}

/** Local directory. For Compose and tests; not write-once unless the volume is. */
export class FileCheckpointSink implements CheckpointSink {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  async write(c: Checkpoint): Promise<void> {
    writeFileSync(join(this.dir, keyFor(c)), body(c), { flag: 'wx' });
  }

  async list(): Promise<CheckpointRef[]> {
    return readdirSync(this.dir)
      .map(parseKey)
      .filter((r): r is CheckpointRef => Boolean(r))
      .sort((a, b) => a.toSeq - b.toSeq);
  }

  async writeMerged(c: Checkpoint): Promise<void> {
    writeFileSync(join(this.dir, mergedKeyFor(c)), body(c), { flag: 'wx' });
  }

  async mergedTo(): Promise<number> {
    return newestMerged(readdirSync(this.dir))?.toSeq ?? 0;
  }

  async readAllRows(): Promise<string[]> {
    return rowsFromStore(await this.list(), readdirSync(this.dir), async (name) => readFileSync(join(this.dir, name), 'utf8'));
  }
}

export type AwsCli = (args: string[]) => Promise<string>;

/**
 * S3 bucket with Object Lock. Each checkpoint is written in COMPLIANCE mode, so nobody — including
 * the account root — can delete or overwrite it before the retention date.
 */
export class S3CheckpointSink implements CheckpointSink {
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly cli: AwsCli;

  private readonly reader?: S3ObjectReader;

  constructor(uri: string, private readonly retentionDays: number, cli?: AwsCli, reader?: S3ObjectReader) {
    this.reader = reader;
    const m = uri.match(/^s3:\/\/([^/]+)\/?(.*)$/);
    if (!m) throw new Error(`not an s3:// uri: ${uri}`);
    this.bucket = m[1];
    this.prefix = m[2] ? `${m[2].replace(/\/$/, '')}/` : '';
    this.cli =
      cli ??
      (async (args) => {
        const region = process.env.AWS_REGION ? ['--region', process.env.AWS_REGION] : [];
        return (await execFileAsync('aws', [...args, ...region, '--output', 'json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })).stdout;
      });
  }

  async write(c: Checkpoint): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'ckpt-'));
    const file = join(dir, 'body.jsonl');
    writeFileSync(file, body(c));
    const until = new Date(Date.now() + this.retentionDays * 86_400_000).toISOString();
    try {
      await this.cli([
        's3api',
        'put-object',
        '--bucket',
        this.bucket,
        '--key',
        `${this.prefix}${keyFor(c)}`,
        '--body',
        file,
        '--checksum-algorithm',
        'SHA256',
        '--object-lock-mode',
        'COMPLIANCE',
        '--object-lock-retain-until-date',
        until,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async readCopy(): Promise<string[]> {
    const refs = await this.list();
    return extractRowsFromCheckpointBodies(await sideBySide(refs, async (r) => {
      const key = `${this.prefix}${keyFor(r)}`;
      if (this.reader) return this.reader.getText(this.bucket, key);
      const dir = mkdtempSync(join(tmpdir(), 'ckpt-'));
      try {
        const file = join(dir, 'body.jsonl');
        await this.cli(['s3api', 'get-object', '--bucket', this.bucket, '--key', key, file]);
        return readFileSync(file, 'utf8');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }));
  }

  async list(): Promise<CheckpointRef[]> {
    const refs: CheckpointRef[] = [];
    if (this.reader) {
      for (const key of await this.reader.listKeys(this.bucket, `${this.prefix}ckpt-`)) {
        const r = parseKey(key);
        if (r) refs.push(r);
      }
      return refs.sort((a, b) => a.toSeq - b.toSeq);
    }
    let token: string | undefined;
    do {
      const out = JSON.parse(
        await this.cli([
          's3api',
          'list-objects-v2',
          '--bucket',
          this.bucket,
          '--prefix',
          `${this.prefix}ckpt-`,
          ...(token ? ['--continuation-token', token] : []),
        ]) || '{}',
      ) as { Contents?: Array<{ Key: string }>; NextContinuationToken?: string };
      for (const o of out.Contents ?? []) {
        const r = parseKey(o.Key);
        if (r) refs.push(r);
      }
      token = out.NextContinuationToken;
    } while (token);
    return refs.sort((a, b) => a.toSeq - b.toSeq);
  }
}

/** Run `read` over `items`, 16 at a time, keeping their order. */
async function sideBySide<A, B>(items: readonly A[], read: (item: A) => Promise<B>): Promise<B[]> {
  const out: B[] = [];
  let next = 0;
  const reader = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await read(items[i]);
  };
  await Promise.all(Array.from({ length: 16 }, reader));
  return out;
}

export type GcsCli = (args: string[]) => Promise<string>;

export type GcsCheckpointOptions = {
  fetch?: typeof fetch;
  getAccessToken?: () => Promise<string>;
  apiEndpoint?: string;
};

export const gcsEndpoint = (given?: string) => (given ?? process.env.GCS_API_ENDPOINT ?? 'https://storage.googleapis.com').replace(/\/$/, '');

let cachedGcsToken: { token: string; expiresAt: number } | undefined;

export async function defaultGcsAccessToken(fetchFn: typeof fetch = fetch): Promise<string> {
  if (process.env.GOOGLE_OAUTH_ACCESS_TOKEN) return process.env.GOOGLE_OAUTH_ACCESS_TOKEN.trim();
  if (cachedGcsToken && Date.now() < cachedGcsToken.expiresAt - 60_000) return cachedGcsToken.token;
  try {
    const res = await fetchFn('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      const data = (await res.json()) as { access_token: string; expires_in?: number };
      if (data.access_token) {
        cachedGcsToken = { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 300) * 1000 };
        return data.access_token;
      }
    }
  } catch {
    // Fall back to gcloud CLI on local developer machines
  }
  const { stdout } = await execFileAsync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' });
  return stdout.trim();
}

/**
 * GCS bucket with Retention Policy. Objects written here are protected
 * from deletion or modification by the bucket's retention period.
 * Uses native GCS JSON API in production (no `gcloud` binary required in containers, GAP-023),
 * or an injected `cli` runner for unit tests.
 */
export class GcsCheckpointSink implements CheckpointSink {
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly cli?: GcsCli;
  private readonly fetchFn: typeof fetch;
  private readonly tokenFn: () => Promise<string>;
  private readonly endpoint: string;

  constructor(uri: string, private readonly retentionDays: number, cli?: GcsCli, options?: GcsCheckpointOptions) {
    const m = uri.match(/^(?:gcs|gs):\/\/([^/]+)\/?(.*)$/);
    if (!m) throw new Error(`not a gcs:// or gs:// uri: ${uri}`);
    this.bucket = m[1];
    this.prefix = m[2] ? `${m[2].replace(/\/$/, '')}/` : '';
    this.cli = cli;
    this.fetchFn = options?.fetch ?? fetch;
    this.tokenFn = options?.getAccessToken ?? (() => defaultGcsAccessToken(this.fetchFn));
    this.endpoint = gcsEndpoint(options?.apiEndpoint);
  }

  async write(c: Checkpoint): Promise<void> {
    const content = body(c);
    if (this.cli) {
      const dir = mkdtempSync(join(tmpdir(), 'ckpt-'));
      const file = join(dir, 'body.jsonl');
      writeFileSync(file, content);
      try {
        const dest = `gs://${this.bucket}/${this.prefix}${keyFor(c)}`;
        await this.cli(['cp', file, dest]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      return;
    }
    await this.put(keyFor(c), content);
  }

  async writeMerged(c: Checkpoint): Promise<void> {
    if (!this.cli) await this.put(mergedKeyFor(c), body(c));
  }

  async mergedTo(): Promise<number> {
    return this.cli ? 0 : (newestMerged(await this.names('merged-'))?.toSeq ?? 0);
  }

  private async put(name: string, content: string): Promise<void> {
    const token = await this.tokenFn();
    const objectName = `${this.prefix}${name}`;
    // ifGenerationMatch=0 guarantees write-once semantics even before bucket retention lock
    const url = `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o?uploadType=media&ifGenerationMatch=0&name=${encodeURIComponent(objectName)}`;
    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-ndjson',
      },
      body: content,
    });
    if (!res.ok) {
      throw new Error(`GCS checkpoint write failed (${res.status})`);
    }
  }

  async list(): Promise<CheckpointRef[]> {
    const refs: CheckpointRef[] = [];
    if (this.cli) {
      try {
        const out = await this.cli(['ls', `gs://${this.bucket}/${this.prefix}ckpt-*`]);
        for (const line of out.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const r = parseKey(trimmed);
          if (r) refs.push(r);
        }
      } catch {
        /* Empty listing or non-existent prefix returns empty */
      }
      return refs.sort((a, b) => a.toSeq - b.toSeq);
    }

    for (const name of await this.names('ckpt-')) {
      const r = parseKey(name);
      if (r) refs.push(r);
    }
    return refs.sort((a, b) => a.toSeq - b.toSeq);
  }

  private async names(start: string): Promise<string[]> {
    const token = await this.tokenFn();
    const names: string[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ prefix: `${this.prefix}${start}` });
      if (pageToken) params.set('pageToken', pageToken);
      const res = await this.fetchFn(
        `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o?${params.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!res.ok) throw new Error(`GCS checkpoint list failed (${res.status})`);
      const json = (await res.json()) as { items?: Array<{ name?: string }>; nextPageToken?: string };
      for (const item of json.items ?? []) if (item.name) names.push(item.name.slice(this.prefix.length));
      pageToken = json.nextPageToken;
    } while (pageToken);
    return names;
  }

  async readAllRows(): Promise<string[]> {
    const refs = await this.list();
    if (!refs.length) return [];
    const bodies: string[] = [];
    if (this.cli) {
      for (const r of refs) {
        const out = await this.cli(['cat', `gs://${this.bucket}/${this.prefix}${keyFor(r)}`]);
        bodies.push(out);
      }
      return extractRowsFromCheckpointBodies(bodies);
    }
    const token = await this.tokenFn();
    return rowsFromStore(refs, await this.names('merged-'), async (name) => {
      const res = await this.fetchFn(
        `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o/${encodeURIComponent(`${this.prefix}${name}`)}?alt=media`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!res.ok) throw new Error(`GCS checkpoint download failed (${res.status})`);
      return res.text();
    });
  }
}

function fileWormDir(uri: string): string {
  return uri.slice('file://'.length);
}

function walkFiles(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const key = prefix ? `${prefix}/${name}` : name;
    if (statSync(path).isDirectory()) out.push(...walkFiles(path, key));
    else out.push(key);
  }
  return out;
}

/** Every object key under the ledger WORM URI, including later `segment-N/` prefixes. Read-only. */
export async function listLedgerWormKeys(uri: string | undefined, s3Reader?: S3ObjectReader, cli?: AwsCli): Promise<string[]> {
  if (!uri) return [];
  if (uri.startsWith('file://')) return walkFiles(fileWormDir(uri));
  if (uri.startsWith('s3://')) {
    const m = uri.match(/^s3:\/\/([^/]+)\/?(.*)$/);
    if (!m) throw new Error(`not an s3:// uri: ${uri}`);
    const bucket = m[1];
    const prefix = m[2] ? `${m[2].replace(/\/$/, '')}/` : '';
    if (s3Reader) return s3Reader.listKeys(bucket, prefix);
    const run =
      cli ??
      (async (args: string[]) => {
        const region = process.env.AWS_REGION ? ['--region', process.env.AWS_REGION] : [];
        return (await execFileAsync('aws', [...args, ...region, '--output', 'json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })).stdout;
      });
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const out = JSON.parse(
        await run([
          's3api',
          'list-objects-v2',
          '--bucket',
          bucket,
          '--prefix',
          prefix,
          ...(token ? ['--continuation-token', token] : []),
        ]) || '{}',
      ) as { Contents?: Array<{ Key: string }>; NextContinuationToken?: string };
      for (const o of out.Contents ?? []) keys.push(o.Key);
      token = out.NextContinuationToken;
    } while (token);
    return keys;
  }
  if (uri.startsWith('gcs://') || uri.startsWith('gs://')) {
    const m = uri.match(/^(?:gcs|gs):\/\/([^/]+)\/?(.*)$/);
    if (!m) return [];
    const prefix = m[2] ? `${m[2].replace(/\/$/, '')}/` : '';
    const token = await defaultGcsAccessToken();
    const keys: string[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ prefix });
      if (pageToken) params.set('pageToken', pageToken);
      const res = await fetch(`${gcsEndpoint()}/storage/v1/b/${encodeURIComponent(m[1])}/o?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error(`GCS checkpoint list failed (${res.status})`);
      const json = (await res.json()) as { items?: Array<{ name?: string }>; nextPageToken?: string };
      for (const item of json.items ?? []) if (item.name) keys.push(item.name);
      pageToken = json.nextPageToken;
    } while (pageToken);
    return keys;
  }
  throw new Error(`FACTORY_LEDGER_WORM_URI must be s3://, gcs://, gs:// or file://, got ${uri}`);
}

export function checkpointSinkFromEnv(env: NodeJS.ProcessEnv = process.env, s3Reader?: S3ObjectReader, cli?: AwsCli, gcs?: GcsCheckpointOptions): CheckpointSink | undefined {
  const uri = env.FACTORY_LEDGER_WORM_URI;
  if (!uri) return undefined;
  if (uri.startsWith('s3://')) return new S3CheckpointSink(uri, Number(env.FACTORY_LEDGER_RETENTION_DAYS || '365'), cli, s3Reader);
  if (uri.startsWith('gcs://') || uri.startsWith('gs://')) return new GcsCheckpointSink(uri, Number(env.FACTORY_LEDGER_RETENTION_DAYS || '365'), undefined, gcs);
  if (uri.startsWith('file://')) return new FileCheckpointSink(uri.slice('file://'.length));
  throw new Error(`FACTORY_LEDGER_WORM_URI must be s3://, gcs://, gs:// or file://, got ${uri}`);
}



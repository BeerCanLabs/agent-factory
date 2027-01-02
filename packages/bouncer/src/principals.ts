import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Principal } from '@beercanlabs/factory-auth';
import { StateFileDamagedError, writeFileAtomic, writeFileOnce } from '@beercanlabs/factory-ledger';

const execFileAsync = promisify(execFile);

export const SLUG_BODY = '(?!.*\\.\\.)[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?';
const EMAIL_LOCAL_ATOM = "[a-z0-9!#$%&'*+/=?^_`{|}~-]";
const EMAIL_LOCAL_DOT = "[a-z0-9.!#$%&'*+/=?^_`{|}~-]";
export const EMAIL_DOMAIN_BODY =
  '(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+';
export const EMAIL_BODY = `(?=.{3,254}$)(?!.*\\.\\.)${EMAIL_LOCAL_ATOM}(?:${EMAIL_LOCAL_DOT}{0,62}${EMAIL_LOCAL_ATOM})?@${EMAIL_DOMAIN_BODY}`;
export const SERVICE_BODY = '(?!.*\\.\\.)[a-z0-9](?:[a-z0-9._-]{0,246}[a-z0-9])?';
export const TOKEN_BODY = '(?!.*::)[a-z0-9](?:[a-z0-9._:-]{0,247}[a-z0-9])?';

const EMAIL_REGEX = new RegExp(`^${EMAIL_BODY}$`);
const EMAIL_DOMAIN_REGEX = new RegExp(`^${EMAIL_DOMAIN_BODY}$`);

/** Canonical user principal actor (`user:<slug>` up to 128-char slug, or `user:<lowercased-email>` up to 254-char RFC 5322 email). */
export const PRINCIPAL_ID = new RegExp(`^user:(?:${SLUG_BODY}|${EMAIL_BODY})$`);
/** Canonical service principal actor (`service:<name>`, length <= 256). */
export const SERVICE_PRINCIPAL_ID = new RegExp(`^service:${SERVICE_BODY}$`);

const VERSION_FILE = /^([1-9]\d*)\.json$/;

export type VersionedSnapshot<T> = {
  version: number;
  updatedAt: string;
  updatedBy: string;
  sha256: string;
  data: T;
};

/** `damaged`: the newest version could not be read, so this is the one before it, and changes are refused (R2). */
export type VersionedLoadState<T> = {
  snapshot: VersionedSnapshot<T> | undefined;
  maxSeenVersion: number;
  damaged?: string;
};

export interface VersionedDocBackend<T> {
  readonly description: string;
  loadLatest(): Promise<VersionedSnapshot<T> | undefined>;
  loadState?(): Promise<VersionedLoadState<T>>;
  write(snapshot: VersionedSnapshot<T>): Promise<void>;
}

export type AwsCliRunner = (args: string[]) => Promise<string>;

export type GcsDocBackendOptions = {
  maxAttempts?: number;
  retryDelayMs?: number;
  fetch?: typeof fetch;
  getAccessToken?: () => Promise<string>;
  apiEndpoint?: string;
};

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = sortDeep(v);
    }
    return out;
  }
  return value;
}

export function snapshotSha256(data: unknown): string {
  return createHash('sha256').update(JSON.stringify(sortDeep(data))).digest('hex');
}

class CorruptSnapshotError extends Error {}

/** True when a store failed to load because its document is damaged and there is no previous copy (not because it could not be reached). */
export function isDamagedDocument(err: unknown): boolean {
  for (let e = err, i = 0; e instanceof Error && i < 5; e = (e as { cause?: unknown }).cause, i++) if (e instanceof CorruptSnapshotError) return true;
  return false;
}

function parsePointer(ptrText: string): { version: number; sha256: string } {
  let ptr: { version?: unknown; sha256?: unknown };
  try {
    ptr = JSON.parse(ptrText) as { version?: unknown; sha256?: unknown };
  } catch {
    throw new CorruptSnapshotError('corrupt current.json pointer: invalid JSON');
  }
  if (
    typeof ptr?.version !== 'number' ||
    !Number.isInteger(ptr.version) ||
    ptr.version < 1 ||
    typeof ptr?.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(ptr.sha256)
  ) {
    throw new CorruptSnapshotError('corrupt current.json pointer');
  }
  return { version: ptr.version, sha256: ptr.sha256 };
}

function parseVerifiedSnapshot<T>(snapText: string, expectedVersion: number, expectedSha256: string): VersionedSnapshot<T> {
  let raw: VersionedSnapshot<T>;
  try {
    raw = JSON.parse(snapText) as VersionedSnapshot<T>;
  } catch {
    throw new CorruptSnapshotError(`corrupt snapshot ${expectedVersion}.json: invalid JSON`);
  }
  if (!raw || typeof raw !== 'object' || raw.version !== expectedVersion || typeof raw.sha256 !== 'string') {
    throw new CorruptSnapshotError(`corrupt snapshot ${expectedVersion}.json: invalid version metadata`);
  }
  if (raw.sha256 !== expectedSha256 || snapshotSha256(raw.data) !== expectedSha256) {
    throw new CorruptSnapshotError(`corrupt snapshot ${expectedVersion}.json: sha256 mismatch`);
  }
  return raw;
}

function readSnapshotDir<T>(dir: string): VersionedLoadState<T> {
  if (!existsSync(dir)) return { snapshot: undefined, maxSeenVersion: 0 };
  const entries = readdirSync(dir);
  let maxSeenVersion = 0;
  const versionFiles = new Set<number>();
  for (const name of entries) {
    const m = name.match(VERSION_FILE);
    if (!m) continue;
    const v = Number(m[1]);
    versionFiles.add(v);
    if (v > maxSeenVersion) maxSeenVersion = v;
  }
  const currentPath = join(dir, 'current.json');
  const hasCurrent = existsSync(currentPath);
  if (versionFiles.size === 0 && !hasCurrent) {
    return { snapshot: undefined, maxSeenVersion: 0 };
  }
  if (!hasCurrent) {
    throw new CorruptSnapshotError('corrupt snapshot store: missing current.json pointer');
  }
  const ptr = parsePointer(readFileSync(currentPath, 'utf8'));
  if (!versionFiles.has(ptr.version)) {
    throw new CorruptSnapshotError(`current.json points to missing or mismatched version ${String(ptr.version)}`);
  }
  const target = parseVerifiedSnapshot<T>(readFileSync(join(dir, `${ptr.version}.json`), 'utf8'), ptr.version, ptr.sha256);
  return { snapshot: target, maxSeenVersion: Math.max(maxSeenVersion, ptr.version) };
}

/**
 * What the stored documents have in common: numbered versions and a `current.json` naming one of them. The first load
 * lists everything. After that a load reads two documents at once, `current.json` and the version already held, and one
 * version more when the pointer has moved, so a reload costs the same however many versions are kept. The held version is
 * read again every time: one damaged in the store is refused, never served from memory. Anything unclear is loaded in
 * full again, which fails closed.
 */
abstract class PointerDocBackend<T> implements VersionedDocBackend<T> {
  abstract readonly description: string;
  private held?: { version: number; sha256: string; text?: string; state: VersionedLoadState<T> };
  private problem?: string;

  protected abstract loadAll(): Promise<VersionedLoadState<T>>;
  protected abstract writeAll(snapshot: VersionedSnapshot<T>): Promise<void>;
  /** One document's text; throws when it is missing or cannot be read. */
  protected abstract readText(name: string): Promise<string>;

  /** The version before the damaged one, when the store keeps a pointer to it. */
  protected async loadPrevious(): Promise<VersionedLoadState<T> | undefined> {
    return undefined;
  }

  private async loadAllOrPrevious(): Promise<VersionedLoadState<T>> {
    try {
      const state = await this.loadAll();
      this.problem = undefined;
      return state;
    } catch (err) {
      const previous = err instanceof CorruptSnapshotError ? await this.loadPrevious().catch(() => undefined) : undefined;
      if (!previous) throw err;
      const damaged = (err as Error).message;
      if (this.problem !== damaged) console.error(`[state] ${this.description} cannot be read (${damaged}); it was kept, using the previous copy, and changes to it are refused until it is repaired`);
      this.problem = damaged;
      return { ...previous, damaged };
    }
  }

  async loadState(): Promise<VersionedLoadState<T>> {
    const held = this.held;
    if (held) {
      try {
        const [pointer, text] = await Promise.all([this.readText('current.json'), this.readText(`${held.version}.json`)]);
        const ptr = parsePointer(pointer);
        if (ptr.version === held.version && ptr.sha256 === held.sha256) {
          if (text !== held.text) {
            parseVerifiedSnapshot<T>(text, ptr.version, ptr.sha256);
            held.text = text;
          }
          return structuredClone(held.state);
        }
        const snapshot = parseVerifiedSnapshot<T>(await this.readText(`${ptr.version}.json`), ptr.version, ptr.sha256);
        return this.hold({ snapshot, maxSeenVersion: Math.max(held.state.maxSeenVersion, ptr.version) });
      } catch {
        this.held = undefined;
      }
    }
    const state = await this.loadAllOrPrevious();
    // A damaged store is looked at in full every time, so a repair is seen.
    return state.damaged ? state : this.hold(state);
  }

  async loadLatest(): Promise<VersionedSnapshot<T> | undefined> {
    return (await this.loadState()).snapshot;
  }

  async write(snapshot: VersionedSnapshot<T>): Promise<void> {
    if (this.problem !== undefined) throw new StateFileDamagedError(this.description, this.problem);
    // Forgotten first: if the write fails, or loses to another, the next load looks at every version again.
    this.held = undefined;
    await this.writeAll(snapshot);
    this.hold({ snapshot: JSON.parse(JSON.stringify(snapshot)) as VersionedSnapshot<T>, maxSeenVersion: snapshot.version });
  }

  private hold(state: VersionedLoadState<T>): VersionedLoadState<T> {
    this.held = state.snapshot ? { version: state.snapshot.version, sha256: state.snapshot.sha256, state: structuredClone(state) } : undefined;
    return state;
  }
}

/**
 * Atomic local directory store (`<dir>/<version>.json` + `current.json`). A damaged document reads as the version before
 * it, which `current.json.prev` names, and refuses changes; with no such version it fails closed (R2, R8).
 */
export class FileDocBackend<T> extends PointerDocBackend<T> {
  readonly description: string;
  constructor(private readonly dir: string) {
    super();
    this.description = `file://${dir}`;
  }

  protected async loadAll(): Promise<VersionedLoadState<T>> {
    return readSnapshotDir<T>(this.dir);
  }

  protected async loadPrevious(): Promise<VersionedLoadState<T> | undefined> {
    const ptr = parsePointer(await this.readText('current.json.prev'));
    return { snapshot: parseVerifiedSnapshot<T>(await this.readText(`${ptr.version}.json`), ptr.version, ptr.sha256), maxSeenVersion: ptr.version };
  }

  protected async readText(name: string): Promise<string> {
    return readFileSync(join(this.dir, name), 'utf8');
  }

  protected async writeAll(snapshot: VersionedSnapshot<T>): Promise<void> {
    if (!Number.isInteger(snapshot.version) || snapshot.version < 1) {
      throw new Error(`invalid snapshot version: ${snapshot.version}`);
    }
    writeFileOnce(join(this.dir, `${snapshot.version}.json`), `${JSON.stringify(snapshot, null, 2)}\n`);
    writeFileAtomic(join(this.dir, 'current.json'), `${JSON.stringify({ version: snapshot.version, sha256: snapshot.sha256 })}\n`, { keepPrevious: true });
  }
}

/** S3 versioned document store via `aws` CLI subprocesses (no AWS SDK in kernel per GAP-014; R2, R8). */
export class S3CliDocBackend<T> extends PointerDocBackend<T> {
  readonly description: string;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly cli: AwsCliRunner;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;

  constructor(uri: string, cli?: AwsCliRunner, options?: { maxAttempts?: number; retryDelayMs?: number }) {
    super();
    const m = uri.match(/^s3:\/\/([^/]+)\/?(.*)$/);
    if (!m) throw new Error(`not an s3:// uri: ${uri}`);
    this.bucket = m[1];
    this.prefix = m[2] ? `${m[2].replace(/\/+$/, '')}/` : '';
    this.description = `s3://${this.bucket}/${this.prefix}`;
    this.maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
    this.retryDelayMs = Math.max(0, options?.retryDelayMs ?? 500);
    this.cli =
      cli ??
      (async (args) => {
        const region = process.env.AWS_REGION ? ['--region', process.env.AWS_REGION] : [];
        return (
          await execFileAsync('aws', [...args, ...region], {
            encoding: 'utf8',
            maxBuffer: 32 * 1024 * 1024,
            timeout: 30_000,
          })
        ).stdout;
      });
  }

  protected async loadAll(): Promise<VersionedLoadState<T>> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const dir = mkdtempSync(join(tmpdir(), 'bouncer-doc-load-'));
      try {
        let maxSeenVersion = 0;
        const versionKeys = new Map<number, string>();
        let currentKey: string | undefined;
        let continuationToken: string | undefined;
        do {
          const listArgs = ['s3api', 'list-objects-v2', '--no-paginate', '--bucket', this.bucket];
          if (this.prefix) listArgs.push('--prefix', this.prefix);
          if (continuationToken) listArgs.push('--continuation-token', continuationToken);
          listArgs.push('--output', 'json');
          const out = await this.cli(listArgs);
          const page = out.trim()
            ? (JSON.parse(out) as {
                Contents?: Array<{ Key?: string }>;
                IsTruncated?: boolean;
                NextContinuationToken?: string;
              })
            : {};
          for (const obj of page.Contents ?? []) {
            const key = obj.Key ?? '';
            if (!key.startsWith(this.prefix)) continue;
            const rel = key.slice(this.prefix.length);
            if (!rel || rel.includes('/')) continue;
            if (rel === 'current.json') {
              currentKey = key;
            } else {
              const vm = rel.match(VERSION_FILE);
              if (vm) {
                const v = Number(vm[1]);
                versionKeys.set(v, key);
                if (v > maxSeenVersion) maxSeenVersion = v;
              }
            }
          }
          continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (continuationToken);

        if (versionKeys.size === 0 && !currentKey) {
          return { snapshot: undefined, maxSeenVersion: 0 };
        }
        if (!currentKey) {
          throw new CorruptSnapshotError('corrupt snapshot store: missing current.json pointer');
        }
        const currentFile = join(dir, 'current.json');
        await this.cli(['s3api', 'get-object', '--bucket', this.bucket, '--key', currentKey, currentFile]);
        const ptr = parsePointer(readFileSync(currentFile, 'utf8'));
        const targetKey = versionKeys.get(ptr.version);
        if (!targetKey) {
          throw new CorruptSnapshotError(`current.json points to missing or mismatched version ${String(ptr.version)}`);
        }
        const versionFile = join(dir, `${ptr.version}.json`);
        await this.cli(['s3api', 'get-object', '--bucket', this.bucket, '--key', targetKey, versionFile]);
        const target = parseVerifiedSnapshot<T>(readFileSync(versionFile, 'utf8'), ptr.version, ptr.sha256);
        return { snapshot: target, maxSeenVersion: Math.max(maxSeenVersion, ptr.version) };
      } catch (err) {
        if (err instanceof CorruptSnapshotError) throw err;
        lastErr = err;
        if (attempt < this.maxAttempts && this.retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.retryDelayMs * 2 ** (attempt - 1)));
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    throw lastErr;
  }

  protected async readText(name: string): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'bouncer-doc-read-'));
    try {
      const file = join(dir, 'doc.json');
      await this.cli(['s3api', 'get-object', '--bucket', this.bucket, '--key', `${this.prefix}${name}`, file]);
      return readFileSync(file, 'utf8');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  protected async writeAll(snapshot: VersionedSnapshot<T>): Promise<void> {
    if (!Number.isInteger(snapshot.version) || snapshot.version < 1) {
      throw new Error(`invalid snapshot version: ${snapshot.version}`);
    }
    const dir = mkdtempSync(join(tmpdir(), 'bouncer-doc-put-'));
    try {
      const versionFile = join(dir, 'version.json');
      const currentFile = join(dir, 'current.json');
      writeFileSync(versionFile, `${JSON.stringify(snapshot, null, 2)}\n`);
      writeFileSync(currentFile, `${JSON.stringify({ version: snapshot.version, sha256: snapshot.sha256 })}\n`);
      await this.cli([
        's3api', 'put-object',
        '--bucket', this.bucket,
        '--key', `${this.prefix}${snapshot.version}.json`,
        '--body', versionFile,
        '--content-type', 'application/json',
        '--checksum-algorithm', 'SHA256',
        '--if-none-match', '*',
      ]);
      let pointerErr: unknown;
      for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
        try {
          await this.cli([
            's3api', 'put-object',
            '--bucket', this.bucket,
            '--key', `${this.prefix}current.json`,
            '--body', currentFile,
            '--content-type', 'application/json',
            '--checksum-algorithm', 'SHA256',
          ]);
          pointerErr = undefined;
          break;
        } catch (err) {
          pointerErr = err;
          if (attempt < this.maxAttempts && this.retryDelayMs > 0) {
            await new Promise((r) => setTimeout(r, this.retryDelayMs * 2 ** (attempt - 1)));
          }
        }
      }
      if (pointerErr !== undefined) throw pointerErr;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

let cachedBouncerGcsToken: { token: string; expiresAt: number } | undefined;

async function defaultBouncerGcsToken(fetchFn: typeof fetch = fetch): Promise<string> {
  if (process.env.GOOGLE_OAUTH_ACCESS_TOKEN) return process.env.GOOGLE_OAUTH_ACCESS_TOKEN.trim();
  if (cachedBouncerGcsToken && Date.now() < cachedBouncerGcsToken.expiresAt - 60_000) return cachedBouncerGcsToken.token;
  try {
    const res = await fetchFn('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      const data = (await res.json()) as { access_token: string; expires_in?: number };
      if (data.access_token) {
        cachedBouncerGcsToken = { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 300) * 1000 };
        return data.access_token;
      }
    }
  } catch {
    // Fall back to gcloud CLI on local developer machines
  }
  const { stdout } = await execFileAsync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8', timeout: 10_000 });
  return stdout.trim();
}

/** GCS versioned document store via native GCS JSON API (`ifGenerationMatch=0`, no cloud SDK in kernel per GAP-014; R2, R8, R12). */
export class GcsDocBackend<T> extends PointerDocBackend<T> {
  readonly description: string;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly tokenFn: () => Promise<string>;
  private readonly endpoint: string;

  constructor(uri: string, options?: GcsDocBackendOptions) {
    super();
    const m = uri.match(/^(?:gs|gcs):\/\/([^/]+)\/?(.*)$/);
    if (!m) throw new Error(`not a gs:// or gcs:// uri: ${uri}`);
    this.bucket = m[1];
    this.prefix = m[2] ? `${m[2].replace(/\/+$/, '')}/` : '';
    this.description = `gs://${this.bucket}/${this.prefix}`;
    this.maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
    this.retryDelayMs = Math.max(0, options?.retryDelayMs ?? 500);
    this.fetchFn = options?.fetch ?? fetch;
    this.tokenFn = options?.getAccessToken ?? (() => defaultBouncerGcsToken(this.fetchFn));
    this.endpoint = (options?.apiEndpoint ?? process.env.GCS_API_ENDPOINT ?? 'https://storage.googleapis.com').replace(/\/$/, '');
  }

  protected async loadAll(): Promise<VersionedLoadState<T>> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        const token = await this.tokenFn();
        let maxSeenVersion = 0;
        const versionKeys = new Map<number, string>();
        let currentKey: string | undefined;
        let pageToken: string | undefined;
        do {
          const params = new URLSearchParams();
          if (this.prefix) params.set('prefix', this.prefix);
          if (pageToken) params.set('pageToken', pageToken);
          const listRes = await this.fetchFn(
            `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o?${params.toString()}`,
            { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) },
          );
          if (!listRes.ok) throw new Error(`GCS doc list failed (${listRes.status})`);
          const data = (await listRes.json()) as { items?: Array<{ name?: string }>; nextPageToken?: string };
          for (const item of data.items ?? []) {
            const name = item.name ?? '';
            if (!name.startsWith(this.prefix)) continue;
            const rel = name.slice(this.prefix.length);
            if (!rel || rel.includes('/')) continue;
            if (rel === 'current.json') {
              currentKey = name;
            } else {
              const vm = rel.match(VERSION_FILE);
              if (vm) {
                const v = Number(vm[1]);
                versionKeys.set(v, name);
                if (v > maxSeenVersion) maxSeenVersion = v;
              }
            }
          }
          pageToken = data.nextPageToken;
        } while (pageToken);

        if (versionKeys.size === 0 && !currentKey) {
          return { snapshot: undefined, maxSeenVersion: 0 };
        }
        if (!currentKey) {
          throw new CorruptSnapshotError('corrupt snapshot store: missing current.json pointer');
        }

        const currentRes = await this.fetchFn(
          `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o/${encodeURIComponent(currentKey)}?alt=media`,
          { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) },
        );
        if (!currentRes.ok) throw new Error(`GCS doc download failed (${currentRes.status})`);
        const ptr = parsePointer(await currentRes.text());

        const targetKey = versionKeys.get(ptr.version);
        if (!targetKey) {
          throw new CorruptSnapshotError(`current.json points to missing or mismatched version ${String(ptr.version)}`);
        }

        const snapRes = await this.fetchFn(
          `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o/${encodeURIComponent(targetKey)}?alt=media`,
          { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) },
        );
        if (!snapRes.ok) throw new Error(`GCS doc download failed (${snapRes.status})`);
        const target = parseVerifiedSnapshot<T>(await snapRes.text(), ptr.version, ptr.sha256);
        return { snapshot: target, maxSeenVersion: Math.max(maxSeenVersion, ptr.version) };
      } catch (err) {
        if (err instanceof CorruptSnapshotError) throw err;
        lastErr = err;
        if (attempt < this.maxAttempts && this.retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.retryDelayMs * 2 ** (attempt - 1)));
        }
      }
    }
    throw lastErr;
  }

  protected async readText(name: string): Promise<string> {
    const res = await this.fetchFn(
      `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o/${encodeURIComponent(`${this.prefix}${name}`)}?alt=media`,
      { headers: { Authorization: `Bearer ${await this.tokenFn()}` }, signal: AbortSignal.timeout(30_000) },
    );
    if (!res.ok) throw new Error(`GCS doc download failed (${res.status})`);
    return res.text();
  }

  protected async writeAll(snapshot: VersionedSnapshot<T>): Promise<void> {
    if (!Number.isInteger(snapshot.version) || snapshot.version < 1) {
      throw new Error(`invalid snapshot version: ${snapshot.version}`);
    }
    const token = await this.tokenFn();
    const versionKey = `${this.prefix}${snapshot.version}.json`;
    const currentKey = `${this.prefix}current.json`;

    const vRes = await this.fetchFn(
      `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o?uploadType=media&ifGenerationMatch=0&name=${encodeURIComponent(versionKey)}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: `${JSON.stringify(snapshot, null, 2)}\n`,
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!vRes.ok) {
      throw new Error(`GCS doc write failed (${vRes.status}: PreconditionFailed)`);
    }

    const ptrBody = `${JSON.stringify({ version: snapshot.version, sha256: snapshot.sha256 })}\n`;
    let pointerErr: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        const cRes = await this.fetchFn(
          `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o?uploadType=media&name=${encodeURIComponent(currentKey)}`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: ptrBody,
            signal: AbortSignal.timeout(30_000),
          },
        );
        if (!cRes.ok) throw new Error(`GCS doc pointer write failed (${cRes.status})`);
        pointerErr = undefined;
        break;
      } catch (err) {
        pointerErr = err;
        if (attempt < this.maxAttempts && this.retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.retryDelayMs * 2 ** (attempt - 1)));
        }
      }
    }
    if (pointerErr !== undefined) throw pointerErr;
  }
}

export class MemoryDocBackend<T> implements VersionedDocBackend<T> {
  readonly description = 'memory://';
  private latest?: VersionedSnapshot<T>;

  async loadState(): Promise<VersionedLoadState<T>> {
    return {
      snapshot: this.latest ? structuredClone(this.latest) : undefined,
      maxSeenVersion: this.latest?.version ?? 0,
    };
  }

  async loadLatest(): Promise<VersionedSnapshot<T> | undefined> {
    return this.latest ? structuredClone(this.latest) : undefined;
  }

  async write(snapshot: VersionedSnapshot<T>): Promise<void> {
    if (this.latest && snapshot.version <= this.latest.version) {
      throw new Error(`snapshot version ${snapshot.version} already exists`);
    }
    this.latest = structuredClone(snapshot);
  }
}

export function docBackendFromUri<T>(
  uri: string | undefined,
  fallbackDir: string,
  cliOrOptions?: AwsCliRunner | { cli?: AwsCliRunner; gcs?: GcsDocBackendOptions },
): VersionedDocBackend<T> {
  const cli = typeof cliOrOptions === 'function' ? cliOrOptions : cliOrOptions?.cli;
  const gcs = typeof cliOrOptions === 'object' ? cliOrOptions?.gcs : undefined;
  const u = uri?.trim();
  if (!u) return new FileDocBackend<T>(fallbackDir);
  if (u.startsWith('s3://')) return new S3CliDocBackend<T>(u, cli);
  if (u.startsWith('gs://') || u.startsWith('gcs://')) return new GcsDocBackend<T>(u, gcs);
  if (u.startsWith('file://')) return new FileDocBackend<T>(u.slice('file://'.length));
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) throw new Error(`unsupported backend uri: ${u}`);
  return new FileDocBackend<T>(u);
}

export type IdpBinding = {
  idp: string;
  sub: string;
  email: string;
  firstSeenAt: string;
  lastSeenAt: string;
};

export type PreferredDm = {
  surface: string;
  setAt: string;
  setVia: string;
};

export type PrincipalRecord = {
  id: string;
  displayName: string;
  emails: string[];
  idpBindings: IdpBinding[];
  preferredDm?: PreferredDm;
  /** #1196: set when an admin retired the person. A retired person cannot sign in and their emails are free for reuse. */
  retiredAt?: string;
  retiredBy?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
};

export type PrincipalsDoc = { principals: PrincipalRecord[] };

export class DuplicatePrincipalEmailError extends Error {
  readonly status = 409;
  readonly code = 'duplicate_principal_email';
  constructor(readonly email: string, readonly existingPrincipalId: string) {
    super(`email '${email}' is already mapped to principal '${existingPrincipalId}'`);
    this.name = 'DuplicatePrincipalEmailError';
  }
}

export class DuplicatePrincipalIdError extends Error {
  readonly status = 409;
  readonly code = 'duplicate_principal_id';
  constructor(readonly principalId: string) {
    super(`principal '${principalId}' already exists`);
    this.name = 'DuplicatePrincipalIdError';
  }
}

export class PrincipalStoreUnavailableError extends Error {
  readonly status = 503;
  readonly code = 'principal_store_unavailable';
  constructor(cause?: unknown) {
    super(`principal store unavailable: ${cause instanceof Error ? cause.message : String(cause ?? 'unhealthy')}`);
    this.name = 'PrincipalStoreUnavailableError';
  }
}

export function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('email must be a string');
  const clean = raw.trim().toLowerCase();
  if (!EMAIL_REGEX.test(clean)) {
    throw new Error(`invalid email: ${JSON.stringify(raw)}`);
  }
  return clean;
}

export function normalizeDomain(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('domain must be a string');
  const clean = raw.trim().toLowerCase();
  if (!EMAIL_DOMAIN_REGEX.test(clean)) {
    throw new Error(`invalid domain: ${JSON.stringify(raw)}`);
  }
  return clean;
}

export function isValidUserPrincipalId(id: string): boolean {
  return typeof id === 'string' && PRINCIPAL_ID.test(id);
}

export type CreatePrincipalInput = {
  id?: string;
  displayName: string;
  /** Optional when `id` is set. A principal with no email cannot sign in until one is added. */
  emails?: string[];
  by: string;
};

export type RecordSignInInput = {
  idp: string;
  sub?: string;
  email: string;
  emailVerified?: boolean;
};

export type RecordSignInResult =
  | { ok: true; principal: Principal; record: PrincipalRecord; normalizedEmail: string }
  | { ok: true; principal: undefined; normalizedEmail: string }
  | { ok: false; reason: 'email_not_verified' | 'invalid_email' | 'invalid_idp' };

function cleanSlug(raw: string, maxLen: number): string {
  const collapsed = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, maxLen)
    .replace(/[^a-z0-9]+$/, '');
  return collapsed || 'user';
}

export function deriveSlugFromEmail(email: string, existing: ReadonlyMap<string, PrincipalRecord>): string {
  const [local, domain] = email.split('@');
  const base = cleanSlug(local, 120);
  if (!existing.has(`user:${base}`)) return `user:${base}`;
  const withDomain = cleanSlug(`${base}-${cleanSlug(domain, 120)}`, 124);
  if (!existing.has(`user:${withDomain}`)) return `user:${withDomain}`;
  const prefix = cleanSlug(base, 118);
  let i = 2;
  while (existing.has(`user:${prefix}-${i}`)) i++;
  return `user:${prefix}-${i}`;
}

/**
 * Versioned canonical principal directory (D2, D6, D32, R2, R8).
 * Maps each person (`user:<slug>` or `user:<email>`) to 1..N globally unique verified lowercased emails across IdPs.
 */
export class PrincipalStore {
  private byId = new Map<string, PrincipalRecord>();
  private byEmail = new Map<string, string>();
  private docVersion = 0;
  private unhealthy?: unknown;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => Date;

  private constructor(private readonly backend: VersionedDocBackend<PrincipalsDoc>, opts?: { now?: () => Date }) {
    this.now = opts?.now ?? (() => new Date());
  }

  /** `startDamaged`: a document that is damaged beyond its previous copy opens unhealthy (every use answers 503) instead of throwing. */
  static async open(backend: VersionedDocBackend<PrincipalsDoc> = new MemoryDocBackend(), opts?: { now?: () => Date; startDamaged?: boolean }): Promise<PrincipalStore> {
    const store = new PrincipalStore(backend, opts);
    try {
      await store.reload();
    } catch (err) {
      if (!opts?.startDamaged || !isDamagedDocument(err)) throw err;
    }
    return store;
  }

  static inMemory(opts?: { now?: () => Date }): PrincipalStore {
    return new PrincipalStore(new MemoryDocBackend(), opts);
  }

  get description(): string {
    return this.backend.description;
  }

  get healthy(): boolean {
    return this.unhealthy === undefined;
  }

  markUnhealthy(err: unknown): void {
    this.unhealthy = err ?? new Error('marked unhealthy');
  }

  private assertHealthy(): void {
    if (this.unhealthy !== undefined) throw new PrincipalStoreUnavailableError(this.unhealthy);
  }

  async reload(): Promise<void> {
    try {
      const state = this.backend.loadState
        ? await this.backend.loadState()
        : await (async () => {
            const snapshot = await this.backend.loadLatest();
            return { snapshot, maxSeenVersion: snapshot?.version ?? 0 };
          })();
      const snap = state.snapshot;
      const nextById = new Map<string, PrincipalRecord>();
      const nextByEmail = new Map<string, string>();
      for (const raw of snap?.data?.principals ?? []) {
        if (!raw || !isValidUserPrincipalId(raw.id) || nextById.has(raw.id)) {
          throw new Error(`invalid or duplicate principal id in store: ${JSON.stringify(raw?.id)}`);
        }
        if (typeof raw.displayName !== 'string' || !raw.displayName.trim()) {
          throw new Error(`invalid displayName on ${raw.id}`);
        }
        // Create already allows an explicit id with no email (a child speaker, for
        // example). Reload must accept the same records or a restart crashes closed.
        if (raw.retiredAt !== undefined && (typeof raw.retiredAt !== 'string' || typeof raw.retiredBy !== 'string')) {
          throw new Error(`principal ${raw.id} has invalid retirement fields`);
        }
        if (raw.emails !== undefined && !Array.isArray(raw.emails)) {
          throw new Error(`principal ${raw.id} has invalid emails`);
        }
        const emails: string[] = [];
        for (const e of raw.emails) {
          const norm = normalizeEmail(e);
          const owner = nextByEmail.get(norm);
          if (owner && owner !== raw.id) throw new DuplicatePrincipalEmailError(norm, owner);
          if (!emails.includes(norm)) {
            emails.push(norm);
            if (!raw.retiredAt) nextByEmail.set(norm, raw.id);
          }
        }
        let preferredDm: PreferredDm | undefined;
        if (raw.preferredDm !== undefined) {
          const p = raw.preferredDm as unknown as Record<string, unknown>;
          if (
            !p ||
            typeof p !== 'object' ||
            Array.isArray(p) ||
            typeof p.surface !== 'string' ||
            !p.surface.trim() ||
            p.surface.trim().length > 64 ||
            typeof p.setAt !== 'string' ||
            !p.setAt.trim() ||
            Number.isNaN(Date.parse(p.setAt)) ||
            typeof p.setVia !== 'string' ||
            !p.setVia.trim() ||
            p.setVia.trim().length > 128
          ) {
            throw new Error(`invalid preferredDm on ${raw.id}`);
          }
          preferredDm = { surface: p.surface.trim(), setAt: p.setAt.trim(), setVia: p.setVia.trim() };
        }
        nextById.set(raw.id, {
          ...structuredClone(raw),
          emails,
          idpBindings: Array.isArray(raw.idpBindings) ? structuredClone(raw.idpBindings) : [],
          ...(preferredDm ? { preferredDm } : {}),
        });
      }
      this.byId = nextById;
      this.byEmail = nextByEmail;
      this.docVersion = Math.max(snap?.version ?? 0, state.maxSeenVersion);
      this.unhealthy = undefined;
    } catch (err) {
      this.unhealthy = err;
      throw err;
    }
  }

  get(id: string): PrincipalRecord | undefined {
    this.assertHealthy();
    if (typeof id !== 'string') return undefined;
    const rec = this.byId.get(id.trim().toLowerCase());
    return rec ? structuredClone(rec) : undefined;
  }

  findByEmail(email: string): PrincipalRecord | undefined {
    this.assertHealthy();
    if (typeof email !== 'string') return undefined;
    const id = this.byEmail.get(email.trim().toLowerCase());
    if (!id) return undefined;
    const rec = this.byId.get(id);
    return rec ? structuredClone(rec) : undefined;
  }

  /** Active people only, unless `includeRetired` (#1196). */
  list(opts?: { includeRetired?: boolean }): PrincipalRecord[] {
    this.assertHealthy();
    return [...this.byId.values()]
      .filter((r) => opts?.includeRetired === true || !r.retiredAt)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((r) => structuredClone(r));
  }

  /** #1196: true when the email belongs to a retired person and no active person has taken it. */
  isRetiredEmail(email: string): boolean {
    this.assertHealthy();
    if (typeof email !== 'string') return false;
    const norm = email.trim().toLowerCase();
    if (this.byEmail.has(norm)) return false;
    for (const r of this.byId.values()) if (r.retiredAt && r.emails.includes(norm)) return true;
    return false;
  }

  /** #1196: mark a person retired. Their emails are released for reuse; the record and its id stay. */
  retire(id: string, by: string): Promise<PrincipalRecord> {
    return this.enqueue(async () => {
      this.assertHealthy();
      const target = this.byId.get(id.trim().toLowerCase());
      if (!target) throw new Error(`principal '${id}' not found`);
      const actor = by.trim();
      if (!actor) throw new Error('by actor is required');
      if (target.retiredAt) return structuredClone(target);
      const nowIso = this.now().toISOString();
      const next: PrincipalRecord = { ...structuredClone(target), retiredAt: nowIso, retiredBy: actor, version: target.version + 1, updatedAt: nowIso, updatedBy: actor };
      await this.commitRecord(next, actor, nowIso);
      return structuredClone(next);
    });
  }

  /** #1196: bring a retired person back. Refused when one of their emails now belongs to someone else. */
  restore(id: string, by: string): Promise<PrincipalRecord> {
    return this.enqueue(async () => {
      this.assertHealthy();
      const target = this.byId.get(id.trim().toLowerCase());
      if (!target) throw new Error(`principal '${id}' not found`);
      const actor = by.trim();
      if (!actor) throw new Error('by actor is required');
      if (!target.retiredAt) return structuredClone(target);
      for (const e of target.emails) {
        const owner = this.byEmail.get(e);
        if (owner && owner !== target.id) throw new DuplicatePrincipalEmailError(e, owner);
      }
      const nowIso = this.now().toISOString();
      const next: PrincipalRecord = { ...structuredClone(target), version: target.version + 1, updatedAt: nowIso, updatedBy: actor };
      delete next.retiredAt;
      delete next.retiredBy;
      await this.commitRecord(next, actor, nowIso);
      return structuredClone(next);
    });
  }

  create(input: CreatePrincipalInput): Promise<PrincipalRecord> {
    return this.enqueue(async () => {
      this.assertHealthy();
      const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
      if (!displayName || displayName.length > 256) throw new Error('displayName must be 1..256 characters');
      const by = typeof input.by === 'string' ? input.by.trim() : '';
      if (!by) throw new Error('by actor is required');
      const rawEmails = Array.isArray(input.emails) ? input.emails : [];
      const emails: string[] = [];
      for (const raw of rawEmails) {
        const norm = normalizeEmail(raw);
        const existingId = this.byEmail.get(norm);
        if (existingId) throw new DuplicatePrincipalEmailError(norm, existingId);
        if (!emails.includes(norm)) emails.push(norm);
      }
      if (emails.length === 0 && (input.id === undefined || String(input.id).trim() === '')) {
        throw new Error('at least one email is required when no explicit id is provided');
      }
      const id = input.id !== undefined ? input.id.trim().toLowerCase() : deriveSlugFromEmail(emails[0], this.byId);
      if (!isValidUserPrincipalId(id)) throw new Error(`invalid principal id '${id}': expected user:<slug> or user:<email>`);
      if (this.byId.has(id)) throw new DuplicatePrincipalIdError(id);

      const nowIso = this.now().toISOString();
      const record: PrincipalRecord = {
        id,
        displayName,
        emails,
        idpBindings: [],
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
        updatedBy: by,
      };
      await this.commitRecord(record, by, nowIso);
      return structuredClone(record);
    });
  }

  /** #434: an admin renames a principal (its friendly display name; the id never changes). */
  rename(id: string, displayName: string, by: string): Promise<PrincipalRecord> {
    return this.enqueue(async () => {
      this.assertHealthy();
      const target = this.byId.get(id.trim().toLowerCase());
      if (!target) throw new Error(`principal '${id}' not found`);
      const actor = by.trim();
      if (!actor) throw new Error('by actor is required');
      const name = displayName.trim();
      if (!name || name.length > 256) throw new Error('displayName must be 1..256 characters');
      if (target.displayName === name) return structuredClone(target);
      const nowIso = this.now().toISOString();
      const next: PrincipalRecord = { ...structuredClone(target), displayName: name, version: target.version + 1, updatedAt: nowIso, updatedBy: actor };
      await this.commitRecord(next, actor, nowIso);
      return structuredClone(next);
    });
  }

  /** #778: save the person's preferred DM surface on their canonical principal record. */
  setPreferredDm(
    id: string,
    input: { surface: string; setVia: string },
    by: string,
  ): Promise<{ before?: PreferredDm; after: PreferredDm; record: PrincipalRecord }> {
    return this.enqueue(async () => {
      this.assertHealthy();
      const target = this.byId.get(id.trim().toLowerCase());
      if (!target) throw new Error(`principal '${id}' not found`);
      const actor = by.trim();
      if (!actor) throw new Error('by actor is required');
      const surface = typeof input.surface === 'string' ? input.surface.trim() : '';
      if (!surface || surface.length > 64 || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(surface)) {
        throw new Error('preferredDm surface must be 1..64 safe identifier characters');
      }
      const setVia = typeof input.setVia === 'string' ? input.setVia.trim() : '';
      if (!setVia || setVia.length > 128) throw new Error('preferredDm setVia must be 1..128 characters');
      const nowIso = this.now().toISOString();
      const after: PreferredDm = { surface, setAt: nowIso, setVia };
      const before = target.preferredDm ? structuredClone(target.preferredDm) : undefined;
      const next: PrincipalRecord = {
        ...structuredClone(target),
        preferredDm: after,
        version: target.version + 1,
        updatedAt: nowIso,
        updatedBy: actor,
      };
      await this.commitRecord(next, actor, nowIso);
      return { ...(before ? { before } : {}), after, record: structuredClone(next) };
    });
  }

  addEmail(id: string, email: string, by: string): Promise<PrincipalRecord> {
    return this.enqueue(async () => {
      this.assertHealthy();
      const target = this.byId.get(id.trim().toLowerCase());
      if (!target) throw new Error(`principal '${id}' not found`);
      const actor = by.trim();
      if (!actor) throw new Error('by actor is required');
      const norm = normalizeEmail(email);
      const existingOwner = this.byEmail.get(norm);
      if (existingOwner && existingOwner !== target.id) {
        throw new DuplicatePrincipalEmailError(norm, existingOwner);
      }
      if (target.emails.includes(norm)) return structuredClone(target);

      const nowIso = this.now().toISOString();
      const next: PrincipalRecord = {
        ...structuredClone(target),
        emails: [...target.emails, norm],
        version: target.version + 1,
        updatedAt: nowIso,
        updatedBy: actor,
      };
      await this.commitRecord(next, actor, nowIso);
      return structuredClone(next);
    });
  }

  removeEmail(id: string, email: string, by: string): Promise<PrincipalRecord> {
    return this.enqueue(async () => {
      this.assertHealthy();
      const target = this.byId.get(id.trim().toLowerCase());
      if (!target) throw new Error(`principal '${id}' not found`);
      const actor = by.trim();
      if (!actor) throw new Error('by actor is required');
      const norm = normalizeEmail(email);
      if (!target.emails.includes(norm)) {
        throw new Error(`email '${norm}' is not mapped to principal '${target.id}'`);
      }
      if (target.emails.length <= 1) {
        throw new Error(`cannot remove the last email from principal '${target.id}'`);
      }
      const nowIso = this.now().toISOString();
      const next: PrincipalRecord = {
        ...structuredClone(target),
        emails: target.emails.filter((e) => e !== norm),
        idpBindings: target.idpBindings.filter((b) => b.email !== norm).map((b) => ({ ...b })),
        version: target.version + 1,
        updatedAt: nowIso,
        updatedBy: actor,
      };
      await this.commitRecord(next, actor, nowIso, norm);
      return structuredClone(next);
    });
  }

  async recordSignIn(input: RecordSignInInput): Promise<RecordSignInResult> {
    this.assertHealthy();
    if (input.emailVerified !== true) return { ok: false, reason: 'email_not_verified' };
    const idp = typeof input.idp === 'string' ? input.idp.trim().toLowerCase() : '';
    if (!idp) return { ok: false, reason: 'invalid_idp' };
    let normalizedEmail: string;
    try {
      normalizedEmail = normalizeEmail(input.email);
    } catch {
      return { ok: false, reason: 'invalid_email' };
    }
    const sub = typeof input.sub === 'string' ? input.sub.trim() : '';

    return this.enqueue(async () => {
      this.assertHealthy();
      const ownerId = this.byEmail.get(normalizedEmail);
      if (!ownerId) {
        return { ok: true, principal: undefined, normalizedEmail };
      }
      const current = this.byId.get(ownerId)!;
      if (!sub) {
        return {
          ok: true,
          principal: { actor: current.id, roles: [] },
          record: structuredClone(current),
          normalizedEmail,
        };
      }
      const nowIso = this.now().toISOString();
      const bindings = structuredClone(current.idpBindings);
      const idx = bindings.findIndex((b) => b.idp === idp && b.sub === sub);
      if (idx >= 0) {
        bindings[idx] = { ...bindings[idx], email: normalizedEmail, lastSeenAt: nowIso };
      } else {
        bindings.push({ idp, sub, email: normalizedEmail, firstSeenAt: nowIso, lastSeenAt: nowIso });
      }
      const next: PrincipalRecord = {
        ...structuredClone(current),
        idpBindings: bindings,
        version: current.version + 1,
        updatedAt: nowIso,
        updatedBy: current.id,
      };
      await this.commitRecord(next, current.id, nowIso);
      return {
        ok: true,
        principal: { actor: next.id, roles: [] },
        record: structuredClone(next),
        normalizedEmail,
      };
    });
  }

  private enqueue<R>(fn: () => Promise<R>): Promise<R> {
    const p = this.queue.then(fn);
    this.queue = p.catch(() => undefined);
    return p;
  }

  private async commitRecord(record: PrincipalRecord, updatedBy: string, updatedAt: string, removedEmail?: string): Promise<void> {
    const nextMap = new Map(this.byId);
    nextMap.set(record.id, record);
    const principals = [...nextMap.values()].sort((a, b) => a.id.localeCompare(b.id));
    const data: PrincipalsDoc = { principals };
    const nextVersion = this.docVersion + 1;
    try {
      await this.backend.write({
        version: nextVersion,
        updatedAt,
        updatedBy,
        sha256: snapshotSha256(data),
        data,
      });
    } catch (err) {
      // R2: a refused change leaves what is served as it was.
      if (err instanceof StateFileDamagedError) throw err;
      this.unhealthy = err;
      throw err;
    }
    this.byId = nextMap;
    if (removedEmail) this.byEmail.delete(removedEmail);
    for (const e of record.emails) {
      if (record.retiredAt) {
        if (this.byEmail.get(e) === record.id) this.byEmail.delete(e);
      } else this.byEmail.set(e, record.id);
    }
    this.docVersion = nextVersion;
  }
}

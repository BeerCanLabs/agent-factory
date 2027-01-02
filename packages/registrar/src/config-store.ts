/**
 * Deployment configuration store (DESIGN_AUTHORITY.md §6.14 SK3, §6.13 R1).
 *
 * Each agent has one versioned configuration record: its pinned source (repo and commit), the skills it has adopted
 * (each pinned to an approved version; empty until skill adoption exists) and its policy. Every change creates a new,
 * immutable version recording who, when and why, and is ledgered with the record's content hash (never the policy
 * body). Versions are never overwritten.
 *
 * Reads are served from memory. The backend is read once on start and written only on change, so no API read ever
 * calls the store (GAP-056: a per-read backend call once starved the control plane).
 *
 * Backends are provider-neutral behind `ConfigBackend`:
 *   - a directory (local, Compose): `<dir>/<agentId>/<n>.json` plus `<dir>/<agentId>/current.json`
 *   - an S3 bucket with versioning (AWS): the same layout under `s3://bucket/prefix/`, through the AWS CLI (no SDK in
 *     the kernel, GAP-014; the deployment may inject an SDK reader for the start-up read); bucket versioning gives point-in-time restore (R1).
 *
 * The Registrar holds the store, its backends and the content hash. The control plane's side (the agent's configuration
 * built from its state, the ledger rows, orphan pruning and the routes) is in `packages/control-plane/src/config-store.ts`.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { StateFileDamagedError, writeFileAtomic, writeFileOnce } from '@beercanlabs/factory-ledger';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { S3ObjectReader } from '@beercanlabs/factory-ledger';
import type { AgentSettings } from './agent-settings.js';

/** A filesystem-safe UTC timestamp for archive folders: `2026-10-01T12-00-00-000Z`. */
export function archiveStamp(now = new Date()): string {
  return now.toISOString().replace(/[:.]/g, '-');
}

const execFileAsync = promisify(execFile);

export type ConfigSkill = {
  id: string;
  version: string;
  /** S23 (D31): effective per-action hold settings propagated at adoption and tightened by owner/lead overrides. */
  holds?: Record<string, boolean>;
};

/**
 * The admin-set policy as the store holds it: copied and hashed, never read, so it is any JSON object (the control
 * plane's `AgentPolicy` fits).
 */
export type ConfigPolicy = Record<string, unknown>;

/** What a configuration is: the part the content hash covers. */
export type ConfigContent = {
  agentId: string;
  source: { repo?: string; commit?: string };
  skills: ConfigSkill[];
  /** The admin-set policy; null when none is set (E7: the agent has no egress of its own). */
  policy: ConfigPolicy | null;
  /** SK3, GAP-088: who owns the agent, as principal actors (`cloudflare:`, `oidc:`, `token:`). Absent when none, never `[]`. */
  owners?: string[];
  /**
   * CF1: the agent's soul, roles and memory settings, held by the factory. Absent for every agent that has none (all of
   * them today), and then not part of the hash.
   */
  agent?: AgentSettings;
};

/**
 * SK3: who asked for an approved adoption and who approved it. It sits beside the version and outside the content hash
 * (so an adopter change never changes the image tag, as `owners` must not either): the hash covers `skills`, which is
 * what runs, and the history of versions is the audit trail of who adopted what and when.
 */
export type SkillAdoptionProvenance = {
  id: string;
  version: string;
  requestedBy: string;
  requestedAt: string;
  approvedBy: string;
  approvedAt: string;
  /** A private skill's adoption by its owner agent, made in the same change as the approval of its version. */
  auto?: true;
};

export type ConfigRecord = ConfigContent & {
  version: number;
  updatedAt: string;
  updatedBy: string;
  reason: string;
  /** The adoptions this version created or changed; absent when it changed none. Not part of the hash. */
  skillAdoptions?: SkillAdoptionProvenance[];
  /** sha256 of the canonical JSON of the content (agentId, source, skills, policy), hex. */
  hash: string;
};

export type ConfigExport = {
  exportedAt: string;
  store: string;
  agents: Array<{ agentId: string; current: number; versions: ConfigRecord[] }>;
};

/**
 * `replaces` names the parts of the content this change is the author of (`owners`, `agent`, `skills`). Every other
 * stored part is taken from the latest record at the moment of the write, inside the store's queue, so a change made
 * from an earlier read of the record can never put back an older owners list, soul or adoption set (CF1). Policy and
 * source are the live state the control plane passes, never carried. Omitted, `content` is stored as given.
 */
export type ConfigPart = 'owners' | 'agent' | 'skills';
export type ConfigMeta = { updatedBy: string; reason: string; skillAdoptions?: SkillAdoptionProvenance[]; replaces?: ConfigPart[] };

/** The provider-neutral store. Reads are synchronous, from memory; only `put` reaches the backend. */
export interface ConfigStore {
  readonly description: string;
  current(agentId: string): ConfigRecord | undefined;
  version(agentId: string, n: number): ConfigRecord | undefined;
  history(agentId: string): ConfigRecord[];
  agentIds(): string[];
  /** Creates the next version unless the content is unchanged (then returns the current one, `created: false`). */
  put(content: ConfigContent, meta: ConfigMeta): Promise<{ record: ConfigRecord; created: boolean }>;
  /** Removes every version of the agent's record from the backend (recoverably). Undefined when it had none. */
  remove(agentId: string, by: string, reason: string, now?: Date): Promise<ConfigRecord | undefined>;
  exportAll(): ConfigExport;
}

/** Where versions live. Read in full on start; written once per new version. */
export interface ConfigBackend {
  readonly description: string;
  loadAll(): Promise<ConfigRecord[]>;
  /** Writes `<agentId>/<version>.json` (refusing to overwrite) and then the agent's current pointer. */
  write(record: ConfigRecord): Promise<void>;
  /** Removes `<agentId>/` recoverably: delete markers in a versioned bucket, or a move to `_removed/<timestamp>/`. */
  remove(agentId: string, meta: { removedBy: string; reason: string; now?: Date }): Promise<void>;
}

/** Keys sorted at every level, undefined dropped: the same content always yields the same bytes. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = sortValue(v);
    }
    return out;
  }
  return value;
}

export function configHash(c: ConfigContent): string {
  // `owners` only when set, so the hash of every record that has none is what it was before owners existed.
  // `agent` likewise (CF1): a record with no settings hashes exactly as it did before settings existed.
  const content: ConfigContent = { agentId: c.agentId, source: c.source, skills: c.skills, policy: c.policy, ...(c.owners ? { owners: c.owners } : {}), ...(c.agent && Object.keys(c.agent).length ? { agent: c.agent } : {}) };
  return createHash('sha256').update(canonicalJson(content)).digest('hex');
}

export const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VERSION_FILE = /^([1-9]\d*)\.json$/;

function checkAgentId(agentId: string): void {
  if (!AGENT_ID.test(agentId)) throw new Error(`agent id ${JSON.stringify(agentId)} cannot name a configuration record`);
}

function body(record: ConfigRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

function pointer(record: ConfigRecord): string {
  return `${JSON.stringify({ agentId: record.agentId, version: record.version, hash: record.hash })}\n`;
}

/** Every `<agentId>/<n>.json` under a directory. A record whose hash does not match its content is reported. */
/** One version file's record, checked against the agent and version its name carries. */
function parseRecord(agentId: string, name: string, text: string): ConfigRecord {
  const m = name.match(VERSION_FILE);
  const record = JSON.parse(text) as ConfigRecord;
  if (!m || record.agentId !== agentId || record.version !== Number(m[1])) {
    throw new Error(`configuration ${agentId}/${name} names ${record.agentId} version ${record.version}`);
  }
  if (configHash(record) !== record.hash) {
    console.warn(`[control-plane] configuration ${agentId}/${name}: content does not match its hash ${record.hash}`);
  }
  return record;
}

/**
 * R2: the versions of one agent that could not be read, by agent. They are left where they are; the version before stands
 * in for them, no version is added to that agent, and the others are not affected.
 */
type Damaged = Map<string, StateFileDamagedError>;

function readRecord(damaged: Damaged, where: string, agentId: string, name: string, text: string): ConfigRecord | undefined {
  try {
    return parseRecord(agentId, name, text);
  } catch (err) {
    const bad = new StateFileDamagedError(`${where}/${agentId}/${name}`, err instanceof Error ? err.message : String(err));
    damaged.set(agentId, bad);
    console.error(`[state] ${bad.message}`);
    return undefined;
  }
}

function refuseDamaged(damaged: Damaged, agentId: string): void {
  const bad = damaged.get(agentId);
  if (bad) throw bad;
}

function readTree(dir: string, damaged: Damaged, where = dir): ConfigRecord[] {
  damaged.clear();
  if (!existsSync(dir)) return [];
  const out: ConfigRecord[] = [];
  for (const agentId of readdirSync(dir)) {
    if (!AGENT_ID.test(agentId)) continue;
    let names: string[];
    try {
      names = readdirSync(join(dir, agentId));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!VERSION_FILE.test(name)) continue;
      const record = readRecord(damaged, where, agentId, name, readFileSync(join(dir, agentId, name), 'utf8'));
      if (record) out.push(record);
    }
  }
  return out;
}

/** Runs `fn` over `items` with at most `limit` in flight; results keep the order of `items`. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** A local directory: Compose and single-host installs. */
export class FileConfigBackend implements ConfigBackend {
  readonly description: string;
  private readonly damaged: Damaged = new Map();

  constructor(private readonly dir: string) {
    this.description = `file://${dir}`;
  }

  async loadAll(): Promise<ConfigRecord[]> {
    return readTree(this.dir, this.damaged);
  }

  async write(record: ConfigRecord): Promise<void> {
    checkAgentId(record.agentId);
    refuseDamaged(this.damaged, record.agentId);
    const agentDir = join(this.dir, record.agentId);
    // A version, once written, is never overwritten.
    writeFileOnce(join(agentDir, `${record.version}.json`), body(record));
    writeFileAtomic(join(agentDir, 'current.json'), pointer(record));
  }

  /** Moves `<dir>/<agentId>` to `<dir>/_removed/<timestamp>/<agentId>` (never deleted) with a note of who and why. */
  async remove(agentId: string, meta: { removedBy: string; reason: string; now?: Date }): Promise<void> {
    checkAgentId(agentId);
    const from = join(this.dir, agentId);
    if (!existsSync(from)) return;
    const now = meta.now ?? new Date();
    const into = join(this.dir, '_removed', archiveStamp(now));
    mkdirSync(into, { recursive: true });
    const to = join(into, agentId);
    renameSync(from, to);
    this.damaged.delete(agentId);
    writeFileAtomic(join(to, 'removed.json'), `${JSON.stringify({ agentId, removedAt: now.toISOString(), removedBy: meta.removedBy, reason: meta.reason })}\n`);
  }
}

export type AwsCli = (args: string[]) => Promise<string>;

/**
 * An S3 bucket with versioning (R1 point-in-time restore), through the AWS CLI like the ledger's WORM checkpoints.
 * Loading is one `s3 sync` into a scratch directory; each new version is a conditional put that fails if the key
 * already exists, then the current pointer.
 */
export class S3ConfigBackend implements ConfigBackend {
  readonly description: string;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly cli: AwsCli;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly reader?: S3ObjectReader;
  private readonly cacheFile?: string;
  private readonly damaged: Damaged = new Map();

  /**
   * `reader`: an injected SDK reader. Loading then lists the prefix and reads the versions in parallel, with no CLI process.
   * `options.cacheFile`: a local file (the persistent data volume) holding the version files already read, each with the
   * ETag it had. A version is immutable, so a start reads from S3 only the objects whose ETag is new or changed; S3 stays
   * the source of truth (the listing decides what exists) and the cache is rewritten when it differs.
   */
  constructor(uri: string, cli?: AwsCli, options?: { maxAttempts?: number; retryDelayMs?: number; cacheFile?: string }, reader?: S3ObjectReader) {
    this.reader = reader;
    this.cacheFile = options?.cacheFile;
    const m = uri.match(/^s3:\/\/([^/]+)\/?(.*)$/);
    if (!m) throw new Error(`not an s3:// uri: ${uri}`);
    this.bucket = m[1];
    this.prefix = m[2] ? `${m[2].replace(/\/+$/, '')}/` : '';
    this.description = `s3://${this.bucket}/${this.prefix}`;
    this.maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
    this.retryDelayMs = Math.max(0, options?.retryDelayMs ?? 1000);
    this.cli =
      cli ??
      (async (args) => {
        const region = process.env.AWS_REGION ? ['--region', process.env.AWS_REGION] : [];
        return (await execFileAsync('aws', [...args, ...region], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })).stdout;
      });
  }

  private readCache(): Map<string, { etag: string; text: string }> {
    const out = new Map<string, { etag: string; text: string }>();
    if (!this.cacheFile) return out;
    try {
      const raw = JSON.parse(readFileSync(this.cacheFile, 'utf8')) as { v?: number; bucket?: string; prefix?: string; objects?: Record<string, { etag?: string; text?: string }> };
      if (raw.v !== 1 || raw.bucket !== this.bucket || raw.prefix !== this.prefix) return out;
      for (const [key, o] of Object.entries(raw.objects ?? {})) if (typeof o?.etag === 'string' && typeof o.text === 'string') out.set(key, { etag: o.etag, text: o.text });
    } catch {
      // No cache, or one that cannot be read: everything is read from S3.
    }
    return out;
  }

  private writeCache(objects: Map<string, { etag: string; text: string }>): void {
    if (!this.cacheFile) return;
    try {
      writeFileAtomic(this.cacheFile, JSON.stringify({ v: 1, bucket: this.bucket, prefix: this.prefix, objects: Object.fromEntries(objects) }), { sync: false });
    } catch (err) {
      console.warn(`[control-plane] configuration cache not written: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Version files only (`<agent>/<n>.json`); the current pointers are not needed to rebuild the store. */
  private async loadAllWithReader(reader: S3ObjectReader): Promise<ConfigRecord[]> {
    const listed = reader.listObjects
      ? await reader.listObjects(this.bucket, this.prefix)
      : (await reader.listKeys(this.bucket, this.prefix)).map((key) => ({ key, etag: undefined as string | undefined }));
    const wanted = listed.flatMap((o) => {
      if (!o.key.startsWith(this.prefix)) return [];
      const parts = o.key.slice(this.prefix.length).split('/');
      return parts.length === 2 && AGENT_ID.test(parts[0]) && VERSION_FILE.test(parts[1]) ? [{ ...o, agentId: parts[0], name: parts[1] }] : [];
    });
    const cached = this.cacheFile ? this.readCache() : new Map<string, { etag: string; text: string }>();
    const fresh = new Map<string, { etag: string; text: string }>();
    this.damaged.clear();
    const records = await mapLimit(wanted, 32, async (o): Promise<ConfigRecord | undefined> => {
      const hit = o.etag ? cached.get(o.key) : undefined;
      if (hit && hit.etag === o.etag) {
        try {
          const record = parseRecord(o.agentId, o.name, hit.text);
          fresh.set(o.key, hit);
          return record;
        } catch {
          // A damaged cache entry is read again from S3.
        }
      }
      const text = await reader.getText(this.bucket, o.key);
      const record = readRecord(this.damaged, this.description, o.agentId, o.name, text);
      if (record && o.etag) fresh.set(o.key, { etag: o.etag, text });
      return record;
    });
    if (this.cacheFile && (fresh.size !== cached.size || [...fresh].some(([k, v]) => cached.get(k)?.etag !== v.etag))) this.writeCache(fresh);
    return records.filter((r) => r !== undefined);
  }

  async loadAll(): Promise<ConfigRecord[]> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      if (this.reader) {
        try {
          return await this.loadAllWithReader(this.reader);
        } catch (err) {
          lastErr = err;
          if (attempt < this.maxAttempts && this.retryDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * 2 ** (attempt - 1)));
          }
          continue;
        }
      }
      const dir = mkdtempSync(join(tmpdir(), 'config-store-'));
      try {
        await this.cli(['s3', 'sync', `s3://${this.bucket}/${this.prefix}`, dir, '--only-show-errors', '--no-progress']);
        return readTree(dir, this.damaged, this.description);
      } catch (err) {
        lastErr = err;
        if (attempt < this.maxAttempts && this.retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * 2 ** (attempt - 1)));
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    throw lastErr;
  }

  async write(record: ConfigRecord): Promise<void> {
    checkAgentId(record.agentId);
    refuseDamaged(this.damaged, record.agentId);
    const dir = mkdtempSync(join(tmpdir(), 'config-put-'));
    try {
      const versionFile = join(dir, 'version.json');
      const currentFile = join(dir, 'current.json');
      writeFileSync(versionFile, body(record));
      writeFileSync(currentFile, pointer(record));
      await this.cli([
        's3api', 'put-object',
        '--bucket', this.bucket,
        '--key', `${this.prefix}${record.agentId}/${record.version}.json`,
        '--body', versionFile,
        '--content-type', 'application/json',
        '--checksum-algorithm', 'SHA256',
        '--if-none-match', '*',
      ]);
      await this.cli([
        's3api', 'put-object',
        '--bucket', this.bucket,
        '--key', `${this.prefix}${record.agentId}/current.json`,
        '--body', currentFile,
        '--content-type', 'application/json',
        '--checksum-algorithm', 'SHA256',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * `s3 rm --recursive` of the agent's prefix (with its trailing slash, so `ada/` never matches `adam/`). The bucket is
   * versioned, so this only adds delete markers: every version stays restorable for the non-current retention period.
   */
  async remove(agentId: string, _meta?: { removedBy: string; reason: string; now?: Date }): Promise<void> {
    checkAgentId(agentId);
    await this.cli(['s3', 'rm', `s3://${this.bucket}/${this.prefix}${agentId}/`, '--recursive', '--only-show-errors']);
    this.damaged.delete(agentId);
  }
}

export type GcsConfigBackendOptions = {
  maxAttempts?: number;
  retryDelayMs?: number;
  fetch?: typeof fetch;
  getAccessToken?: () => Promise<string>;
  apiEndpoint?: string;
};

let cachedRegistrarGcsToken: { token: string; expiresAt: number } | undefined;

async function defaultRegistrarGcsToken(fetchFn: typeof fetch = fetch): Promise<string> {
  if (process.env.GOOGLE_OAUTH_ACCESS_TOKEN) return process.env.GOOGLE_OAUTH_ACCESS_TOKEN.trim();
  if (cachedRegistrarGcsToken && Date.now() < cachedRegistrarGcsToken.expiresAt - 60_000) return cachedRegistrarGcsToken.token;
  try {
    const res = await fetchFn('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      const data = (await res.json()) as { access_token: string; expires_in?: number };
      if (data.access_token) {
        cachedRegistrarGcsToken = { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 300) * 1000 };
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
 * A GCS bucket with Object Versioning (R1 point-in-time restore), using the native GCS JSON API (no `gcloud` binary or
 * cloud SDK in the kernel, GAP-014 / GAP-023). Loading downloads `<prefix><agentId>/<n>.json` into a scratch directory
 * with bounded retry; each new version is a conditional write (`ifGenerationMatch=0`) that fails if the object already
 * exists, followed by the `current.json` pointer.
 */
export class GcsConfigBackend implements ConfigBackend {
  readonly description: string;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly tokenFn: () => Promise<string>;
  private readonly endpoint: string;
  private readonly damaged: Damaged = new Map();

  constructor(uri: string, options?: GcsConfigBackendOptions) {
    const m = uri.match(/^(?:gs|gcs):\/\/([^/]+)\/?(.*)$/);
    if (!m) throw new Error(`not a gs:// or gcs:// uri: ${uri}`);
    this.bucket = m[1];
    this.prefix = m[2] ? `${m[2].replace(/\/+$/, '')}/` : '';
    this.description = `gs://${this.bucket}/${this.prefix}`;
    this.maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
    this.retryDelayMs = Math.max(0, options?.retryDelayMs ?? 1000);
    this.fetchFn = options?.fetch ?? fetch;
    this.tokenFn = options?.getAccessToken ?? (() => defaultRegistrarGcsToken(this.fetchFn));
    this.endpoint = (options?.apiEndpoint ?? process.env.GCS_API_ENDPOINT ?? 'https://storage.googleapis.com').replace(/\/$/, '');
  }

  async loadAll(): Promise<ConfigRecord[]> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const dir = mkdtempSync(join(tmpdir(), 'config-store-gcs-'));
      try {
        const token = await this.tokenFn();
        const entries: Array<{ name: string; agentDir: string; fileName: string }> = [];
        let pageToken: string | undefined;
        do {
          const params = new URLSearchParams();
          if (this.prefix) params.set('prefix', this.prefix);
          if (pageToken) params.set('pageToken', pageToken);
          const listRes = await this.fetchFn(
            `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o?${params.toString()}`,
            { headers: { Authorization: `Bearer ${token}` } },
          );
          if (!listRes.ok) throw new Error(`GCS config list failed (${listRes.status})`);
          const data = (await listRes.json()) as { items?: Array<{ name?: string }>; nextPageToken?: string };
          for (const item of data.items ?? []) {
            const name = item.name ?? '';
            if (!name.startsWith(this.prefix)) continue;
            const rel = name.slice(this.prefix.length);
            const parts = rel.split('/');
            if (parts.length !== 2 || !AGENT_ID.test(parts[0]) || !VERSION_FILE.test(parts[1])) continue;
            entries.push({ name, agentDir: parts[0], fileName: parts[1] });
          }
          pageToken = data.nextPageToken;
        } while (pageToken);
        let nextIdx = 0;
        const workerCount = Math.min(24, entries.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (true) {
              const i = nextIdx++;
              if (i >= entries.length) break;
              const entry = entries[i];
              const dlToken = await this.tokenFn();
              const dlRes = await this.fetchFn(
                `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o/${encodeURIComponent(entry.name)}?alt=media`,
                { headers: { Authorization: `Bearer ${dlToken}` } },
              );
              if (!dlRes.ok) throw new Error(`GCS config download failed (${dlRes.status})`);
              const text = await dlRes.text();
              const agentDir = join(dir, entry.agentDir);
              mkdirSync(agentDir, { recursive: true });
              writeFileSync(join(agentDir, entry.fileName), text);
            }
          }),
        );
        return readTree(dir, this.damaged, this.description);
      } catch (err) {
        lastErr = err;
        if (attempt < this.maxAttempts && this.retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * 2 ** (attempt - 1)));
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    throw lastErr;
  }

  async write(record: ConfigRecord): Promise<void> {
    checkAgentId(record.agentId);
    refuseDamaged(this.damaged, record.agentId);
    const token = await this.tokenFn();
    const versionKey = `${this.prefix}${record.agentId}/${record.version}.json`;
    const currentKey = `${this.prefix}${record.agentId}/current.json`;

    const vRes = await this.fetchFn(
      `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o?uploadType=media&ifGenerationMatch=0&name=${encodeURIComponent(versionKey)}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body(record),
      },
    );
    if (!vRes.ok) {
      throw new Error(`GCS config write failed (${vRes.status}: PreconditionFailed)`);
    }

    const cRes = await this.fetchFn(
      `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o?uploadType=media&name=${encodeURIComponent(currentKey)}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: pointer(record),
      },
    );
    if (!cRes.ok) {
      throw new Error(`GCS config pointer write failed (${cRes.status})`);
    }
  }

  async remove(agentId: string, _meta?: { removedBy: string; reason: string; now?: Date }): Promise<void> {
    checkAgentId(agentId);
    const token = await this.tokenFn();
    const agentPrefix = `${this.prefix}${agentId}/`;
    const listRes = await this.fetchFn(
      `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o?prefix=${encodeURIComponent(agentPrefix)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!listRes.ok) throw new Error(`GCS config remove list failed (${listRes.status})`);
    const data = (await listRes.json()) as { items?: Array<{ name?: string }> };
    for (const item of data.items ?? []) {
      const name = item.name ?? '';
      if (!name.startsWith(agentPrefix)) continue;
      const delRes = await this.fetchFn(
        `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o/${encodeURIComponent(name)}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
      );
      if (!delRes.ok && delRes.status !== 404) {
        throw new Error(`GCS config delete failed (${delRes.status})`);
      }
    }
    this.damaged.delete(agentId);
  }
}

/** `FACTORY_CONFIG_STORE_URI`: `s3://bucket/prefix`, `gs://bucket/prefix`, `gcs://bucket/prefix`, `file:///path` or a plain path. Unset: `fallbackDir`. */
export function configBackendFromEnv(uri: string | undefined, fallbackDir: string, cli?: AwsCli, s3Reader?: S3ObjectReader, cacheFile?: string, gcs?: GcsConfigBackendOptions): ConfigBackend {
  const u = uri?.trim();
  if (!u) return new FileConfigBackend(fallbackDir);
  if (u.startsWith('s3://')) return new S3ConfigBackend(u, cli, cacheFile ? { cacheFile } : undefined, s3Reader);
  if (u.startsWith('gs://') || u.startsWith('gcs://')) return new GcsConfigBackend(u, gcs);
  if (u.startsWith('file://')) return new FileConfigBackend(u.slice('file://'.length));
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) throw new Error(`FACTORY_CONFIG_STORE_URI must be s3://, gs://, gcs://, file:// or a path, got ${u}`);
  return new FileConfigBackend(u);
}

/** The content with every part the change does not author taken from the latest record (see `ConfigMeta.replaces`). */
function carryUnreplaced(content: ConfigContent, latest: ConfigRecord | undefined, replaces: ConfigPart[]): ConfigContent {
  const own = new Set<ConfigPart>(replaces);
  const out: ConfigContent = { agentId: content.agentId, source: content.source, policy: content.policy, skills: own.has('skills') ? content.skills : (latest?.skills ?? []) };
  const owners = own.has('owners') ? content.owners : latest?.owners;
  if (owners) out.owners = owners;
  const agent = own.has('agent') ? content.agent : latest?.agent;
  if (agent) out.agent = agent;
  return out;
}

/** The store: every version in memory, written through to its backend on change. */
export class VersionedConfigStore implements ConfigStore {
  private readonly versions = new Map<string, ConfigRecord[]>();
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(private readonly backend: ConfigBackend) {}

  get description(): string {
    return this.backend.description;
  }

  /** Reads the backend once. */
  static async open(backend: ConfigBackend): Promise<VersionedConfigStore> {
    const store = new VersionedConfigStore(backend);
    for (const r of await backend.loadAll()) {
      const list = store.versions.get(r.agentId) ?? [];
      list.push(r);
      store.versions.set(r.agentId, list);
    }
    for (const list of store.versions.values()) list.sort((a, b) => a.version - b.version);
    return store;
  }

  current(agentId: string): ConfigRecord | undefined {
    const list = this.versions.get(agentId);
    return list?.length ? structuredClone(list[list.length - 1]) : undefined;
  }

  version(agentId: string, n: number): ConfigRecord | undefined {
    const r = this.versions.get(agentId)?.find((v) => v.version === n);
    return r ? structuredClone(r) : undefined;
  }

  history(agentId: string): ConfigRecord[] {
    return structuredClone(this.versions.get(agentId) ?? []);
  }

  agentIds(): string[] {
    return [...this.versions.keys()].sort();
  }

  put(content: ConfigContent, meta: ConfigMeta): Promise<{ record: ConfigRecord; created: boolean }> {
    // One write at a time, so version numbers are assigned in order.
    const next = this.queue.then(() => this.write(content, meta));
    this.queue = next.catch(() => undefined);
    return next;
  }

  remove(agentId: string, by: string, reason: string, now?: Date): Promise<ConfigRecord | undefined> {
    const next = this.queue.then(async () => {
      checkAgentId(agentId);
      const latest = this.current(agentId);
      if (!latest) return undefined;
      await this.backend.remove(agentId, { removedBy: by, reason, ...(now ? { now } : {}) });
      this.versions.delete(agentId);
      return latest;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async write(given: ConfigContent, meta: ConfigMeta): Promise<{ record: ConfigRecord; created: boolean }> {
    checkAgentId(given.agentId);
    const content = meta.replaces ? carryUnreplaced(given, this.current(given.agentId), meta.replaces) : given;
    for (const a of meta.skillAdoptions ?? []) {
      // Provenance describes an adoption this version carries; one that is not in `skills` would describe nothing.
      if (!content.skills.some((k) => k.id === a.id && k.version === a.version)) {
        throw new Error(`adoption provenance for ${a.id}@${a.version} but the configuration does not adopt it`);
      }
    }
    const hash = configHash(content);
    const latest = this.current(content.agentId);
    if (latest && latest.hash === hash) return { record: latest, created: false };
    const record: ConfigRecord = {
      agentId: content.agentId,
      version: (latest?.version ?? 0) + 1,
      source: structuredClone(content.source),
      skills: structuredClone(content.skills),
      policy: structuredClone(content.policy),
      ...(content.owners ? { owners: [...content.owners] } : {}),
      ...(content.agent && Object.keys(content.agent).length ? { agent: structuredClone(content.agent) } : {}),
      updatedAt: new Date().toISOString(),
      updatedBy: meta.updatedBy,
      reason: meta.reason,
      ...(meta.skillAdoptions?.length ? { skillAdoptions: structuredClone(meta.skillAdoptions) } : {}),
      hash,
    };
    await this.backend.write(record);
    const list = this.versions.get(record.agentId) ?? [];
    list.push(record);
    this.versions.set(record.agentId, list);
    return { record: structuredClone(record), created: true };
  }

  exportAll(): ConfigExport {
    return {
      exportedAt: new Date().toISOString(),
      store: this.backend.description,
      agents: this.agentIds().map((agentId) => {
        const versions = this.history(agentId);
        return { agentId, current: versions[versions.length - 1].version, versions };
      }),
    };
  }
}

/**
 * SK3: the provenance of the agent's current adoption of a skill: the newest version of the record that carries an
 * adoption of the version now adopted. Undefined when the agent has not adopted the skill, or adopted it before
 * provenance was recorded.
 */
export function adoptionProvenance(store: Pick<ConfigStore, 'current' | 'history'>, agentId: string, skillId: string): SkillAdoptionProvenance | undefined {
  const adopted = store.current(agentId)?.skills.find((k) => k.id === skillId);
  if (!adopted) return undefined;
  const history = store.history(agentId);
  for (let i = history.length - 1; i >= 0; i--) {
    const found = history[i].skillAdoptions?.find((a) => a.id === skillId && a.version === adopted.version);
    if (found) return found;
  }
  return undefined;
}

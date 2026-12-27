/**
 * The object store a mind lives in, over plain HTTPS: S3, Google Cloud Storage, or a folder. No CLI and no SDK.
 * Platform traffic (E6): the shim's own requests use the private storage endpoint with the agent's own role, and never the
 * gatekeeper-egress proxy the agent's code is pointed at (`fetch` reads no proxy variables).
 *
 * Every write returns the object's new version, and a write can require the version it replaces (AM6).
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { MindStore } from './index.js';

/** The object is not at the version the write asked for. */
export class VersionConflictError extends Error {
  constructor(key: string) {
    super(`version conflict: ${key}`);
    this.name = 'VersionConflictError';
  }
}

export type PutCondition = { ifVersion: string | null };

export type ObjectStore = {
  /** Every object under `prefix`, with a tag that changes when its content does. */
  list(prefix: string, signal?: AbortSignal): Promise<Map<string, string>>;
  /** Only for a key `list` returned: a role that may list one prefix gets "forbidden", not "not found", for a missing key. */
  get(key: string, signal?: AbortSignal): Promise<{ body: Buffer; version: string }>;
  /** `ifVersion: null` writes only when there is no such object. Resolves to the new version and the tag `list` will show. */
  put(key: string, body: Buffer, opts?: { signal?: AbortSignal } & Partial<PutCondition>): Promise<{ version: string; tag: string }>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
  /** The tag `list` shows for this content, where the store derives it from the content. */
  tagOf(body: Buffer): string;
};

const md5 = (body: Buffer, enc: 'hex' | 'base64' = 'hex') => createHash('md5').update(body).digest(enc);
const sha256 = (body: Buffer | string) => createHash('sha256').update(body).digest('hex');
const hmac = (key: Buffer | string, s: string) => createHmac('sha256', key).update(s).digest();

const TRIES = 4;
/** One request, tried again on a lost connection, throttling or a server fault. */
async function request(url: string, init: () => RequestInit | Promise<RequestInit>, what: string, signal?: AbortSignal): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let failure: string;
    try {
      const res = await fetch(url, { ...(await init()), signal: signal ?? AbortSignal.timeout(10 * 60_000) });
      if (res.status !== 429 && res.status < 500) return res;
      failure = `${res.status}`;
      await res.arrayBuffer().catch(() => undefined);
    } catch (err) {
      if (signal?.aborted) throw err;
      failure = err instanceof Error ? err.message : String(err);
    }
    if (attempt >= TRIES) throw new Error(`${what} failed: ${failure}`);
    await new Promise((r) => setTimeout(r, 100 * 3 ** (attempt - 1) * (0.5 + Math.random() / 2)));
  }
}

async function refuse(res: Response, what: string): Promise<never> {
  const text = await res.text().catch(() => '');
  const code = /<Code>([^<]{1,80})<\/Code>/.exec(text)?.[1] ?? '';
  throw new Error(`${what} failed: ${res.status}${code ? ` ${code}` : ''}`);
}

// ---- S3 -------------------------------------------------------------------------------------------------------------

type Credentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string; expiresAt?: number };

/** The task's own role (the container credentials endpoint), or keys in the environment. */
async function awsCredentials(env: NodeJS.ProcessEnv): Promise<Credentials> {
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    return { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN || undefined };
  }
  const url = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ? `http://169.254.170.2${env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}` : env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  if (!url) throw new Error('no AWS credentials: neither a task role nor access keys in the environment');
  const auth = env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE ? (await readFile(env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE, 'utf8')).trim() : env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
  const res = await request(url, () => ({ headers: auth ? { Authorization: auth } : undefined }), 'task role credentials', AbortSignal.timeout(10_000));
  if (!res.ok) throw new Error(`task role credentials failed: ${res.status}`);
  const got = (await res.json()) as { AccessKeyId?: string; SecretAccessKey?: string; Token?: string; Expiration?: string };
  if (!got.AccessKeyId || !got.SecretAccessKey) throw new Error('task role credentials failed: incomplete answer');
  return { accessKeyId: got.AccessKeyId, secretAccessKey: got.SecretAccessKey, sessionToken: got.Token, expiresAt: got.Expiration ? Date.parse(got.Expiration) : undefined };
}

const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodeKey = (key: string) => key.split('/').map(rfc3986).join('/');

/** AWS Signature Version 4 for S3. */
export function signS3(req: { method: string; url: string; headers: Record<string, string>; bodySha256: string }, creds: Credentials, region: string, now = new Date()): Record<string, string> {
  const url = new URL(req.url);
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = stamp.slice(0, 8);
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v.trim()])),
    host: url.host,
    'x-amz-content-sha256': req.bodySha256,
    'x-amz-date': stamp,
    ...(creds.sessionToken ? { 'x-amz-security-token': creds.sessionToken } : {}),
  };
  const names = Object.keys(headers).sort();
  const query = [...url.searchParams].map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`).sort().join('&');
  const canonical = [req.method, url.pathname, query, ...names.map((n) => `${n}:${headers[n]}`), '', names.join(';'), req.bodySha256].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const key = hmac(hmac(hmac(hmac(`AWS4${creds.secretAccessKey}`, day), region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', key).update(['AWS4-HMAC-SHA256', stamp, scope, sha256(canonical)].join('\n')).digest('hex');
  const { host: _host, ...sent } = headers;
  return { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

function s3Store(bucket: string, base: string, env: NodeJS.ProcessEnv): ObjectStore {
  const region = env.AWS_REGION || env.AWS_DEFAULT_REGION || 'us-east-1';
  const custom = (env.AWS_ENDPOINT_URL_S3 || env.AWS_ENDPOINT_URL || '').replace(/\/$/, '');
  const suffix = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
  // A bucket name with a dot does not match the wildcard certificate, so it goes in the path.
  const root = custom ? `${custom}/${bucket}` : bucket.includes('.') ? `https://s3.${region}.${suffix}/${bucket}` : `https://${bucket}.s3.${region}.${suffix}`;
  let held: Promise<Credentials> | undefined;
  const credentials = async (): Promise<Credentials> => {
    const got = await (held ??= awsCredentials(env)).catch((err) => {
      held = undefined;
      throw err;
    });
    if (got.expiresAt === undefined || got.expiresAt - Date.now() > 5 * 60_000) return got;
    return (held = awsCredentials(env));
  };
  const call = (method: string, path: string, what: string, o: { body?: Buffer; headers?: Record<string, string>; signal?: AbortSignal } = {}) => {
    const url = `${root}${path}`;
    return request(
      url,
      async () => ({
        method,
        headers: signS3({ method, url, headers: o.headers ?? {}, bodySha256: sha256(o.body ?? '') }, await credentials(), region),
        ...(o.body ? { body: new Uint8Array(o.body) } : {}),
      }),
      what,
      o.signal,
    );
  };
  const full = (key: string) => `${base}${key}`;
  const unquote = (tag: string | null) => (tag ?? '').replace(/^"|"$/g, '');
  const text = (xml: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)?.[1];
  const plain = (s: string) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return {
    async list(prefix, signal) {
      const out = new Map<string, string>();
      let token = '';
      do {
        const q = new URLSearchParams({ 'encoding-type': 'url', 'list-type': '2', prefix: full(prefix), ...(token ? { 'continuation-token': token } : {}) });
        const res = await call('GET', `/?${[...q].map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`).join('&')}`, 'S3 list', { signal });
        if (!res.ok) await refuse(res, 'S3 list');
        const xml = await res.text();
        if (!/<ListBucketResult[\s>]/.test(xml)) throw new Error('S3 list failed: not a listing');
        for (const [, item] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = decodeURIComponent(plain(text(item, 'Key') ?? '').replace(/\+/g, ' '));
          if (key.startsWith(base) && !key.endsWith('/')) out.set(key.slice(base.length), unquote(plain(text(item, 'ETag') ?? '')));
        }
        token = text(xml, 'IsTruncated') === 'true' ? plain(text(xml, 'NextContinuationToken') ?? '') : '';
      } while (token);
      return out;
    },
    async get(key, signal) {
      const res = await call('GET', `/${encodeKey(full(key))}`, 'S3 read', { signal });
      if (!res.ok) await refuse(res, 'S3 read');
      return { body: Buffer.from(await res.arrayBuffer()), version: res.headers.get('etag') ?? '' };
    },
    async put(key, body, o = {}) {
      const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
      if (o.ifVersion === null) headers['if-none-match'] = '*';
      else if (o.ifVersion !== undefined) headers['if-match'] = o.ifVersion;
      for (let attempt = 1; ; attempt++) {
        const res = await call('PUT', `/${encodeKey(full(key))}`, 'S3 write', { body, headers, signal: o.signal });
        if (res.ok) {
          const version = res.headers.get('etag') ?? '';
          await res.arrayBuffer().catch(() => undefined);
          return { version, tag: unquote(version) };
        }
        // 409: another conditional write was in flight; the answer is not known until it is asked again.
        if (res.status === 409 && attempt < TRIES) {
          await new Promise((r) => setTimeout(r, 100 * attempt));
          continue;
        }
        // An object that is gone cannot be at the version asked for either.
        if (res.status === 412 || (res.status === 404 && o.ifVersion)) throw new VersionConflictError(key);
        await refuse(res, 'S3 write');
      }
    },
    async delete(key, signal) {
      const res = await call('DELETE', `/${encodeKey(full(key))}`, 'S3 delete', { signal });
      if (!res.ok && res.status !== 404) await refuse(res, 'S3 delete');
    },
    tagOf: (body) => md5(body),
  };
}

// ---- Google Cloud Storage -------------------------------------------------------------------------------------------

function gcsStore(bucket: string, base: string, env: NodeJS.ProcessEnv): ObjectStore {
  const endpoint = (env.GCS_API_ENDPOINT || 'https://storage.googleapis.com').replace(/\/$/, '');
  const objects = `${endpoint}/storage/v1/b/${encodeURIComponent(bucket)}/o`;
  let held: { token: string; until: number } | undefined;
  const auth = async (): Promise<Record<string, string>> => {
    if (env.GOOGLE_OAUTH_ACCESS_TOKEN) return { Authorization: `Bearer ${env.GOOGLE_OAUTH_ACCESS_TOKEN.trim()}` };
    if (!held || held.until < Date.now()) {
      const res = await request('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', () => ({ headers: { 'Metadata-Flavor': 'Google' } }), 'service account token', AbortSignal.timeout(10_000));
      const got = res.ok ? ((await res.json()) as { access_token?: string; expires_in?: number }) : {};
      if (!got.access_token) throw new Error(`service account token failed: ${res.status}`);
      held = { token: got.access_token, until: Date.now() + Math.max(0, (got.expires_in ?? 300) - 120) * 1000 };
    }
    return { Authorization: `Bearer ${held.token}` };
  };
  const full = (key: string) => `${base}${key}`;
  return {
    async list(prefix, signal) {
      const out = new Map<string, string>();
      let page = '';
      do {
        const url = `${objects}?prefix=${encodeURIComponent(full(prefix))}${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`;
        const res = await request(url, async () => ({ headers: await auth() }), 'GCS list', signal);
        if (!res.ok) await refuse(res, 'GCS list');
        const got = (await res.json()) as { items?: Array<{ name?: string; md5Hash?: string; generation?: string }>; nextPageToken?: string };
        for (const item of got.items ?? []) {
          if (item.name?.startsWith(base) && !item.name.endsWith('/')) out.set(item.name.slice(base.length), item.md5Hash ?? item.generation ?? '');
        }
        page = got.nextPageToken ?? '';
      } while (page);
      return out;
    },
    async get(key, signal) {
      const res = await request(`${objects}/${encodeURIComponent(full(key))}?alt=media`, async () => ({ headers: await auth() }), 'GCS read', signal);
      if (!res.ok) await refuse(res, 'GCS read');
      return { body: Buffer.from(await res.arrayBuffer()), version: res.headers.get('x-goog-generation') ?? '' };
    },
    async put(key, body, o = {}) {
      const cond = o.ifVersion === undefined ? '' : `&ifGenerationMatch=${o.ifVersion === null ? '0' : encodeURIComponent(o.ifVersion)}`;
      const url = `${endpoint}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media${cond}&name=${encodeURIComponent(full(key))}`;
      const res = await request(url, async () => ({ method: 'POST', headers: { ...(await auth()), 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(body) }), 'GCS write', o.signal);
      if (res.status === 412) throw new VersionConflictError(key);
      if (!res.ok) await refuse(res, 'GCS write');
      const got = (await res.json()) as { generation?: string; md5Hash?: string };
      return { version: got.generation ?? '', tag: got.md5Hash ?? got.generation ?? '' };
    },
    async delete(key, signal) {
      const res = await request(`${objects}/${encodeURIComponent(full(key))}`, async () => ({ method: 'DELETE', headers: await auth() }), 'GCS delete', signal);
      if (!res.ok && res.status !== 404) await refuse(res, 'GCS delete');
    },
    tagOf: (body) => md5(body, 'base64'),
  };
}

// ---- a folder (local runs and Docker Compose) -----------------------------------------------------------------------

const LOCK_STALE_MS = 60_000;

function folderStore(root: string): ObjectStore {
  const at = (key: string) => join(root, ...key.split('/'));
  const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';
  const versionOf = async (key: string): Promise<string | null> =>
    readFile(at(key)).then(
      (b) => sha256(b),
      (err) => {
        if (missing(err)) return null;
        throw err;
      },
    );
  /** One conditional write at a time per object, across the containers that share the folder. */
  async function locked<T>(key: string, run: () => Promise<T>): Promise<T> {
    const lock = `${at(key)}.lock`;
    await mkdir(dirname(lock), { recursive: true });
    for (;;) {
      try {
        await mkdir(lock);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
        if (age > LOCK_STALE_MS) await rm(lock, { recursive: true, force: true });
        else await new Promise((r) => setTimeout(r, 20));
      }
    }
    try {
      return await run();
    } finally {
      await rm(lock, { recursive: true, force: true });
    }
  }
  const write = async (key: string, body: Buffer) => {
    await mkdir(dirname(at(key)), { recursive: true });
    const part = `${at(key)}.${randomBytes(4).toString('hex')}.part`;
    await writeFile(part, body);
    await rename(part, at(key));
    return { version: sha256(body), tag: md5(body) };
  };
  return {
    async list(prefix) {
      const out = new Map<string, string>();
      const walk = async (dir: string, rel: string): Promise<void> => {
        const entries = await readdir(dir, { withFileTypes: true }).catch((err) => {
          if (missing(err)) return [];
          throw err;
        });
        for (const e of entries) {
          const key = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) await walk(join(dir, e.name), key);
          else if (e.isFile() && key.startsWith(prefix) && !e.name.endsWith('.part')) out.set(key, md5(await readFile(join(dir, e.name))));
        }
      };
      await walk(root, '');
      return out;
    },
    async get(key) {
      const body = await readFile(at(key));
      return { body, version: sha256(body) };
    },
    async put(key, body, o = {}) {
      if (o.ifVersion === undefined) return write(key, body);
      return locked(key, async () => {
        if ((await versionOf(key)) !== o.ifVersion) throw new VersionConflictError(key);
        return write(key, body);
      });
    },
    async delete(key) {
      await rm(at(key), { recursive: true, force: true });
    },
    tagOf: (body) => md5(body),
  };
}

/** The store that holds one mind. Keys are relative to the mind's prefix. */
export function openObjects(store: MindStore, prefix: string, env: NodeJS.ProcessEnv = process.env): ObjectStore {
  const m = /^(s3|gs|gcs):\/\/([^/]+)\/?(.*)$/.exec(store.uri ?? '');
  if (!m) {
    if (store.uri) throw new Error(`unknown mind store: ${store.uri}`);
    return folderStore(join(store.root, prefix));
  }
  const base = `${[m[3].replace(/\/+$/, ''), prefix].filter(Boolean).join('/')}/`;
  return m[1] === 's3' ? s3Store(m[2], base, env) : gcsStore(m[2], base, env);
}

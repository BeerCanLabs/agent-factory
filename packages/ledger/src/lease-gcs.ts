import { defaultGcsAccessToken, type GcsCheckpointOptions } from './checkpoints.js';
import type { LeaseSnapshot, LeaseStore, SharedLeaseRecord } from './shared-lease.js';

/** The lease as one Cloud Storage object, replaced only at the generation last read. Not for a bucket with retention. */
export class GcsLeaseStore implements LeaseStore {
  readonly description: string;
  private readonly bucket: string;
  private readonly name: string;
  private readonly fetchFn: typeof fetch;
  private readonly tokenFn: () => Promise<string>;
  private readonly endpoint: string;

  constructor(uri: string, options: GcsCheckpointOptions = {}) {
    const m = uri.match(/^(?:gcs|gs):\/\/([^/]+)\/(.+)$/);
    if (!m) throw new Error(`a lease needs gcs://<bucket>/<object>, got ${uri}`);
    this.description = uri;
    this.bucket = encodeURIComponent(m[1]);
    this.name = encodeURIComponent(m[2]);
    this.fetchFn = options.fetch ?? fetch;
    this.tokenFn = options.getAccessToken ?? (() => defaultGcsAccessToken(this.fetchFn));
    this.endpoint = (options.apiEndpoint ?? process.env.GCS_API_ENDPOINT ?? 'https://storage.googleapis.com').replace(/\/$/, '');
  }

  private async call(url: string, init: RequestInit = {}): Promise<Response> {
    return this.fetchFn(url, {
      ...init,
      headers: { Authorization: `Bearer ${await this.tokenFn()}`, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      signal: AbortSignal.timeout(5000),
    });
  }

  async read(): Promise<LeaseSnapshot> {
    const base = `${this.endpoint}/storage/v1/b/${this.bucket}/o/${this.name}`;
    const meta = await this.call(base);
    if (meta.status === 404) return { tag: '', ageMs: 0 };
    if (!meta.ok) throw new Error(`GCS lease read failed (${meta.status})`);
    const { generation, updated } = (await meta.json()) as { generation: string; updated: string };
    const media = await this.call(`${base}?alt=media&generation=${generation}`);
    // Replaced between the two reads: it was written just now.
    if (media.status === 404) return this.read();
    if (!media.ok) throw new Error(`GCS lease read failed (${media.status})`);
    const seen = Date.parse(meta.headers.get('date') ?? '') || Date.now();
    let record: SharedLeaseRecord | undefined;
    try {
      record = (await media.json()) as SharedLeaseRecord;
    } catch {} // unreadable: treat as free, the generation still guards the write
    return { ...(record && typeof record.holder === 'string' ? { record } : {}), tag: generation, ageMs: Math.max(0, seen - Date.parse(updated)) };
  }

  async write(record: SharedLeaseRecord, tag: string): Promise<string | undefined> {
    const res = await this.call(
      `${this.endpoint}/upload/storage/v1/b/${this.bucket}/o?uploadType=media&ifGenerationMatch=${tag || '0'}&name=${this.name}`,
      { method: 'POST', body: JSON.stringify(record) },
    );
    if (res.status === 412) return undefined;
    if (!res.ok) throw new Error(`GCS lease write failed (${res.status})`);
    return ((await res.json()) as { generation: string }).generation;
  }
}

/** The shared lease store named by `FACTORY_LEDGER_LEASE_URI`; undefined when the lease is the file beside the ledger. */
export function leaseStoreFromEnv(env: NodeJS.ProcessEnv = process.env): LeaseStore | undefined {
  const uri = env.FACTORY_LEDGER_LEASE_URI?.trim();
  if (!uri) return undefined;
  if (/^(gcs|gs):\/\//.test(uri)) return new GcsLeaseStore(uri);
  throw new Error(`FACTORY_LEDGER_LEASE_URI must be gcs://<bucket>/<object> or gs://<bucket>/<object>, got ${uri}`);
}

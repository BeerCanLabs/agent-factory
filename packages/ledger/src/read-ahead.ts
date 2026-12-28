import { join } from 'node:path';
import { LedgerFencedError } from './fenced.js';
import { defaultGcsAccessToken, gcsEndpoint, type GcsCheckpointOptions } from './checkpoints.js';

type Held = { generation: string; text: string };

/**
 * LG1: what a starting control plane read before it holds the ledger lease, so that taking over reads only what changed.
 * It stands in for `fetch` towards Cloud Storage and holds each document with the generation it was read at. Once the
 * lease is held (`takeOver`), a document is answered from memory only when the store says, after that moment, that its
 * generation is still the one held; anything else is read again. It writes nothing, and while it is in use every write
 * through it is refused unless this process holds the lease.
 */
export class GcsReadAhead {
  private readonly held = new Map<string, Held>();
  /** Generations as the store listed them. Emptied at `takeOver`: a listing from before it proves nothing. */
  private readonly listed = new Map<string, string>();
  private holding = true;
  private readonly fetchFn: typeof fetch;
  private readonly tokenFn: () => Promise<string>;
  private readonly endpoint: string;
  /** Documents answered from memory, and read from the store, since `takeOver`. */
  readonly counts = { unchanged: 0, read: 0 };

  constructor(private readonly opts: GcsCheckpointOptions & { mayWrite?: () => boolean } = {}) {
    this.fetchFn = opts.fetch ?? fetch;
    this.tokenFn = opts.getAccessToken ?? (() => defaultGcsAccessToken(this.fetchFn));
    this.endpoint = gcsEndpoint(opts.apiEndpoint);
  }

  /** The lease is held now: nothing listed so far may be trusted any more. */
  takeOver(): void {
    this.listed.clear();
    this.counts.unchanged = this.counts.read = 0;
  }

  /** The start is over: let the memory go. Reads go straight to the store from here; writes stay fenced. */
  done(): void {
    this.holding = false;
    this.held.clear();
    this.listed.clear();
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method !== 'GET') {
      if (this.opts.mayWrite && !this.opts.mayWrite()) throw new LedgerFencedError();
      const answer = await this.fetchFn(input, init);
      const key = this.keyOf(String(input));
      if (key) (this.held.delete(key), this.listed.delete(key));
      return answer;
    }
    const url = new URL(String(input));
    const at = url.pathname.match(/\/storage\/v1\/b\/([^/]+)\/o(?:\/([^/]+))?$/);
    if (!this.holding || !at) return this.fetchFn(input, init);
    const bucket = decodeURIComponent(at[1]);
    if (at[2] === undefined) {
      const answer = await this.fetchFn(input, init);
      if (!answer.ok) return answer;
      const text = await answer.text();
      for (const { name, generation } of (JSON.parse(text) as { items?: Array<{ name?: string; generation?: string }> }).items ?? []) {
        if (name && generation) this.listed.set(`${bucket}/${name}`, String(generation));
      }
      return new Response(text, { status: answer.status, headers: { 'content-type': 'application/json' } });
    }
    if (url.searchParams.get('alt') !== 'media') return this.fetchFn(input, init);
    const key = `${bucket}/${decodeURIComponent(at[2])}`;
    const held = this.held.get(key);
    const listed = this.listed.get(key);
    if (held && held.generation === listed) return this.fromMemory(held);
    // Not listed since: ask for it only if it changed.
    if (held && listed === undefined) url.searchParams.set('ifGenerationNotMatch', held.generation);
    const answer = await this.fetchFn(url, init);
    if (held && answer.status === 304) return this.fromMemory(held);
    if (!answer.ok) return answer;
    const text = await answer.text();
    this.counts.read++;
    // The generation listed before the read is at worst too old, and then the next look reads it again.
    const generation = answer.headers.get('x-goog-generation') ?? listed;
    if (generation) this.held.set(key, { generation, text });
    return new Response(text, { status: 200 });
  };

  /**
   * The state documents (`.json`, and the previous copy of each) of the bucket or prefix that is mounted at `dir`, by the
   * path they have there. The mount itself is not touched: it may remember what it was asked before the lease changed hands.
   * `skip` names top-level folders that are read another way.
   */
  async documents(uri: string, dir: string, skip: readonly string[] = []): Promise<Map<string, string>> {
    const m = uri.trim().match(/^(?:gcs|gs):\/\/([^/]+)\/?(.*)$/);
    if (!m) throw new Error(`FACTORY_DATA_STORE_URI must be gcs://<bucket> or gcs://<bucket>/<prefix>, got ${uri}`);
    const root = m[2] ? `${m[2].replace(/\/+$/, '')}/` : '';
    const objects = `${this.endpoint}/storage/v1/b/${encodeURIComponent(m[1])}/o`;
    const get = async (url: string) => {
      const res = await this.fetch(url, { headers: { Authorization: `Bearer ${await this.tokenFn()}` }, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`Cloud Storage answered ${res.status}`);
      return res;
    };
    const names: string[] = [];
    const list = async (prefix: string, delimiter?: string): Promise<string[]> => {
      const folders: string[] = [];
      let pageToken: string | undefined;
      do {
        const params = new URLSearchParams({ prefix, fields: 'items(name,generation),prefixes,nextPageToken', ...(delimiter ? { delimiter } : {}), ...(pageToken ? { pageToken } : {}) });
        const page = (await (await get(`${objects}?${params}`)).json()) as { items?: Array<{ name: string }>; prefixes?: string[]; nextPageToken?: string };
        for (const { name } of page.items ?? []) if (/\.json(\.prev)?$/.test(name)) names.push(name);
        folders.push(...(page.prefixes ?? []));
        pageToken = page.nextPageToken;
      } while (pageToken);
      return folders;
    };
    const folders = await list(root, '/');
    await Promise.all(folders.filter((f) => !skip.includes(f.slice(root.length).replace(/\/$/, ''))).map((f) => list(f)));
    const out = new Map<string, string>();
    let next = 0;
    const reader = async () => {
      for (let i = next++; i < names.length; i = next++) out.set(join(dir, names[i].slice(root.length)), await (await get(`${objects}/${encodeURIComponent(names[i])}?alt=media`)).text());
    };
    await Promise.all(Array.from({ length: Math.min(64, names.length) }, reader));
    return out;
  }

  private fromMemory(held: Held): Response {
    this.counts.unchanged++;
    return new Response(held.text, { status: 200 });
  }

  private keyOf(input: string): string | undefined {
    const url = new URL(input);
    const at = url.pathname.match(/\/storage\/v1\/b\/([^/]+)\/o(?:\/([^/]+))?$/);
    const name = at?.[2] === undefined ? url.searchParams.get('name') : decodeURIComponent(at[2]);
    return at && name ? `${decodeURIComponent(at[1])}/${name}` : undefined;
  }
}

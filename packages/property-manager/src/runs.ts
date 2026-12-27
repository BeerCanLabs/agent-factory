import { randomUUID } from 'node:crypto';
import { mkdirSync, promises as fsp, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AuthenticatedCaller } from '@beercanlabs/factory-bouncer';

export const TERMINAL_STATES = [
  'DONE',
  'FAILED',
  'TIMED_OUT',
  'CANCELLED',
  'PRE_FLIGHT_MISSING_SECRET',
] as const;

export type RunState =
  | 'QUEUED'
  | 'STARTING'
  | 'WORKING'
  | 'BLOCKED_BUDGET_EXCEEDED'
  | 'BLOCKED_FOR_HUMAN'
  | 'BLOCKED_UNHEALTHY'
  | (typeof TERMINAL_STATES)[number];

export type Run = {
  runId: string;
  agentId: string;
  state: RunState;
  actor: string;
  trigger: string;
  createdAt: string;
  updatedAt: string;
  input?: unknown;
  /** GAP-088: who asked for this run, as the Gatekeeper's ingress verified it. Set only by a caller allowed to say so. */
  requestedBy?: { provider: string; id: string };
  /** GAP-090: the Bouncer's verified, authenticated caller for this run, if initiated externally. */
  caller?: AuthenticatedCaller;
  /** Pins every LLM call in this run to one model (enforced by the gatekeeper-egress). */
  model?: string;
  callbackUrl?: string;
  taskHandle?: string;
  exitCode?: number | null;
  result?: unknown;
  error?: string;
  missing?: string[];
  startedAt?: string;
  lastHeartbeatAt?: string;
  /** When the run first showed it can take a turn (first heartbeat or mailbox poll); presence goes available then. */
  readyAt?: string;
  rssMb?: number;
  /** E1.5 (#296): the run that started this helper run, and its agent. Set by the server from the parent run record, never by caller input. */
  parentRunId?: string;
  parentAgentId?: string;
};

export function isTerminal(state: RunState): boolean {
  return (TERMINAL_STATES as readonly string[]).includes(state);
}

export type RunStore = {
  create(fields: Omit<Run, 'runId' | 'createdAt' | 'updatedAt'>): Run;
  get(runId: string): Run | undefined;
  update(runId: string, patch: Partial<Omit<Run, 'runId' | 'agentId' | 'createdAt'>>): Run;
  list(filter?: { agentId?: string | null; active?: boolean }): Run[];
};

function stamp(): string {
  return new Date().toISOString();
}

export class MemoryRunStore implements RunStore {
  protected readonly runs = new Map<string, Run>();
  /** Called after every create/update, e.g. to publish run events. */
  onChange?: (run: Run) => void;

  create(fields: Omit<Run, 'runId' | 'createdAt' | 'updatedAt'>): Run {
    const now = stamp();
    const run: Run = { ...fields, runId: randomUUID(), createdAt: now, updatedAt: now };
    this.runs.set(run.runId, run);
    this.persist(run);
    this.onChange?.({ ...run });
    return { ...run };
  }

  get(runId: string): Run | undefined {
    const r = this.runs.get(runId);
    return r ? { ...r } : undefined;
  }

  update(runId: string, patch: Partial<Omit<Run, 'runId' | 'agentId' | 'createdAt'>>): Run {
    const cur = this.runs.get(runId);
    if (!cur) throw new Error(`unknown run ${runId}`);
    const next: Run = { ...cur, ...patch, updatedAt: stamp() };
    this.runs.set(runId, next);
    this.persist(next);
    if (patch.state !== undefined && patch.state !== cur.state) this.onChange?.({ ...next });
    return { ...next };
  }

  list(filter: { agentId?: string | null; active?: boolean } = {}): Run[] {
    return [...this.runs.values()]
      .filter((r) => (!filter.agentId || r.agentId === filter.agentId) && (!filter.active || !isTerminal(r.state)))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((r) => ({ ...r }));
  }

  protected persist(_run: Run): void {}
}

export type FileRunStoreOpenOptions = {
  gcsUri?: string;
  concurrency?: number;
  fetch?: typeof fetch;
  getAccessToken?: () => Promise<string>;
  apiEndpoint?: string;
};

const RUNS_CACHE_FILE = '.runs-cache.json';

let cachedGcsRunsToken: { token: string; expiresAt: number } | undefined;

async function defaultRunsGcsToken(fetchFn: typeof fetch): Promise<string> {
  if (process.env.GOOGLE_OAUTH_ACCESS_TOKEN) return process.env.GOOGLE_OAUTH_ACCESS_TOKEN.trim();
  if (cachedGcsRunsToken && Date.now() < cachedGcsRunsToken.expiresAt - 60_000) return cachedGcsRunsToken.token;
  const res = await fetchFn('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
    headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw new Error(`metadata token request failed (${res.status})`);
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error('metadata token response missing access_token');
  cachedGcsRunsToken = { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 300) * 1000 };
  return data.access_token;
}

/** One JSON document per run, replaced atomically. Survives control-plane restarts. */
export class FileRunStore extends MemoryRunStore {
  constructor(private readonly dir: string, preload = true) {
    super();
    mkdirSync(dir, { recursive: true });
    if (!preload) return;
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.') || !name.endsWith('.json')) continue;
      const run = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Run;
      this.runs.set(run.runId, run);
    }
  }

  /**
   * Asynchronously loads runs using `.runs-cache.json` to skip re-reading terminal runs and,
   * when `gcsUri` is supplied, reads directly from the GCS JSON API with bounded concurrency
   * instead of sequential synchronous reads over GCS FUSE.
   */
  static async open(dir: string, options?: FileRunStoreOpenOptions): Promise<FileRunStore> {
    const store = new FileRunStore(dir, false);
    const cachePath = join(dir, RUNS_CACHE_FILE);
    const cached: Record<string, Run> = {};
    try {
      const raw = JSON.parse(await fsp.readFile(cachePath, 'utf8')) as { runs?: Record<string, Run> };
      if (raw?.runs && typeof raw.runs === 'object') {
        for (const [name, run] of Object.entries(raw.runs)) {
          if (run && typeof run === 'object' && typeof run.runId === 'string' && typeof run.state === 'string') {
            cached[name] = run;
          }
        }
      }
    } catch {
      /* Missing or unreadable cache falls back to reading individual run files. */
    }

    const fetchFn = options?.fetch ?? fetch;
    const tokenFn = options?.getAccessToken ?? (() => defaultRunsGcsToken(fetchFn));
    const endpoint = (options?.apiEndpoint ?? process.env.GCS_API_ENDPOINT ?? 'https://storage.googleapis.com').replace(/\/$/, '');
    const gcsMatch = options?.gcsUri?.trim().match(/^(?:gcs|gs):\/\/([^/]+)\/?(.*)$/);

    let useGcs = false;
    let bucket = '';
    let prefix = '';
    let names: string[] = [];

    if (gcsMatch) {
      bucket = gcsMatch[1];
      prefix = gcsMatch[2] ? `${gcsMatch[2].replace(/\/$/, '')}/` : '';
      try {
        const token = await tokenFn();
        const listed: string[] = [];
        let pageToken: string | undefined;
        do {
          const params = new URLSearchParams({ prefix, fields: 'items(name),nextPageToken' });
          if (pageToken) params.set('pageToken', pageToken);
          const res = await fetchFn(
            `${endpoint}/storage/v1/b/${encodeURIComponent(bucket)}/o?${params.toString()}`,
            { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) },
          );
          if (!res.ok) throw new Error(`GCS runs list failed (${res.status})`);
          const data = (await res.json()) as { items?: Array<{ name?: string }>; nextPageToken?: string };
          for (const item of data.items ?? []) {
            const full = item.name ?? '';
            if (!full.startsWith(prefix)) continue;
            const rel = full.slice(prefix.length);
            if (!rel || rel.includes('/') || rel.startsWith('.') || !rel.endsWith('.json')) continue;
            listed.push(rel);
          }
          pageToken = data.nextPageToken;
        } while (pageToken);
        names = listed;
        useGcs = true;
      } catch (err) {
        console.warn(`[FileRunStore] GCS listing unavailable, falling back to local readdir: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (!useGcs) {
      const entries = await fsp.readdir(dir);
      names = entries.filter((name) => !name.startsWith('.') && name.endsWith('.json'));
    }

    const toFetch: string[] = [];
    for (const name of names) {
      const hit = cached[name];
      if (hit && isTerminal(hit.state)) {
        store.runs.set(hit.runId, hit);
      } else {
        toFetch.push(name);
      }
    }

    if (toFetch.length > 0) {
      const concurrency = Math.max(1, Math.min(options?.concurrency ?? 64, toFetch.length));
      let nextIdx = 0;
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (true) {
            const idx = nextIdx++;
            if (idx >= toFetch.length) break;
            const name = toFetch[idx];
            if (useGcs) {
              const token = await tokenFn();
              const objectName = `${prefix}${name}`;
              const res = await fetchFn(
                `${endpoint}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(objectName)}?alt=media`,
                { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) },
              );
              if (res.status === 404) continue;
              if (!res.ok) throw new Error(`GCS run read failed (${res.status}) for ${name}`);
              const run = JSON.parse(await res.text()) as Run;
              store.runs.set(run.runId, run);
            } else {
              const run = JSON.parse(await fsp.readFile(join(dir, name), 'utf8')) as Run;
              store.runs.set(run.runId, run);
            }
          }
        }),
      );

      // Persist terminal runs snapshot so subsequent cold boots skip re-reading historical runs.
      const terminalSnapshot: Record<string, Run> = {};
      for (const run of store.runs.values()) {
        if (isTerminal(run.state)) {
          terminalSnapshot[`${run.runId}.json`] = run;
        }
      }
      try {
        const tmp = `${cachePath}.${process.pid}.tmp`;
        await fsp.writeFile(tmp, JSON.stringify({ runs: terminalSnapshot }), 'utf8');
        await fsp.rename(tmp, cachePath);
      } catch (err) {
        console.warn(`[FileRunStore] Failed to write ${RUNS_CACHE_FILE}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return store;
  }

  protected persist(run: Run): void {
    const path = join(this.dir, `${run.runId}.json`);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(run));
    renameSync(tmp, path);
  }
}

export { RunTokens } from '@beercanlabs/factory-auth';

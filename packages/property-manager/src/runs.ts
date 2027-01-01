import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AuthenticatedCaller } from '@beercanlabs/factory-bouncer';
import { assertStateWriter, StateFile, stateFileNames, writeFileAtomic } from '@beercanlabs/factory-ledger';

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

/** The steps of a run's start and end, in order. Each is stamped once, by whoever sees it happen. */
export const RUN_STAGES = [
  'launchRequested',
  'launchAccepted',
  'imagePullStarted',
  'imagePulled',
  'containerStarted',
  'memoryReady',
  'workerStarted',
  'firstModelCall',
  'resultReceived',
] as const;
export type RunStage = (typeof RUN_STAGES)[number];
export type RunStages = Partial<Record<RunStage, string>>;

/** `stages` with `stage` stamped. The first stamp of a stage stands, so a retry does not move it. */
export function stampStage(stages: RunStages | undefined, stage: RunStage, at = new Date().toISOString()): RunStages {
  return stages?.[stage] ? stages : { ...stages, [stage]: at };
}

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
  /** When each step of the run happened, for the steps that were seen (`createdAt`, `startedAt` and `readyAt` stay as they are). */
  stages?: RunStages;
  rssMb?: number;
  /** E1.5 (#296): the run that started this helper run, and its agent. Set by the server from the parent run record, never by caller input. */
  parentRunId?: string;
  parentAgentId?: string;
  /** RT7, SK4: the run was given to a container that was already waiting. */
  startedFrom?: 'warm' | 'pool';
  /** RT9: the team this run works for. Set by the control plane after it checked who asked and which teams the agent serves; never read from input. */
  teamId?: string;
  /** RT9: set on the runs of an agent that serves teams. Runs of one lane take turns; runs of different lanes do not wait. Set by the factory. */
  lane?: string;
  /** RT1 (GAP-575): not a chat turn with a person, so the runtime gives it a job's steps. Decided by the factory, never read from input. */
  job?: boolean;
  /** RT3 (GAP-545): which wake started this run, so the same one sent again finds it. Never shown. */
  wakeKey?: { id: string; requestSha256: string };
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

function asRun(raw: unknown): Run {
  if (!raw || typeof (raw as Run).runId !== 'string' || typeof (raw as Run).state !== 'string') throw new Error('not a run');
  return raw as Run;
}

function stamp(): string {
  return new Date().toISOString();
}

export class MemoryRunStore implements RunStore {
  protected readonly runs = new Map<string, Run>();
  /** Each agent's runs, and those not finished, so that no read of one agent scans every run ever made. */
  private readonly byAgent = new Map<string, Set<string>>();
  private readonly live = new Set<string>();
  /** Called after every create/update, e.g. to publish run events. */
  onChange?: (run: Run) => void;

  create(fields: Omit<Run, 'runId' | 'createdAt' | 'updatedAt'>): Run {
    const now = stamp();
    const run: Run = { ...fields, runId: randomUUID(), createdAt: now, updatedAt: now };
    this.keep(run);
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
    this.keep(next);
    this.persist(next);
    if (patch.state !== undefined && patch.state !== cur.state) this.onChange?.({ ...next });
    return { ...next };
  }

  list(filter: { agentId?: string | null; active?: boolean } = {}): Run[] {
    const own = filter.agentId ? this.byAgent.get(filter.agentId) ?? new Set<string>() : undefined;
    const ids: Iterable<string> = filter.active && (!own || this.live.size < own.size) ? this.live : own ?? this.runs.keys();
    const out: Run[] = [];
    for (const id of ids) {
      const r = this.runs.get(id);
      if (r && (!filter.agentId || r.agentId === filter.agentId) && (!filter.active || this.live.has(id))) out.push(r);
    }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)).map((r) => ({ ...r }));
  }

  /** Hold `run`, replacing what was held of it. */
  protected keep(run: Run): void {
    this.runs.set(run.runId, run);
    let own = this.byAgent.get(run.agentId);
    if (!own) this.byAgent.set(run.agentId, (own = new Set()));
    own.add(run.runId);
    if (isTerminal(run.state)) this.live.delete(run.runId);
    else this.live.add(run.runId);
  }

  /** Let go of a run that is kept elsewhere. */
  protected forget(run: Run): void {
    this.runs.delete(run.runId);
    this.live.delete(run.runId);
    const own = this.byAgent.get(run.agentId);
    own?.delete(run.runId);
    if (own && !own.size) this.byAgent.delete(run.agentId);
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

const READERS = 64;

/** The run documents among `names`. A name with a leading dot is no run (an earlier release kept a cache under one). */
const runFileNames = (names: readonly string[]) => stateFileNames(names.filter((n) => !n.startsWith('.')));

/** Run `work` on every item, `width` at a time. */
async function eachOf<T>(items: readonly T[], width: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) await work(items[i], i);
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, width), items.length) }, worker));
}

async function metadataToken(fetchFn: typeof fetch): Promise<string> {
  if (process.env.GOOGLE_OAUTH_ACCESS_TOKEN) return process.env.GOOGLE_OAUTH_ACCESS_TOKEN.trim();
  const res = await fetchFn('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
    headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw new Error(`metadata token request failed (${res.status})`);
  const { access_token: token } = (await res.json()) as { access_token?: string };
  if (!token) throw new Error('the metadata server returned no access token');
  return token;
}

/** The run documents under a `gcs://bucket/prefix`, or undefined when they cannot be listed: the mounted directory has them too. */
async function gcsRuns(uri: string, opts: FileRunStoreOpenOptions): Promise<{ names: string[]; read: (name: string) => Promise<string> } | undefined> {
  const [, bucket, path] = uri.trim().match(/^(?:gcs|gs):\/\/([^/]+)\/?(.*)$/) ?? [];
  if (!bucket) throw new Error(`FACTORY_RUNS_STORE_URI must be a gcs:// address, not ${uri}`);
  const prefix = path ? `${path.replace(/\/$/, '')}/` : '';
  const fetchFn = opts.fetch ?? fetch;
  const objects = `${(opts.apiEndpoint ?? process.env.GCS_API_ENDPOINT ?? 'https://storage.googleapis.com').replace(/\/$/, '')}/storage/v1/b/${encodeURIComponent(bucket)}/o`;
  try {
    const token = await (opts.getAccessToken ?? (() => metadataToken(fetchFn)))();
    const get = async (url: string) => {
      const res = await fetchFn(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`Cloud Storage answered ${res.status}`);
      return res;
    };
    const names = new Set<string>();
    /** One listing, or its first page; whether there was more. */
    const list = async (range: Record<string, string>, all: boolean): Promise<boolean> => {
      let pageToken: string | undefined;
      do {
        // The delimiter leaves the archive's own folder out.
        const params = new URLSearchParams({ prefix, delimiter: '/', fields: 'items(name,generation),nextPageToken', ...range, ...(pageToken ? { pageToken } : {}) });
        const page = (await (await get(`${objects}?${params}`)).json()) as { items?: Array<{ name: string }>; nextPageToken?: string };
        for (const { name } of page.items ?? []) {
          const own = name.startsWith(prefix) ? name.slice(prefix.length) : '';
          if (own && !own.includes('/')) names.add(own);
        }
        pageToken = page.nextPageToken;
      } while (pageToken && all);
      return Boolean(pageToken);
    };
    // Pages of one listing come one after another; a store with many is listed in parts, by the first digit of the run id.
    if (await list({}, false)) {
      const edges = [...'123456789abcdef'].map((digit) => prefix + digit);
      await Promise.all([undefined, ...edges].map((from, k) => list({ ...(from ? { startOffset: from } : {}), ...(edges[k] ? { endOffset: edges[k] } : {}) }, true)));
    }
    return { names: [...names], read: async (name) => (await get(`${objects}/${encodeURIComponent(prefix + name)}?alt=media`)).text() };
  } catch (err) {
    console.warn(`[runs] reading runs from the mounted directory: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/** LG1: read every run document through `opts.fetch`, which keeps them for the start that follows. Writes nothing. */
export async function readRunsAhead(uri: string, opts: FileRunStoreOpenOptions): Promise<void> {
  const bucket = await gcsRuns(uri, opts);
  if (bucket) await eachOf(runFileNames(bucket.names), opts.concurrency ?? READERS, async (name) => void (await bucket.read(name).catch(() => undefined)));
}

/** A finished run leaves the store for its month's archive after this long, and never before last month is over. */
const KEEP_DAYS = 30;

/** Runs that finished before this may be archived: older than 30 days, and not part of last month's report. */
export function archiveBefore(now: Date): string {
  const days = new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString();
  const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString();
  return days < lastMonth ? days : lastMonth;
}

/**
 * One JSON document per run, replaced whole. Survives control-plane restarts. R2: a live run keeps its previous copy; a
 * document that cannot be read never stops the start, is left where it is, and is not written over.
 *
 * R1: runs are never deleted. One finished long ago moves to `archive/<month>/<xx>.jsonl` (by the start of its id, so one
 * run is found without reading the month), and `get` still answers for it; `list` is about the runs still in the store.
 */
export class FileRunStore extends MemoryRunStore {
  private readonly damaged = new Set<string>();

  constructor(private readonly dir: string, load = true) {
    super();
    mkdirSync(dir, { recursive: true });
    if (load) for (const name of runFileNames(readdirSync(dir))) this.take(name);
  }

  /**
   * Open the store reading many documents at once: on a network disk each one is a wait. With `gcsUri` (the bucket the
   * directory is mounted from) they come straight from Cloud Storage. Whatever cannot be read that way is read from disk.
   */
  static async open(dir: string, opts: FileRunStoreOpenOptions = {}): Promise<FileRunStore> {
    const store = new FileRunStore(dir, false);
    const bucket = opts.gcsUri ? await gcsRuns(opts.gcsUri, opts) : undefined;
    const names = runFileNames(bucket?.names ?? readdirSync(dir));
    const found: Array<Run | undefined> = [];
    await eachOf(names, opts.concurrency ?? READERS, async (name, i) => {
      try {
        found[i] = asRun(JSON.parse(bucket ? await bucket.read(name) : await readFile(join(dir, name), 'utf8')));
      } catch {} // read again below, with its previous copy
    });
    names.forEach((name, i) => (found[i] ? store.keep(found[i]!) : store.take(name)));
    return store;
  }

  private take(name: string): void {
    const file = new StateFile<Run>(join(this.dir, name), { parse: asRun });
    const run = file.read();
    if (file.damaged !== undefined) this.damaged.add(name.slice(0, -'.json'.length));
    if (run) this.keep(run);
  }

  get(runId: string): Run | undefined {
    return super.get(runId) ?? this.archived(runId);
  }

  update(runId: string, patch: Partial<Omit<Run, 'runId' | 'agentId' | 'createdAt'>>): Run {
    // A late change to an archived run brings it back; it is archived again, and the later copy counts.
    if (!super.get(runId)) {
      const old = this.archived(runId);
      if (old) this.keep(old);
    }
    return super.update(runId, patch);
  }

  /**
   * Move finished runs that are old enough to their archive. The archive is on disk before a document goes. The documents
   * are removed in the background of whatever else runs: on a network disk, thousands of them take minutes.
   */
  async archive(now = new Date()): Promise<number> {
    const before = archiveBefore(now);
    const files = new Map<string, Run[]>();
    for (const run of this.runs.values()) {
      if (!isTerminal(run.state) || run.updatedAt >= before || this.damaged.has(run.runId)) continue;
      const path = this.archiveFile(run.updatedAt.slice(0, 7), run.runId);
      files.set(path, [...(files.get(path) ?? []), run]);
    }
    let moved = 0;
    for (const [path, planned] of files) {
      // Skip a run that changed while an earlier file was being moved.
      const runs = planned.filter((run) => this.runs.get(run.runId) === run);
      if (!runs.length) continue;
      assertStateWriter();
      mkdirSync(dirname(path), { recursive: true });
      const fd = openSync(path, 'a');
      try {
        writeSync(fd, runs.map((r) => `${JSON.stringify(r)}\n`).join(''));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      // From here the archive answers for these runs, so a change made while the documents go starts from its copy.
      for (const run of runs) this.forget(run);
      await eachOf(runs, READERS, async ({ runId }) => {
        if (!this.runs.has(runId)) {
          assertStateWriter();
          await rm(join(this.dir, `${runId}.json`), { force: true });
          await rm(join(this.dir, `${runId}.json.prev`), { force: true });
        }
        const back = this.runs.get(runId);
        if (back) this.persist(back);
      });
      moved += runs.length;
    }
    return moved;
  }

  private archiveFile(month: string, runId: string): string {
    return join(this.dir, 'archive', month, `${runId.slice(0, 2)}.jsonl`);
  }

  private archived(runId: string): Run | undefined {
    const root = join(this.dir, 'archive');
    if (!/^[0-9a-f]{2}[0-9a-f-]*$/.test(runId) || !existsSync(root)) return undefined;
    for (const month of readdirSync(root).sort().reverse()) {
      const path = this.archiveFile(month, runId);
      if (!existsSync(path)) continue;
      // The last copy counts: a move cut short is repeated by the next start.
      for (const line of readFileSync(path, 'utf8').split('\n').reverse()) {
        if (!line.includes(runId)) continue;
        try {
          const run = asRun(JSON.parse(line));
          if (run.runId === runId) return run;
        } catch {}
      }
    }
    return undefined;
  }

  protected persist(run: Run): void {
    if (this.damaged.has(run.runId)) return console.error(`[runs] run ${run.runId} changed to ${run.state} but its damaged document was not written over`);
    const path = join(this.dir, `${run.runId}.json`);
    const live = !isTerminal(run.state);
    writeFileAtomic(path, JSON.stringify(run), { keepPrevious: live, sync: false });
    if (!live) rmSync(`${path}.prev`, { force: true });
  }
}

export { RunTokens } from '@beercanlabs/factory-auth';

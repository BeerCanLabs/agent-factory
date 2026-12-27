import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AuthenticatedCaller } from '@beercanlabs/factory-bouncer';
import { StateFile, stateFileNames, writeFileAtomic } from '@beercanlabs/factory-ledger';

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
    if (load) for (const name of stateFileNames(readdirSync(dir))) this.take(name);
  }

  /** Open the store reading many documents at once: on a network disk each one is a wait. */
  static async open(dir: string): Promise<FileRunStore> {
    const store = new FileRunStore(dir, false);
    const names = stateFileNames(readdirSync(dir));
    const found: Array<Run | undefined> = [];
    let next = 0;
    const reader = async () => {
      for (let i = next++; i < names.length; i = next++) {
        try {
          found[i] = asRun(JSON.parse(await readFile(join(dir, names[i]), 'utf8')));
        } catch {} // read again below, with its previous copy
      }
    };
    await Promise.all(Array.from({ length: 64 }, reader));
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

  /** Move finished runs that are old enough to their archive. The archive is on disk before a document goes. */
  archive(now = new Date()): number {
    const before = archiveBefore(now);
    const files = new Map<string, Run[]>();
    for (const run of this.runs.values()) {
      if (!isTerminal(run.state) || run.updatedAt >= before || this.damaged.has(run.runId)) continue;
      const path = this.archiveFile(run.updatedAt.slice(0, 7), run.runId);
      files.set(path, [...(files.get(path) ?? []), run]);
    }
    let moved = 0;
    for (const [path, runs] of files) {
      mkdirSync(dirname(path), { recursive: true });
      const fd = openSync(path, 'a');
      try {
        writeSync(fd, runs.map((r) => `${JSON.stringify(r)}\n`).join(''));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      for (const run of runs) {
        rmSync(join(this.dir, `${run.runId}.json`), { force: true });
        rmSync(join(this.dir, `${run.runId}.json.prev`), { force: true });
        this.forget(run);
        moved += 1;
      }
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

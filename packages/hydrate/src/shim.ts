#!/usr/bin/env node
/**
 * Agent task entrypoint. No security role: the gatekeeper-egress enforces egress, the control plane owns state.
 * The shim only makes a stock worker image behave like a factory run:
 *   hydrate mind (or end the run) -> point SDKs at the gatekeeper-egress -> heartbeat -> run worker -> replicate mind -> report crash.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { MindStore, StorageAccess } from './index.js';
import { Mind } from './mind.js';
import { VOLUME_REQUESTS_DIR, isVolumeName } from './notebook.js';
import { gatekeeperEgressEnv } from './gatekeeper-egress-env.js';
import { loadSkillPackages, parsePins } from './skill-packages.js';
import { waitForWork } from './wait-for-work.js';

export { gatekeeperEgressEnv };

function rssMb(pid: number | undefined): number | undefined {
  if (!pid) return undefined;
  try {
    const m = readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)\s+kB/);
    return m ? Math.round(Number(m[1]) / 1024) : undefined;
  } catch {
    return undefined;
  }
}

/** RT3: how long a call to the factory is tried again while the control plane restarts, and the waits between tries. */
const RETRY_FOR_MS = () => Number(process.env.FACTORY_RETRY_SECONDS || '300') * 1000;
const RETRY_FIRST_MS = 250;
const RETRY_MAX_MS = 15_000;
/** No answer at all, or an answer that says the control plane is restarting. */
const restarting = (status: number | undefined): boolean => status === undefined || status === 502 || status === 503 || status === 504;

/** Set when the platform asks the task to stop: nothing waits to try again after that. */
const stopping = new AbortController();

const hasFactory = (): boolean => Boolean(process.env.FACTORY_URL && process.env.FACTORY_RUN_ID && process.env.FACTORY_RUN_TOKEN);

/** RT3: repeats `call` with growing, randomised waits while `again` says so, for `RETRY_FOR_MS` at most. */
async function rideThrough<T>(call: () => Promise<T>, again: (got: T) => boolean): Promise<T> {
  const until = Date.now() + RETRY_FOR_MS();
  let wait = RETRY_FIRST_MS;
  for (;;) {
    const got = await call();
    const pause = wait * (0.5 + Math.random() / 2);
    if (!again(got) || !hasFactory() || stopping.signal.aborted || Date.now() + pause > until) return got;
    await new Promise<void>((resolve) => {
      const t = setTimeout(done, pause);
      function done() {
        clearTimeout(t);
        stopping.signal.removeEventListener('abort', done);
        resolve();
      }
      stopping.signal.addEventListener('abort', done);
    });
    wait = Math.min(wait * 2, RETRY_MAX_MS);
  }
}

async function get(path: string, timeoutMs = 5000): Promise<{ status?: number; body?: unknown }> {
  const base = process.env.FACTORY_URL?.replace(/\/$/, '');
  const runId = process.env.FACTORY_RUN_ID;
  const token = process.env.FACTORY_RUN_TOKEN;
  if (!base || !runId || !token) return {};
  try {
    const res = await fetch(`${base}/api/v1/runs/${runId}/${path}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { status: res.status };
    return { status: res.status, body: await res.json() };
  } catch {
    return {};
  }
}

/** New access is asked for this long before the one held ends. */
const ACCESS_MARGIN_MS = 5 * 60_000;

/**
 * RT9: access to this run's own memory and no other, from the factory. A refusal is an error: the shim never falls back to
 * the container's identity.
 */
export function runMemoryAccess(): () => Promise<StorageAccess> {
  let held: { access: StorageAccess; renewAt: number } | undefined;
  let asking: Promise<StorageAccess> | undefined;
  return async () => {
    if (held && Date.now() < held.renewAt) return held.access;
    asking ??= (async () => {
      const got = await rideThrough(() => get('memory-access', 20_000), (r) => restarting(r.status));
      const access = (got.body as { access?: StorageAccess } | undefined)?.access;
      const until = Date.parse(access?.expiresAt ?? '');
      if (!access || !(until > Date.now())) {
        // Access that has not ended still works: saving goes on with it while the factory cannot be asked.
        if (held && Date.parse(held.access.expiresAt) > Date.now()) return held.access;
        throw new Error(`the factory gave no memory access: ${got.status ?? 'no answer'}`);
      }
      const life = until - Date.now();
      held = { access, renewAt: until - Math.min(ACCESS_MARGIN_MS, life / 2) };
      return access;
    })().finally(() => (asking = undefined));
    return asking;
  };
}

/** SK4: one approved package of this run's agent, from the factory. */
async function skillPackage(id: string): Promise<Buffer> {
  const url = `${process.env.FACTORY_URL?.replace(/\/$/, '')}/api/v1/runs/${process.env.FACTORY_RUN_ID}/skills/${id}/package`;
  const got = await rideThrough(
    async (): Promise<{ status?: number; body?: Buffer }> => {
      try {
        const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.FACTORY_RUN_TOKEN}` }, signal: AbortSignal.timeout(60_000) });
        return { status: res.status, body: res.ok ? Buffer.from(await res.arrayBuffer()) : undefined };
      } catch {
        return {};
      }
    },
    (r) => restarting(r.status),
  );
  if (!got.body) throw new Error(`skill_unavailable: ${id} could not be fetched (${got.status ?? 'no answer'})`);
  return got.body;
}

async function post(path: string, body: unknown, timeoutMs = 5000, key?: string): Promise<number | undefined> {
  const base = process.env.FACTORY_URL?.replace(/\/$/, '');
  const runId = process.env.FACTORY_RUN_ID;
  const token = process.env.FACTORY_RUN_TOKEN;
  if (!base || !runId || !token) return undefined;
  try {
    const res = await fetch(`${base}/api/v1/runs/${runId}/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.status;
  } catch {
    return undefined;
  }
}

/**
 * #345: `/result` triggers synchronous task teardown and queued-run handoff on the control plane, which can exceed 5s
 * on ECS (`stop-task` + `run-task`), so each try gets 30s.
 * RT3: tried again while the control plane restarts. A result ends its run, and a run that has ended refuses its token,
 * so a repeat never counts twice: once a try went unanswered, that refusal means the earlier one arrived.
 */
async function postResult(report: unknown): Promise<number | undefined> {
  const key = randomUUID();
  let unanswered = false;
  let failedOnce = false;
  const status = await rideThrough(
    () => post('result', report, 30_000, key),
    (got) => {
      if (restarting(got)) return (unanswered = true);
      if (got === 500 && !failedOnce) return (failedOnce = true);
      return false;
    },
  );
  return unanswered && status === 401 ? 200 : status;
}

/** The agent's work is saved this soon after it changes the notebook, and not more often than the gap (AM6). */
const LOOK_EVERY_MS = 1000;
const SAVE_GAP_MS = 2000;

/**
 * RT6, AM6: saves the notebook shortly after each change, one save at a time and each with a limit, without holding up the
 * heartbeats.
 */
export class Saver {
  private running: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private lastSave = 0;
  private failing = false;
  private told = false;

  constructor(
    private readonly mind: Pick<Mind, 'save' | 'conflict'>,
    private readonly onConflict: () => void,
    private readonly limitMs = Number(process.env.FACTORY_MIND_SAVE_LIMIT_SECONDS || '30') * 1000,
  ) {}

  start(): void {
    this.timer = setInterval(() => {
      if (!this.running && Date.now() - this.lastSave >= SAVE_GAP_MS) void this.save();
    }, LOOK_EVERY_MS);
  }

  private save(limitMs = this.limitMs): Promise<void> {
    this.running = this.once(limitMs).finally(() => {
      this.running = undefined;
      this.lastSave = Date.now();
    });
    return this.running;
  }

  private async once(limitMs: number): Promise<void> {
    const signal = AbortSignal.timeout(limitMs);
    try {
      // The limit holds even for a step that does not listen to the signal.
      const late = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error(`timed out after ${limitMs}ms`)), { once: true }));
      await Promise.race([this.mind.save({ signal }), late]);
      if (this.failing) console.error('[shim] mind saves work again');
      this.failing = false;
    } catch (err) {
      if (!this.failing) console.error(`[shim] mind save failed: ${err instanceof Error ? err.message : String(err)}`);
      this.failing = true;
    }
    if (this.mind.conflict && !this.told) {
      this.told = true;
      this.onConflict();
    }
  }

  /** The last save, after the worker has ended. False when it did not get through. */
  async finish(limitMs = Number(process.env.FACTORY_FINAL_SYNC_SECONDS || '30') * 1000): Promise<boolean> {
    if (this.timer) clearInterval(this.timer);
    const until = Date.now() + limitMs;
    await this.running;
    await this.save(Math.max(1, until - Date.now()));
    return !this.failing;
  }
}

/** AM3: how often a failed notebook read is tried again before the run ends as `mind_unavailable`. */
const PULL_RETRIES = 3;
/** Retries stop once this much time has gone into reading, so a store that hangs cannot hold a run for four time-outs. */
const PULL_BUDGET_MS = 10 * 60 * 1000;

/**
 * AM3 (GAP-463): reads the notebook, retrying with backoff (2, 8 and 32 seconds by default: a new agent's storage
 * permission can take that long to apply). False when it could not be read completely; the caller must then not start
 * the worker and must not write to the store.
 */
async function readMind(mind: Mind): Promise<boolean> {
  const base = Number(process.env.FACTORY_MIND_PULL_BACKOFF_SECONDS || '2') * 1000;
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      await mind.load(AbortSignal.timeout(PULL_BUDGET_MS));
      return true;
    } catch (err) {
      console.error(`[shim] mind read failed (attempt ${attempt + 1}): ${err instanceof Error ? err.message : String(err)}`);
    }
    if (attempt >= PULL_RETRIES || Date.now() - started > PULL_BUDGET_MS) return false;
    await new Promise((r) => setTimeout(r, base * 4 ** attempt));
  }
}

/**
 * AM3: fetch the closed volumes the agent asked for. The agent writes an empty file named after the volume into
 * `$MEMORY_DIR/.volume-requests/`; the shim pulls the volume into `$MEMORY_DIR/volumes/<name>/` and answers with
 * `<name>.done`, or `<name>.error` holding the reason. The agent never touches storage itself (platform traffic, E6).
 */
export async function serveVolumeRequests(mind: Pick<Mind, 'fetchVolume'>, dir: string): Promise<void> {
  // Whatever the agent left in the request folder, the shim keeps running (an exception here would end the run unsynced).
  try {
    const requests = join(dir, VOLUME_REQUESTS_DIR);
    if (!existsSync(requests) || !statSync(requests).isDirectory()) return;
    for (const name of readdirSync(requests)) {
      if (name.endsWith('.done') || name.endsWith('.error')) continue;
      const at = join(requests, name);
      try {
        rmSync(`${at}.done`, { force: true });
        rmSync(`${at}.error`, { force: true });
        if (!isVolumeName(name)) throw new Error('invalid volume name');
        await mind.fetchVolume(name);
        writeFileSync(`${at}.done`, '');
      } catch (err) {
        try {
          writeFileSync(`${at}.error`, err instanceof Error ? err.message : String(err));
        } catch {}
      }
      try {
        rmSync(at, { recursive: true, force: true });
      } catch {}
    }
  } catch (err) {
    console.error(`[shim] volume requests: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function main(argv: string[]): Promise<number> {
  // RT4: what only the container can say about its start. Sent with the heartbeat until the factory has it.
  let stages: Record<string, string> | undefined = { containerStarted: new Date().toISOString() };
  const cmd = argv[0] === '--' ? argv.slice(1) : argv;
  if (!cmd.length) {
    console.error('usage: factory-shim [--] <worker command...>');
    return 2;
  }
  if (process.env.FACTORY_READY_ID) {
    if (!(await waitForWork())) return 0;
    stages = {}; // RT4: this container started before its run was asked for
  }
  // SK4: a container that waited has no skills in its image. All of them are checked before any is used, or the run ends.
  const pins = process.env.FACTORY_SKILL_PACKAGES;
  if (pins) {
    try {
      const got = await loadSkillPackages(parsePins(pins), skillPackage, `/tmp/factory-skills-${process.env.FACTORY_RUN_ID}`);
      process.env.SKILLS_DIR = got.skillsDir;
      process.env.FACTORY_SKILLS_MANIFEST = got.manifest;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.error(`[shim] ${error}: the worker was not started`);
      const status = await postResult({ status: 'failed', error });
      if (status === undefined || status >= 300) console.error(`[shim] result was not accepted: ${status ?? 'no response'}`);
      return 1;
    }
  }
  const dir = process.env.MEMORY_DIR;
  if (!dir) {
    console.error('[shim] MEMORY_DIR must be set');
    return 2;
  }
  const store: MindStore = { root: process.env.MEMORY_STORE_DIR ?? '', uri: process.env.MEMORY_STORE_URI };
  if (process.env.FACTORY_MEMORY_ACCESS === 'run' && /^(s3|gs|gcs):/.test(store.uri ?? '')) store.access = runMemoryAccess();
  const prefix = process.env.MEMORY_PREFIX;
  const usesStore = Boolean(store.uri || store.root);
  const isPurposeBuilt = process.env.FACTORY_MEMORY_ARCHETYPE === 'purpose-built';
  // E1.4, AM3: a helper run and an activation check start with FACTORY_MEMORY=false (no mind store). Skip pull/push entirely;
  // a sync failure must not fail the worker.
  const memoryDisabled = process.env.FACTORY_MEMORY === 'false';
  const syncsMind = usesStore && !isPurposeBuilt && !memoryDisabled;
  // The worker always finds its folder, whether or not a notebook is read into it.
  mkdirSync(dir, { recursive: true });
  // AM3: no complete read, no run. Returning here also means no periodic or final push.
  const mind = usesStore && prefix && !memoryDisabled ? new Mind(store, prefix, dir, { runId: process.env.FACTORY_RUN_ID, giveMerges: syncsMind }) : undefined;
  if (syncsMind && mind && !(await readMind(mind))) {
    console.error('[shim] mind_unavailable: the worker was not started and nothing was written to the store');
    const status = await postResult({ status: 'failed', error: 'mind_unavailable' });
    if (status === undefined || status >= 300) console.error(`[shim] result was not accepted: ${status ?? 'no response'}`);
    return 1;
  }

  if (syncsMind && mind) stages.memoryReady = new Date().toISOString();

  // Prefetch run input to bridge it via FACTORY_INPUT and FACTORY_INPUT_FILE for decoupled workers
  const runId = process.env.FACTORY_RUN_ID;
  const defaultResultFile = runId ? `/tmp/factory-result-${runId}.json` : undefined;
  const resultFile = process.env.FACTORY_RESULT_FILE || defaultResultFile;

  const defaultInputFile = runId ? `/tmp/factory-input-${runId}.json` : undefined;
  const inputFile = process.env.FACTORY_INPUT_FILE || defaultInputFile;

  if (inputFile && existsSync(inputFile)) {
    try { rmSync(inputFile, { force: true }); } catch {}
  }
  if (resultFile && existsSync(resultFile)) {
    try { rmSync(resultFile, { force: true }); } catch {}
  }

  let inputVal = process.env.FACTORY_INPUT;
  if (!inputVal) {
    const fetched = (await rideThrough(() => get('input'), (got) => restarting(got.status))).body as { input?: unknown } | undefined;
    if (fetched && fetched.input !== undefined) {
      inputVal = typeof fetched.input === 'string' ? fetched.input : JSON.stringify(fetched.input);
    }
  }
  if (inputVal !== undefined && inputFile) {
    try {
      writeFileSync(inputFile, inputVal, 'utf8');
    } catch {
      // Ignore tmp file write error
    }
  }

  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    ...gatekeeperEgressEnv(process.env),
    FACTORY_INPUT: inputVal,
  };
  if (inputFile) childEnv.FACTORY_INPUT_FILE = inputFile;
  if (resultFile) childEnv.FACTORY_RESULT_FILE = resultFile;

  const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', env: childEnv });
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
      stopping.abort();
      child.kill(sig);
    });
  }

  const beatEvery = Number(process.env.FACTORY_HEARTBEAT_SECONDS || '15') * 1000;
  stages.workerStarted = new Date().toISOString();
  const beat = async () => {
    const status = await post('heartbeat', { rssMb: rssMb(child.pid), ...(stages ? { stages } : {}) });
    if (status !== undefined && status < 300) stages = undefined;
  };
  void beat();
  const hb = setInterval(() => void beat(), beatEvery);
  // AM6: a conflict is reported at once, for the ledger. The run goes on; its saves go to a copy of their own.
  const saver = syncsMind && mind ? new Saver(mind, () => void post('heartbeat', { rssMb: rssMb(child.pid), mindConflict: true })) : undefined;
  saver?.start();
  let serving = false;
  const volumes = mind
    ? setInterval(() => {
        if (serving) return;
        serving = true;
        void serveVolumeRequests(mind, dir).finally(() => (serving = false));
      }, 1000)
    : undefined;

  const code: number = await new Promise((resolve) => {
    child.on('exit', (c, signal) => resolve(c ?? (signal ? 128 : 1)));
    child.on('error', (err) => {
      console.error(`[shim] could not start worker: ${err.message}`);
      resolve(127);
    });
  });
  if (volumes) clearInterval(volumes);
  // #339: heartbeats keep running through the last save, and its limit means it never holds the result back for long.
  if (saver) {
    const started = Date.now();
    const saved = await saver.finish();
    console.error(`[shim] final mind save ${saved ? 'ok' : 'failed'} in ${Date.now() - started}ms`);
    // AM6: what this run last learned is not in the store. The factory is told, so it is not only a line in a log.
    if (!saved) await post('heartbeat', { mindSaveFailed: true });
  }

  let report: unknown;
  if (code === 0) {
    // If the decoupled worker wrote a result file, automatically report it to the factory
    if (resultFile && existsSync(resultFile)) {
      try {
        report = JSON.parse(readFileSync(resultFile, 'utf8'));
      } catch (err) {
        console.error(`[shim] could not report result from ${resultFile}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else {
    // If the worker died without reporting, say so now instead of waiting for task reconciliation.
    report = { status: 'failed', error: `worker exited ${code}` };
  }
  if (report !== undefined) {
    const status = await postResult(report);
    if (status === undefined || status >= 300) console.error(`[shim] result was not accepted: ${status ?? 'no response'}`);
  }
  clearInterval(hb); // RT3: they keep running while the result waits for the factory to answer
  return code;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}

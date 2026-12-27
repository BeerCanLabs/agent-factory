#!/usr/bin/env node
/**
 * Agent task entrypoint. No security role: the gatekeeper-egress enforces egress, the control plane owns state.
 * The shim only makes a stock worker image behave like a factory run:
 *   hydrate mind (or end the run) -> point SDKs at the gatekeeper-egress -> heartbeat -> run worker -> replicate mind -> report crash.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { VOLUME_REQUESTS_DIR, isVolumeName, pullMind, pullVolume, pushMind, syncCommand, syncEnv, type MindStore } from './index.js';
import { gatekeeperEgressEnv } from './gatekeeper-egress-env.js';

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

async function get(path: string): Promise<{ status?: number; body?: unknown }> {
  const base = process.env.FACTORY_URL?.replace(/\/$/, '');
  const runId = process.env.FACTORY_RUN_ID;
  const token = process.env.FACTORY_RUN_TOKEN;
  if (!base || !runId || !token) return {};
  try {
    const res = await fetch(`${base}/api/v1/runs/${runId}/${path}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { status: res.status };
    return { status: res.status, body: await res.json() };
  } catch {
    return {};
  }
}

async function post(path: string, body: unknown, timeoutMs = 5000): Promise<number | undefined> {
  const base = process.env.FACTORY_URL?.replace(/\/$/, '');
  const runId = process.env.FACTORY_RUN_ID;
  const token = process.env.FACTORY_RUN_TOKEN;
  if (!base || !runId || !token) return undefined;
  try {
    const res = await fetch(`${base}/api/v1/runs/${runId}/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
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
  let unanswered = false;
  let failedOnce = false;
  const status = await rideThrough(
    () => post('result', report, 30_000),
    (got) => {
      if (restarting(got)) return (unanswered = true);
      if (got === 500 && !failedOnce) return (failedOnce = true);
      return false;
    },
  );
  return unanswered && status === 401 ? 200 : status;
}

/**
 * #339: the final mind push runs off the event loop and is bounded, so heartbeats keep flowing while it runs and a stalled
 * upload can never hold back the run's result (the factory stops the task once the result lands, so the push goes first).
 * The steps are recorded from `pushMind` and replayed in order; a failed step aborts the rest, as the sync push does.
 */
export async function pushMindBounded(store: MindStore, prefix: string, dir: string, timeoutMs: number): Promise<'ok' | 'failed' | 'timed_out'> {
  const steps: Array<{ cmd: string; args: string[] }> = [];
  try {
    pushMind(store, prefix, dir, (cmd, args) => void steps.push({ cmd, args }));
  } catch (err) {
    console.error(`[shim] mind push failed: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
  const deadline = Date.now() + timeoutMs;
  for (const step of steps) {
    const c = syncCommand(step.cmd, step.args);
    const left = deadline - Date.now();
    if (left <= 0) return 'timed_out';
    const outcome: 'ok' | 'failed' | 'timed_out' = await new Promise((resolve) => {
      const p = spawn(c.file, c.args, { stdio: 'inherit', env: syncEnv() });
      const t = setTimeout(() => {
        p.kill('SIGKILL');
        resolve('timed_out');
      }, left);
      p.on('error', () => {
        clearTimeout(t);
        resolve('failed');
      });
      p.on('exit', (code) => {
        clearTimeout(t);
        resolve(code === 0 ? 'ok' : 'failed');
      });
    });
    if (outcome !== 'ok') {
      console.error(`[shim] mind push ${outcome === 'timed_out' ? `timed out after ${timeoutMs}ms` : 'failed'} (${step.cmd} ${step.args.slice(0, 2).join(' ')})`);
      return outcome;
    }
  }
  return 'ok';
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
async function pullMindWithRetry(store: MindStore, prefix: string, dir: string): Promise<boolean> {
  const base = Number(process.env.FACTORY_MIND_PULL_BACKOFF_SECONDS || '2') * 1000;
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      pullMind(store, prefix, dir);
      return true;
    } catch (err) {
      console.error(`[shim] mind read failed (attempt ${attempt + 1}): ${err instanceof Error ? err.message : String(err)}`);
    }
    if (attempt >= PULL_RETRIES || Date.now() - started > PULL_BUDGET_MS) return false;
    await new Promise((r) => setTimeout(r, base * 4 ** attempt));
  }
}

function safePush(store: MindStore, prefix: string | undefined, dir: string) {
  if (!prefix) return;
  try {
    pushMind(store, prefix, dir);
  } catch (err) {
    console.error(`[shim] mind push failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * AM3: fetch the closed volumes the agent asked for. The agent writes an empty file named after the volume into
 * `$MEMORY_DIR/.volume-requests/`; the shim pulls the volume into `$MEMORY_DIR/volumes/<name>/` and answers with
 * `<name>.done`, or `<name>.error` holding the reason. The agent never touches storage itself (platform traffic, E6).
 */
export function serveVolumeRequests(store: MindStore, prefix: string, dir: string, fetchVolume: typeof pullVolume = pullVolume): void {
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
        fetchVolume(store, prefix, name, dir);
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
  const cmd = argv[0] === '--' ? argv.slice(1) : argv;
  if (!cmd.length) {
    console.error('usage: factory-shim [--] <worker command...>');
    return 2;
  }
  const dir = process.env.MEMORY_DIR;
  if (!dir) {
    console.error('[shim] MEMORY_DIR must be set');
    return 2;
  }
  const store: MindStore = { root: process.env.MEMORY_STORE_DIR ?? '', uri: process.env.MEMORY_STORE_URI };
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
  if (syncsMind && prefix && !(await pullMindWithRetry(store, prefix, dir))) {
    console.error('[shim] mind_unavailable: the worker was not started and nothing was written to the store');
    const status = await postResult({ status: 'failed', error: 'mind_unavailable' });
    if (status === undefined || status >= 300) console.error(`[shim] result was not accepted: ${status ?? 'no response'}`);
    return 1;
  }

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
  const beat = () => void post('heartbeat', { rssMb: rssMb(child.pid) });
  beat();
  const hb = setInterval(beat, beatEvery);
  const syncEvery = Number(process.env.FACTORY_MIND_SYNC_SECONDS || '60') * 1000;
  const sync = syncsMind ? setInterval(() => safePush(store, prefix, dir), syncEvery) : undefined;
  const volumes = usesStore && prefix && !memoryDisabled ? setInterval(() => serveVolumeRequests(store, prefix, dir), 1000) : undefined;

  const code: number = await new Promise((resolve) => {
    child.on('exit', (c, signal) => resolve(c ?? (signal ? 128 : 1)));
    child.on('error', (err) => {
      console.error(`[shim] could not start worker: ${err.message}`);
      resolve(127);
    });
  });
  if (sync) clearInterval(sync);
  if (volumes) clearInterval(volumes);
  // #339: heartbeats keep running through the final push; the push is bounded so the result is never held back by it.
  if (syncsMind && prefix) {
    const started = Date.now();
    const outcome = await pushMindBounded(store, prefix, dir, Number(process.env.FACTORY_FINAL_SYNC_SECONDS || '45') * 1000);
    console.error(`[shim] final mind push ${outcome} in ${Date.now() - started}ms`);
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

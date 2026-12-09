/**
 * `factory fleet install | upgrade | status` (BF-12): the SDLC fleet installer, loaded the way the infrastructure
 * commands load the installer (docs/design/fleet-installer-factory-contract.md section 2). The command itself lives in
 * agentic-sdlc (`agentic-sdlc/fleet`, `run(argv, io, ctx)`); the CLI supplies the context: the person's own
 * authenticated client (session and keychain stay here), the policy env budget from the contract, the CLI version, and
 * the waits. agentic-sdlc has no wait loop of its own, so `waitRun` and `until` are the CLI's.
 */

import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { evaluatePolicyEnvBudget } from '@beercanlabs/factory-contract';
import type { FactoryResponse } from './client.js';

/** The fleet command module (agentic-sdlc's package export). */
export const FLEET_MODULE = 'agentic-sdlc/fleet';

/** Run states after which a run changes no more (property-manager TERMINAL_STATES). */
export const TERMINAL_RUN_STATES: ReadonlySet<string> = new Set(['DONE', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'PRE_FLIGHT_MISSING_SECRET']);

/** Default pause between two reads of a run or a pending value; FACTORY_FLEET_POLL_MS overrides it. */
export const DEFAULT_POLL_MS = 3000;

export type FleetIo = {
  stdout: { write: (text: string, cb?: () => void) => boolean | void; isTTY?: boolean };
  stderr: { write: (text: string, cb?: () => void) => boolean | void; isTTY?: boolean };
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
};

export type RunRecord = { state: string; result?: unknown; error?: string } & Record<string, unknown>;

export type FleetContext = {
  instance: string;
  request: (method: string, path: string, body?: unknown) => Promise<FactoryResponse>;
  evaluatePolicyEnvBudget: typeof evaluatePolicyEnvBudget;
  version: string;
  /** Reads `GET /api/v1/runs/:id` until the run ends or the timeout passes; resolves to the last read. */
  waitRun: (runId: string, opts?: { timeoutSeconds?: number }) => Promise<RunRecord>;
  /** Calls `read` again after a pause while its value says `{ pending: true }`, up to the timeout; resolves to the last value. */
  until: <T>(read: () => Promise<T>, opts?: { timeoutSeconds?: number }) => Promise<T>;
};

export type FleetModule = { run: (argv: string[], io: FleetIo, ctx: FleetContext) => Promise<number> };

export const isFleetCommand = (argv: string[]): boolean => argv[0] === 'fleet';

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The poll interval: FACTORY_FLEET_POLL_MS when it is a whole number of milliseconds from 100 to 600000. */
export function pollMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FACTORY_FLEET_POLL_MS?.trim();
  if (!raw) return DEFAULT_POLL_MS;
  const n = /^\d{1,6}$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= 100 && n <= 600_000)) throw new Error('FACTORY_FLEET_POLL_MS must be a whole number of milliseconds from 100 to 600000');
  return n;
}

/**
 * The context the fleet command runs with. `request` is the person's own client (FactoryClient.request): the fleet
 * module never sees a credential. `sleep` and `now` are for tests.
 */
export function fleetContext(opts: {
  instance: string;
  request: FleetContext['request'];
  version: string;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): FleetContext {
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const interval = opts.intervalMs ?? DEFAULT_POLL_MS;
  const deadlineOf = (timeoutSeconds: number | undefined) => now() + Math.max(0, timeoutSeconds ?? 0) * 1000;

  async function waitRun(runId: string, { timeoutSeconds }: { timeoutSeconds?: number } = {}): Promise<RunRecord> {
    if (typeof runId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(runId)) throw new Error('waitRun: not a run id');
    const deadline = deadlineOf(timeoutSeconds);
    for (;;) {
      const r = await opts.request('GET', `/api/v1/runs/${encodeURIComponent(runId)}`);
      if (r.status !== 200) throw new Error(`could not read run ${runId} (HTTP ${r.status})`);
      const run = r.body as RunRecord;
      if (typeof run?.state !== 'string') throw new Error(`run ${runId} has no state`);
      if (TERMINAL_RUN_STATES.has(run.state) || now() >= deadline) return run;
      await sleep(interval);
    }
  }

  async function until<T>(read: () => Promise<T>, { timeoutSeconds }: { timeoutSeconds?: number } = {}): Promise<T> {
    const deadline = deadlineOf(timeoutSeconds);
    for (;;) {
      const value = await read();
      const pending = Boolean(value && typeof value === 'object' && (value as { pending?: unknown }).pending === true);
      if (!pending || now() >= deadline) return value;
      await sleep(interval);
    }
  }

  return { instance: opts.instance, request: opts.request, evaluatePolicyEnvBudget, version: opts.version, waitRun, until };
}

/**
 * Loads the fleet command module: agentic-sdlc's package export, or the absolute file FACTORY_FLEET_MODULE names (a
 * local agentic-sdlc checkout, `.../scripts/fleet-command.mjs`, until the package is published).
 */
export async function loadFleetModule(env: NodeJS.ProcessEnv = process.env, load: (specifier: string) => Promise<unknown> = (s) => import(s)): Promise<FleetModule> {
  const file = env.FACTORY_FLEET_MODULE?.trim();
  if (file && !isAbsolute(file)) throw new Error('FACTORY_FLEET_MODULE must be an absolute path to the fleet command module');
  const specifier = file ? pathToFileURL(file).href : FLEET_MODULE;
  let mod: unknown;
  try {
    mod = await load(specifier);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      throw new Error(`the fleet command is not installed (${file ? 'FACTORY_FLEET_MODULE' : FLEET_MODULE} not found). Install agentic-sdlc next to the CLI, or set FACTORY_FLEET_MODULE to its scripts/fleet-command.mjs`);
    }
    throw err;
  }
  const run = (mod as { run?: unknown })?.run;
  if (typeof run !== 'function') throw new Error('the fleet command module has no run(argv, io, ctx)');
  return { run: run as FleetModule['run'] };
}

/**
 * `factory fleet <command> ...`: loads the module and runs it with the person's client. argv is what follows `fleet`.
 * Resolves to the module's exit code.
 */
export async function runFleetCommand(argv: string[], deps: {
  instance: string;
  request: FleetContext['request'];
  version: string;
  io: FleetIo;
  env?: NodeJS.ProcessEnv;
  load?: (specifier: string) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<number> {
  const env = deps.env ?? process.env;
  const intervalMs = pollMs(env);
  const fleet = await loadFleetModule(env, deps.load);
  const ctx = fleetContext({ instance: deps.instance, request: deps.request, version: deps.version, intervalMs, ...(deps.sleep ? { sleep: deps.sleep } : {}), ...(deps.now ? { now: deps.now } : {}) });
  return fleet.run(argv, deps.io, ctx);
}

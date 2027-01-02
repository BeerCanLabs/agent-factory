/**
 * Command modules: `factory <name> ...` runs a module the person configured, as `run(argv, io, ctx)`. The factory CLI
 * knows no module by name (what a module installs or manages is its own concern; see
 * docs/design/fleet-installer-factory-contract.md for one example). A module is an absolute path in the CLI config
 * (`modules`) or in FACTORY_COMMAND_MODULES (`name=/abs/path,name2=/abs/path2`), nothing else: never a package name and
 * never a relative path.
 *
 * What a module can do: `ctx.request` is the person's own authenticated client, so a module acts with the person's FULL
 * session, including `--as <principal>` when the person passed it, and can make any request the person could. The CLI
 * does not hand over the raw credential, but it hands over its use. Configure only modules you trust, and run
 * `factory --verbose <name> ...` to see which file was loaded.
 */

import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { evaluatePolicyEnvBudget } from '@beercanlabs/factory-contract';
import type { FactoryResponse } from './client.js';

/** Run states after which a run changes no more (property-manager TERMINAL_STATES). */
export const TERMINAL_RUN_STATES: ReadonlySet<string> = new Set(['DONE', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'PRE_FLIGHT_MISSING_SECRET']);

/** The pause between two reads when neither the module nor the CLI config says otherwise. */
export const DEFAULT_POLL_MS = 3000;
export const MIN_POLL_MS = 100;
export const MAX_POLL_MS = 600_000;

/** Words that are the CLI's own commands: a module can never take one. */
export const BUILT_IN_COMMANDS: ReadonlySet<string> = new Set([
  'login', 'logout', 'whoami', 'config', 'keys', 'speak-as', 'speakas', 'skill', 'connector', 'addon', 'help',
  'install', 'plan', 'upgrade', 'teardown', 'images', 'update', 'status', 'readiness',
]);

const MODULE_NAME = /^[a-z][a-z0-9-]{0,31}$/;

export type ModuleTable = Record<string, string>;

export type ModuleIo = {
  stdout: { write: (text: string, cb?: () => void) => boolean | void; isTTY?: boolean };
  stderr: { write: (text: string, cb?: () => void) => boolean | void; isTTY?: boolean };
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
};

export type RunRecord = { state: string; result?: unknown; error?: string } & Record<string, unknown>;

export type ModuleContext = {
  instance: string;
  /** The person's own authenticated client: it acts with their full session, including `--as`. */
  request: (method: string, path: string, body?: unknown) => Promise<FactoryResponse>;
  evaluatePolicyEnvBudget: typeof evaluatePolicyEnvBudget;
  version: string;
  /**
   * Reads `GET /api/v1/runs/:id` until the run ends or `timeoutSeconds` passes; resolves to the last read.
   * `timeoutSeconds` 0 (or none) is one read.
   */
  waitRun: (runId: string, opts?: { timeoutSeconds?: number }) => Promise<RunRecord>;
  /**
   * Calls `read` again after a pause while its value says `{ pending: true }`, up to `timeoutSeconds`; resolves to the
   * last value. `timeoutSeconds` 0 (or none) is one read.
   */
  until: <T>(read: () => Promise<T>, opts?: { timeoutSeconds?: number }) => Promise<T>;
};

/** A module: `run`, and optionally `pollMs`, the pause between its reads. */
export type CommandModule = { run: (argv: string[], io: ModuleIo, ctx: ModuleContext) => Promise<number>; pollMs?: number };

export function parseModuleName(raw: string): string {
  if (!MODULE_NAME.test(raw)) throw new Error(`"${raw.slice(0, 40)}" is not a module name (lower-case letters, digits and -, starting with a letter, at most 32)`);
  if (BUILT_IN_COMMANDS.has(raw)) throw new Error(`"${raw}" is a built-in command; a module cannot take it`);
  return raw;
}

export function parseModulePath(raw: string): string {
  if (typeof raw !== 'string' || !isAbsolute(raw) || /[\u0000-\u001f]/.test(raw)) throw new Error('a module is an absolute path to a file (no package names, no relative paths)');
  return raw;
}

/** `name=/abs/path,name2=/abs/path2`. Throws on anything else. */
export function parseModuleList(raw: string | undefined): ModuleTable {
  const out: ModuleTable = {};
  if (!raw?.trim()) return out;
  for (const part of raw.split(',')) {
    const at = part.indexOf('=');
    if (at < 0) throw new Error('FACTORY_COMMAND_MODULES is name=/absolute/path, comma separated');
    out[parseModuleName(part.slice(0, at).trim())] = parseModulePath(part.slice(at + 1).trim());
  }
  return out;
}

/** Hand-edited config: a bad entry is ignored, as the other settings are. */
export function modulesFromConfig(raw: unknown): ModuleTable {
  const out: ModuleTable = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [name, path] of Object.entries(raw as Record<string, unknown>)) {
    try { out[parseModuleName(name)] = parseModulePath(path as string); } catch { /* ignored */ }
  }
  return out;
}

/** The modules in force: the config's, with FACTORY_COMMAND_MODULES adding to or replacing them by name. */
export function moduleTable(config: ModuleTable | undefined, env: NodeJS.ProcessEnv = process.env): ModuleTable {
  return { ...(config ?? {}), ...parseModuleList(env.FACTORY_COMMAND_MODULES) };
}

export function parsePollMs(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : /^\d{1,6}$/.test(String(raw ?? '').trim()) ? Number(String(raw).trim()) : NaN;
  if (!Number.isInteger(n) || n < MIN_POLL_MS || n > MAX_POLL_MS) throw new Error(`the poll interval is a whole number of milliseconds from ${MIN_POLL_MS} to ${MAX_POLL_MS}`);
  return n;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function timeoutOf(opts: { timeoutSeconds?: number } | undefined): number {
  const t = opts?.timeoutSeconds;
  if (t === undefined) return 0;
  if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) throw new Error('timeoutSeconds is a number of seconds, 0 or more (0 is one read)');
  return t;
}

/**
 * The context a module runs with. `request` is the person's own client (FactoryClient.request). `sleep` and `now` are
 * for tests.
 */
export function moduleContext(opts: {
  instance: string;
  request: ModuleContext['request'];
  version: string;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): ModuleContext {
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const interval = opts.intervalMs ?? DEFAULT_POLL_MS;

  async function waitRun(runId: string, o?: { timeoutSeconds?: number }): Promise<RunRecord> {
    if (typeof runId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(runId)) throw new Error('waitRun: not a run id');
    const deadline = now() + timeoutOf(o) * 1000;
    for (;;) {
      const r = await opts.request('GET', `/api/v1/runs/${encodeURIComponent(runId)}`);
      if (r.status !== 200) throw new Error(`could not read run ${runId} (HTTP ${r.status})`);
      const run = r.body as RunRecord;
      if (typeof run?.state !== 'string') throw new Error(`run ${runId} has no state`);
      if (TERMINAL_RUN_STATES.has(run.state) || now() >= deadline) return run; // 0 seconds: this first read is the only one
      await sleep(interval);
    }
  }

  async function until<T>(read: () => Promise<T>, o?: { timeoutSeconds?: number }): Promise<T> {
    const deadline = now() + timeoutOf(o) * 1000;
    for (;;) {
      const value = await read();
      const pending = Boolean(value && typeof value === 'object' && (value as { pending?: unknown }).pending === true);
      if (!pending || now() >= deadline) return value;
      await sleep(interval);
    }
  }

  return { instance: opts.instance, request: opts.request, evaluatePolicyEnvBudget, version: opts.version, waitRun, until };
}

/** Loads one configured module by its absolute path. */
export async function loadCommandModule(name: string, path: string, load: (specifier: string) => Promise<unknown> = (s) => import(s)): Promise<CommandModule> {
  parseModulePath(path);
  let mod: unknown;
  try {
    mod = await load(pathToFileURL(path).href);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') throw new Error(`the "${name}" module is configured as ${path}, which is not there`);
    throw err;
  }
  const m = mod as { run?: unknown; pollMs?: unknown };
  if (typeof m?.run !== 'function') throw new Error(`the "${name}" module (${path}) has no run(argv, io, ctx)`);
  return { run: m.run as CommandModule['run'], ...(m.pollMs !== undefined ? { pollMs: parsePollMs(m.pollMs) } : {}) };
}

/**
 * `factory <name> ...`: loads the configured module and runs it with the person's client. argv is what follows the
 * name. The pause between reads is the module's `pollMs`, else the CLI config's, else the default. With `verbose`, the
 * module's path is printed to stderr first.
 */
export async function runCommandModule(name: string, path: string, argv: string[], deps: {
  instance: string;
  request: ModuleContext['request'];
  version: string;
  io: ModuleIo;
  configPollMs?: number;
  verbose?: boolean;
  load?: (specifier: string) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<number> {
  if (deps.verbose) deps.io.stderr.write(`module ${name}: ${path}\n`);
  const mod = await loadCommandModule(name, path, deps.load);
  const ctx = moduleContext({ instance: deps.instance, request: deps.request, version: deps.version, intervalMs: mod.pollMs ?? deps.configPollMs ?? DEFAULT_POLL_MS, ...(deps.sleep ? { sleep: deps.sleep } : {}), ...(deps.now ? { now: deps.now } : {}) });
  return mod.run(argv, deps.io, ctx);
}

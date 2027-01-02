import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { redactSecrets } from '@beercanlabs/factory-ledger';

/**
 * Prompt traces (DESIGN_AUTHORITY.md §6.5): off by default; private to the service (0600 in 0700 directories); removed
 * after their retention time whether or not their agent runs again; written after the call, which never waits for them.
 */
export type TraceConfig = {
  enabled: boolean;
  ttlMs: number;
  dir: string;
};

const TRUTH = new Set(['1', 'true', 'on', 'yes']);
/** Traces being written at once; past this a slow disk loses traces, never memory. */
const MAX_WRITING = 64;
const PRUNE_EVERY_MS = 5 * 60_000;

let writing = 0;
const pruned = new Map<string, ReturnType<typeof setInterval>>();

export function traceConfigFromEnv(env: NodeJS.ProcessEnv = process.env): TraceConfig {
  const enabled = TRUTH.has((env.FACTORY_TRACE_PROMPTS ?? '').trim().toLowerCase());
  const root = env.FACTORY_TRACE_DIR || env.MEMORY_DIR || '';
  const ttlSec = Number.parseInt(env.FACTORY_TRACE_TTL_SECONDS ?? '86400', 10);
  const ttlMs = Number.isFinite(ttlSec) ? Math.max(0, ttlSec) * 1000 : 86_400_000;
  const cfg = {
    enabled: enabled && Boolean(root),
    ttlMs,
    dir: root ? join(root, 'traces') : '',
  };
  // Every agent's traces are under this directory, one folder each.
  if (cfg.enabled) keepPruned(cfg.dir, cfg.ttlMs);
  return cfg;
}

function keepPruned(dir: string, ttlMs: number): void {
  if (!dir || ttlMs <= 0 || pruned.has(dir)) return;
  const run = () => void pruneTraces(dir, ttlMs);
  const timer = setInterval(run, Math.min(PRUNE_EVERY_MS, Math.max(1000, ttlMs / 2)));
  timer.unref();
  pruned.set(dir, timer);
  run();
}

/** Remove the traces older than `ttlMs` in `dir` and its folders. Resolves how many went; never rejects. */
export async function pruneTraces(dir: string, ttlMs: number, now = Date.now()): Promise<number> {
  if (!dir || ttlMs <= 0) return 0;
  let removed = 0;
  const names = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of names) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      removed += await pruneTraces(path, ttlMs, now);
      continue;
    }
    try {
      if (!entry.isFile() || now - (await stat(path)).mtimeMs <= ttlMs) continue;
      await unlink(path);
      removed += 1;
    } catch {
      /* gone already */
    }
  }
  return removed;
}

export type TraceRecord = {
  timestamp: string;
  requestId: string;
  kind: 'llm' | 'mcp';
  model?: string;
  request?: unknown;
  response?: unknown;
};

/** Write one trace. Resolves its path, or null when it was not written; never rejects, so a caller need not wait for it. */
export async function writeTrace(cfg: TraceConfig, record: TraceRecord, secrets: Iterable<string> = []): Promise<string | null> {
  if (!cfg.enabled || !cfg.dir || writing >= MAX_WRITING) return null;
  writing += 1;
  try {
    const safeId = record.requestId.replace(/[^a-zA-Z0-9._-]/g, '');
    const path = join(cfg.dir, `${record.timestamp.replace(/[:]/g, '-')}-${safeId}.json`);
    const body = redactSecrets(JSON.stringify(record, null, 2), secrets);
    await mkdir(cfg.dir, { recursive: true, mode: 0o700 });
    await writeFile(path, `${body}\n`, { encoding: 'utf8', mode: 0o600 });
    return path;
  } catch (err) {
    console.error(`[traces] a trace was not written: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    writing -= 1;
  }
}

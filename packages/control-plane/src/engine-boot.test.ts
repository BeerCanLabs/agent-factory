// The control plane started as a process, as a deployment does: where its state goes, and what survives a restart.
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENTRY = fileURLToPath(new URL('./index.ts', import.meta.url));
const AGENTS = fileURLToPath(new URL('../test-fixtures/agents', import.meta.url));
const TOKEN = randomUUID();

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });

type Booted = {
  child: ChildProcess;
  port: number;
  log: () => string;
  /** Resolves true once it listens, false when it exits first. */
  listening: Promise<boolean>;
  exited: Promise<number | null>;
  get: (path: string) => Promise<{ status: number; body: any }>;
  send: (method: string, path: string, body: unknown) => Promise<{ status: number; body: any }>;
  stop: (signal?: NodeJS.Signals) => Promise<number | null>;
};

/** Start the real composition root with nothing of this process's environment but PATH and HOME. */
async function boot(dir: string, env: Record<string, string> = {}): Promise<Booted> {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', ENTRY], {
    cwd: join(ENTRY, '..', '..'),
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PORT: String(port), FACTORY_TOKEN: TOKEN, FACTORY_SPAWN_WORKERS: '0', AGENTS_ROOT: AGENTS,
      FACTORY_LEDGER_PATH: join(dir, 'ledger.jsonl'), MEMORY_STORE_DIR: join(dir, 'mind'), MEMORY_EPHEMERAL_DIR: join(dir, 'ephemeral'), ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  const listening = new Promise<boolean>((resolve) => {
    const timer = setInterval(() => out.includes('] listening on :') && (clearInterval(timer), resolve(true)), 25);
    void exited.then(() => (clearInterval(timer), resolve(false)));
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch {}
    return { status: res.status, body: parsed as any };
  };
  return {
    child, port, log: () => out, listening, exited,
    get: (p) => call('GET', p),
    send: (m, p, b) => call(m, p, b),
    stop: async (signal = 'SIGTERM') => (child.kill(signal), exited),
  };
}

const tempDir = () => mkdtempSync(join(tmpdir(), 'engine-boot-'));

describe('R1 the state directory of a running control plane', () => {
  it('FACTORY_DATA_DIR unset keeps every path beside the ledger; set, only the ledger stays there', async () => {
    const root = tempDir();
    try {
      const [plain, split, data] = ['plain', 'split', 'data'].map((n) => (mkdirSync(join(root, n)), join(root, n)));
      const a = await boot(plain);
      const b = await boot(split, { FACTORY_DATA_DIR: data, FACTORY_SKILL_PACKAGES_DIR: join(data, 'skill-packages') }); // skills.ts reads the ledger path itself
      assert.equal(await a.listening, true, a.log());
      assert.equal(await b.listening, true, b.log());
      assert.equal(await a.stop(), 0);
      assert.equal(await b.stop(), 0);
      const ledgerOnly = (n: string) => n.startsWith('ledger') || n === 'mind' || n === 'ephemeral';
      const state = readdirSync(plain).filter((n) => !ledgerOnly(n)).sort();
      assert.ok(['approvals', 'identity-links', 'policies', 'registry', 'runs'].every((n) => state.includes(n)), state.join());
      assert.deepEqual(readdirSync(data).sort(), state, 'the same files, in the other directory');
      assert.deepEqual(readdirSync(split).filter((n) => !ledgerOnly(n)), [], 'nothing but the ledger beside the ledger');
      assert.ok(existsSync(join(split, 'ledger.jsonl')));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

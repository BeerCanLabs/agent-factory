import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForWork } from './wait-for-work.js';

type Asked = { path: string; auth?: string; confirm: boolean };

/** Answers each question for work with the next of `answers` (the last one repeats). */
async function factory(answers: Array<{ status: number; body?: unknown } | 'drop'>) {
  const asked: Asked[] = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (c) => (text += c));
    req.on('end', () => {
      if (!req.url?.includes('/ready-containers/')) return void res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      asked.push({ path: req.url, auth: req.headers.authorization, confirm: (JSON.parse(text) as { confirm?: boolean }).confirm === true });
      const a = answers.length > 1 ? answers.shift()! : answers[0]!;
      if (a === 'drop') return void req.socket.destroy();
      res.writeHead(a.status, { 'content-type': 'application/json' }).end(a.status === 204 ? undefined : JSON.stringify(a.body ?? {}));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, asked, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

const waiting = (url: string): NodeJS.ProcessEnv => ({ FACTORY_URL: url, FACTORY_READY_ID: 'c1', FACTORY_READY_SECRET: 's3', FACTORY_MEMORY: 'false' });

describe('RT7 a waiting container', () => {
  it('RT7 waits, takes one run, and keeps nothing of its own secret', async () => {
    const f = await factory([{ status: 204 }, { status: 204 }, { status: 200, body: { env: { FACTORY_RUN_ID: 'r1', FACTORY_RUN_TOKEN: 't' } } }, { status: 200, body: { ok: true } }]);
    const env = waiting(f.url);
    assert.equal(await waitForWork(env), true);
    assert.deepEqual(env, { FACTORY_URL: f.url, FACTORY_RUN_ID: 'r1', FACTORY_RUN_TOKEN: 't' });
    assert.deepEqual(f.asked.map((a) => a.confirm), [false, false, false, true]);
    assert.ok(f.asked.every((a) => a.path === '/api/v1/ready-containers/c1/claim' && a.auth === 'Bearer s3'));
    await f.close();
  });

  it('RT7 asks again while the factory restarts, and gives up after a while', async () => {
    const f = await factory(['drop', { status: 503 }, { status: 200, body: { env: { FACTORY_RUN_ID: 'r1' } } }, 'drop', { status: 200, body: { ok: true } }]);
    assert.equal(await waitForWork(waiting(f.url)), true);
    await f.close();
    assert.equal(await waitForWork(waiting(f.url), 300), false);
  });

  it('RT7 ends when it is not wanted, and does not begin a run that started elsewhere', async () => {
    const unknown = await factory([{ status: 401 }]);
    assert.equal(await waitForWork(waiting(unknown.url)), false);
    await unknown.close();
    const late = await factory([{ status: 200, body: { env: { FACTORY_RUN_ID: 'r1' } } }, { status: 410 }]);
    const env = waiting(late.url);
    assert.equal(await waitForWork(env), false);
    assert.equal(env.FACTORY_RUN_ID, undefined);
    await late.close();
  });

  it('RT7 starts no worker while it waits, and starts it with the run once there is one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wait-'));
    const out = join(dir, 'out.txt');
    let release!: () => void;
    const answers: Array<{ status: number; body?: unknown }> = [{ status: 200, body: { env: { FACTORY_RUN_ID: 'r9', FACTORY_RUN_TOKEN: 't' } } }, { status: 200, body: { ok: true } }];
    const held = new Promise<void>((r) => (release = r));
    const gate = http.createServer((req, res) => {
      req.resume();
      if (!req.url?.includes('/ready-containers/')) return void res.writeHead(200).end('{}');
      void held.then(() => {
        const a = answers.shift()!;
        res.writeHead(a.status, { 'content-type': 'application/json' }).end(JSON.stringify(a.body));
      });
    });
    await new Promise<void>((r) => gate.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(gate.address() as { port: number }).port}`;
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./shim.ts', import.meta.url)), '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(out)}, String(process.env.FACTORY_RUN_ID))`], {
      env: { PATH: process.env.PATH, ...waiting(url), MEMORY_DIR: join(dir, 'mind') },
      stdio: 'inherit',
    });
    const code = new Promise<number | null>((r) => child.on('exit', r));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(existsSync(out), false);
    release();
    assert.equal(await code, 0);
    assert.equal(readFileSync(out, 'utf8'), 'r9');
    gate.closeAllConnections();
    gate.close();
  });
});

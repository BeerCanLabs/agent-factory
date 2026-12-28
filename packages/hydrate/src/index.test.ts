import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NOTEBOOK_ROTATION, notebookEnv, openMind } from './index.js';
import { main, serveVolumeRequests } from './shim.js';
import { fakeStore } from '../test/stores.js';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

/** A file as the next wake would find it. */
async function saved(root: string, prefix: string, name: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'saved-'));
  await openMind({ root }, prefix, dir);
  return readFileSync(join(dir, name), 'utf8');
}

describe('hydrate', () => {
  it('rehydrates after ephemeral disk is destroyed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mind-'));
    const store = { root: join(root, 'object') };
    const ephemeral = join(root, 'ephemeral');
    const mind = await openMind(store, 'echo-agent', ephemeral);
    writeFileSync(join(ephemeral, 'note.md'), 'remembered');
    assert.equal(await mind.save(), 'saved');
    rmSync(ephemeral, { recursive: true, force: true });
    await openMind(store, 'echo-agent', ephemeral);
    assert.equal(readFileSync(join(ephemeral, 'note.md'), 'utf8'), 'remembered');
    rmSync(root, { recursive: true });
  });
});

describe('E6 mind storage is platform traffic', () => {
  it('E6 reads and saves go straight to the store, never through the proxy the agent\'s code is given', async () => {
    const s3 = await fakeStore('s3');
    const root = mkdtempSync(join(tmpdir(), 'e6-'));
    const proxied: string[] = [];
    const proxy = http.createServer((q, r) => (proxied.push(q.url ?? ''), r.writeHead(502).end()));
    proxy.on('connect', (q, socket) => (proxied.push(q.url ?? ''), socket.destroy()));
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const at = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./shim.ts', import.meta.url)), '--', 'sh', '-c', 'echo x > "$MEMORY_DIR/note.md"'], {
      env: { PATH: process.env.PATH, ...s3.env, MEMORY_STORE_URI: s3.uri, MEMORY_PREFIX: 'agent', MEMORY_DIR: join(root, 'mind'), HTTP_PROXY: at, HTTPS_PROXY: at, http_proxy: at, https_proxy: at, ALL_PROXY: at },
      stdio: 'ignore',
    });
    assert.equal(await new Promise((r) => child.on('exit', r)), 0);
    assert.ok(s3.objects.has('agent/volumes/.mind/snapshot.tgz'));
    assert.deepEqual(proxied, []);
    proxy.close();
    await s3.close();
    rmSync(root, { recursive: true, force: true });
  });
});

describe('AM3 notebooks rotate; closed volumes are cold storage', () => {
  const file = (root: string, rel: string, body = 'x') => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), body);
  };

  it('AM3 the rotation policy is factory-wide: 10 MB or 90 days, told to every run', () => {
    assert.deepEqual(NOTEBOOK_ROTATION, { maxBytes: 10 * 1024 * 1024, maxDays: 90 });
    const env = notebookEnv();
    assert.equal(env.FACTORY_NOTEBOOK_MAX_BYTES, String(10 * 1024 * 1024));
    assert.equal(env.FACTORY_NOTEBOOK_MAX_DAYS, '90');
    assert.equal(env.FACTORY_NOTEBOOK_VOLUMES_DIR, 'volumes');
  });

  it('AM3 a wake hydrates the current notebook only; a push keeps the closed volumes in the store', async () => {
    const store = mkdtempSync(join(tmpdir(), 'am3-store-'));
    const work = mkdtempSync(join(tmpdir(), 'am3-work-'));
    try {
      file(store, 'agent/notebook.db', 'current');
      file(store, 'agent/volumes/2026-07/notebook.db', 'old');
      file(store, 'agent/.volume-requests/2026-07.done', '');
      const mind = await openMind({ root: store }, 'agent', work);
      assert.equal(existsSync(join(work, '.volume-requests')), false, 'request markers are not hydrated');
      assert.equal(readFileSync(join(work, 'notebook.db'), 'utf8'), 'current');
      assert.equal(existsSync(join(work, 'volumes')), false, 'closed volumes are not hydrated');

      file(work, 'notebook.db', 'updated');
      file(work, 'volumes/2026-10/notebook.db', 'just closed');
      await mind.save();
      assert.equal(await saved(store, 'agent', 'notebook.db'), 'updated');
      assert.equal(readFileSync(join(store, 'agent/volumes/2026-07/notebook.db'), 'utf8'), 'old', 'an older volume survives a push');
      assert.equal(readFileSync(join(store, 'agent/volumes/2026-10/notebook.db'), 'utf8'), 'just closed', 'a newly closed volume is archived');
    } finally {
      rmSync(store, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('AM3 the shim answers a volume request with .done, and a bad one with .error', async () => {
    const store = mkdtempSync(join(tmpdir(), 'am3-store-'));
    const work = mkdtempSync(join(tmpdir(), 'am3-work-'));
    try {
      file(store, 'agent/volumes/2026-07/notebook.db', 'old');
      file(work, '.volume-requests/2026-07', '');
      file(work, '.volume-requests/2026-07.error', 'stale from an earlier request');
      file(work, '.volume-requests/missing', '');
      const mind = await openMind({ root: store }, 'agent', work);
      await serveVolumeRequests(mind, work);
      assert.equal(existsSync(join(work, '.volume-requests/2026-07.error')), false, 'an old answer is cleared');
      assert.equal(readFileSync(join(work, 'volumes/2026-07/notebook.db'), 'utf8'), 'old');
      assert.ok(existsSync(join(work, '.volume-requests/2026-07.done')));
      assert.match(readFileSync(join(work, '.volume-requests/missing.error'), 'utf8'), /no volume/);
      assert.equal(existsSync(join(work, '.volume-requests/2026-07')), false, 'the request is consumed');
      // Whatever the agent puts there, the shim keeps running.
      rmSync(join(work, '.volume-requests'), { recursive: true, force: true });
      writeFileSync(join(work, '.volume-requests'), 'not a folder');
      await assert.doesNotReject(serveVolumeRequests(mind, work));
      rmSync(join(work, '.volume-requests'), { force: true });
      mkdirSync(join(work, '.volume-requests/odd-dir'), { recursive: true });
      await assert.doesNotReject(serveVolumeRequests(mind, work));
    } finally {
      rmSync(store, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('AM1 main() with FACTORY_MEMORY_ARCHETYPE=purpose-built skips mind pull/push but serves volume requests', async () => {
    const store = mkdtempSync(join(tmpdir(), 'shim-pb-store-'));
    const work = mkdtempSync(join(tmpdir(), 'shim-pb-work-'));
    const savedEnv = { ...process.env };
    try {
      file(store, 'agent/volumes/2026-07/notebook.db', 'volume data');
      file(store, 'agent/store_only.txt', 'do not pull');

      process.env.MEMORY_DIR = work;
      process.env.MEMORY_STORE_DIR = store;
      process.env.MEMORY_PREFIX = 'agent';
      process.env.FACTORY_MEMORY_ARCHETYPE = 'purpose-built';
      delete process.env.FACTORY_URL;

      const workerCode = `
        const fs = require('node:fs');
        const path = require('node:path');
        const dir = process.env.MEMORY_DIR;
        if (fs.existsSync(path.join(dir, 'store_only.txt'))) {
          process.exit(10);
        }
        fs.writeFileSync(path.join(dir, 'local_scratch.txt'), 'do not push');
        fs.mkdirSync(path.join(dir, '.volume-requests'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.volume-requests', '2026-07'), '');
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          if (fs.existsSync(path.join(dir, '.volume-requests', '2026-07.done'))) break;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        }
        if (!fs.existsSync(path.join(dir, '.volume-requests', '2026-07.done'))) {
          process.exit(11);
        }
      `;

      const code = await main(['--', process.execPath, '-e', workerCode]);
      assert.equal(code, 0, 'worker should succeed');

      assert.deepEqual(readdirSync(join(store, 'agent')).sort(), ['store_only.txt', 'volumes'], 'nothing was saved to the store');
      assert.deepEqual(readdirSync(join(store, 'agent/volumes')), ['2026-07']);
      // Mind dir should have received the requested volume
      assert.equal(readFileSync(join(work, 'volumes/2026-07/notebook.db'), 'utf8'), 'volume data');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
      Object.assign(process.env, savedEnv);
      rmSync(store, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('AM1 main() with FACTORY_MEMORY_ARCHETYPE=personal-assistant pulls and pushes mind', async () => {
    const store = mkdtempSync(join(tmpdir(), 'shim-pa-store-'));
    const work = mkdtempSync(join(tmpdir(), 'shim-pa-work-'));
    const savedEnv = { ...process.env };
    try {
      file(store, 'agent/remembered.md', 'prior memory');

      process.env.MEMORY_DIR = work;
      process.env.MEMORY_STORE_DIR = store;
      process.env.MEMORY_PREFIX = 'agent';
      process.env.FACTORY_MEMORY_ARCHETYPE = 'personal-assistant';
      delete process.env.FACTORY_URL;

      const workerCode = `
        const fs = require('node:fs');
        const path = require('node:path');
        const dir = process.env.MEMORY_DIR;
        const prior = fs.readFileSync(path.join(dir, 'remembered.md'), 'utf8');
        fs.writeFileSync(path.join(dir, 'new.md'), prior + ' + updated');
      `;

      const code = await main(['--', process.execPath, '-e', workerCode]);
      assert.equal(code, 0, 'worker should succeed');

      assert.equal(await saved(store, 'agent', 'new.md'), 'prior memory + updated');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
      Object.assign(process.env, savedEnv);
      rmSync(store, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });
});

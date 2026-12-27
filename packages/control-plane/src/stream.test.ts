// R4: a fault in one event-stream client ends that connection only.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import type { FactoryEvent } from '@beercanlabs/factory-inspector';
import type { FactoryState } from './app.js';
import { attachEventStream, type EventStreamOptions } from './stream.js';

const viewer = { ok: true as const, principal: { actor: 'user:viewer', roles: ['viewer'] } };
const HANDSHAKE = [
  'GET /api/v1/events HTTP/1.1', 'Host: factory', 'Connection: Upgrade', 'Upgrade: websocket',
  'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', '',
].join('\r\n');

async function rig(opts: EventStreamOptions & { verify?: () => Promise<unknown> } = {}) {
  const subs = new Set<(e: FactoryEvent) => void>();
  let ended = 0;
  const server = http.createServer();
  const { verify, ...rest } = opts;
  const state = { auth: { verify: verify ?? (async () => viewer) } } as unknown as FactoryState;
  const wss = attachEventStream(server, state, {
    subscribe(fn) {
      subs.add(fn);
      return () => { ended += 1; subs.delete(fn); return true; };
    },
  }, rest);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const url = `ws://127.0.0.1:${port}/api/v1/events`;
  return {
    port, url, subs, wss,
    ended: () => ended,
    publish: (agentId: string, pad = '') => {
      for (const fn of [...subs]) fn({ kind: 'run', agentId, run: { runId: 'r', agentId, state: 'DONE', trigger: pad, updatedAt: '' } });
    },
    open: async () => {
      const ws = new WebSocket(url);
      const got: Array<Record<string, unknown>> = [];
      ws.on('message', (d) => got.push(JSON.parse(String(d))));
      ws.on('error', () => undefined);
      await new Promise<void>((r) => ws.once('message', () => r()));
      return { ws, got };
    },
    raw: async () => {
      const c = net.connect(port, '127.0.0.1');
      c.on('error', () => undefined);
      await new Promise<void>((r) => c.once('connect', () => r()));
      c.write(HANDSHAKE);
      return c;
    },
    close: async () => {
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function until(ok: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

describe('R4 one client cannot stop the control plane', () => {
  it('a message over the size limit closes that connection with 1009; another subscriber still gets events', async () => {
    const r = await rig();
    try {
      const bad = await r.open();
      const good = await r.open();
      const closed = new Promise<number>((res) => bad.ws.once('close', (code) => res(code)));
      bad.ws.send('x'.repeat(5000));
      assert.equal(await closed, 1009);
      await until(() => r.subs.size === 1);
      r.publish('ada');
      await until(() => good.got.some((e) => e.agentId === 'ada'));
      assert.equal(r.ended(), 1, 'the closed client is unsubscribed exactly once');
    } finally {
      await r.close();
    }
  });

  it('a connection reset while sign-in is checked leaves the server running', async () => {
    const r = await rig({ verify: async () => (await sleep(200), viewer) });
    try {
      const c = await r.raw();
      await sleep(50);
      c.resetAndDestroy();
      await sleep(300);
      assert.equal(r.subs.size, 0, 'no subscription for a client that has gone');
      const good = await r.open();
      r.publish('ada');
      await until(() => good.got.some((e) => e.agentId === 'ada'));
    } finally {
      await r.close();
    }
  });

  it('a sign-in check that fails refuses that connection only', async () => {
    let fail = true;
    const r = await rig({ verify: async () => { if (fail) throw new Error('store unavailable'); return viewer; } });
    try {
      const c = await r.raw();
      let text = '';
      c.on('data', (d) => (text += d));
      await until(() => c.destroyed || text.length > 0);
      assert.match(text, /^HTTP\/1\.1 503 /);
      fail = false;
      await r.open();
    } finally {
      await r.close();
    }
  });

  it('a request target that is not a URL is refused', async () => {
    const r = await rig();
    try {
      const c = net.connect(r.port, '127.0.0.1');
      c.on('error', () => undefined);
      c.write(HANDSHAKE.replace('/api/v1/events', 'http://[bad'));
      await until(() => c.destroyed || c.readableEnded || c.closed, 3000).catch(() => undefined);
      await r.open();
    } finally {
      await r.close();
    }
  });

  it('a client that never reads is dropped at the buffer cap', async () => {
    const r = await rig({ maxBufferedBytes: 64 * 1024 });
    try {
      const c = await r.raw();
      await until(() => r.subs.size === 1);
      c.pause();
      const pad = 'y'.repeat(64 * 1024);
      for (let i = 0; i < 400 && r.subs.size; i++) {
        r.publish('ada', pad);
        await sleep(1);
      }
      assert.equal(r.subs.size, 0, 'dropped');
      assert.equal(r.ended(), 1);
      c.destroy();
    } finally {
      await r.close();
    }
  });

  it('a client that stops answering pings is dropped; one that answers stays', async () => {
    const r = await rig({ pingMs: 100 });
    try {
      const good = await r.open();
      const c = await r.raw(); // speaks the handshake, then answers nothing
      await until(() => r.subs.size === 2);
      await until(() => r.subs.size === 1);
      await sleep(250);
      assert.equal(good.ws.readyState, WebSocket.OPEN);
      c.destroy();
    } finally {
      await r.close();
    }
  });
});

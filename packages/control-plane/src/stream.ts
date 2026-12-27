import type http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { authorize } from '@beercanlabs/factory-bouncer';
import type { FactoryState } from './app.js';
import type { Inspector } from '@beercanlabs/factory-inspector';

export type EventStreamOptions = {
  /** A client with more than this many bytes waiting to be read is dropped (default 4 MB). */
  maxBufferedBytes?: number;
  /** How often a client is pinged; one that has not answered by the next ping is dropped (default 30 s). */
  pingMs?: number;
};

/**
 * WebSocket event stream at /api/v1/events (viewer). Pushes metadata-only ledger rows and run state
 * changes as they happen, optionally filtered by ?agent=. Auth: `Authorization: Bearer <token>`, or
 * for browsers the subprotocol pair `bearer, <token>`.
 *
 * R4: whatever one client does (an invalid message, a reset, never reading) ends that connection only.
 */
export function attachEventStream(
  server: http.Server,
  state: FactoryState,
  events: Pick<Inspector, 'subscribe'>,
  { maxBufferedBytes = 4 * 1024 * 1024, pingMs = 30_000 }: EventStreamOptions = {},
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const answered = new WeakSet<WebSocket>();

  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      if (!answered.delete(ws)) ws.terminate();
      else ws.ping();
    }
  }, pingMs);
  pinger.unref();
  server.once('close', () => clearInterval(pinger));

  server.on('upgrade', async (req, socket, head) => {
    // First, before anything can wait: Node hands an upgraded socket over with no error listener.
    socket.on('error', () => socket.destroy());
    try {
      const url = new URL(req.url ?? '/', 'http://factory.local');
      if (url.pathname !== '/api/v1/events') {
        socket.destroy();
        return;
      }
      const protocols = String(req.headers['sec-websocket-protocol'] ?? '')
        .split(',')
        .map((s) => s.trim());
      const fromProtocol = protocols[0] === 'bearer' && protocols[1] ? `Bearer ${protocols[1]}` : undefined;
      const result = await state.auth.verify(req.headers.authorization ?? fromProtocol);
      if (socket.destroyed) return;
      if (!result.ok || !authorize({ principal: result.principal, privilege: 'events.subscribe' }).allowed) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n', () => socket.destroy());
        return;
      }
      const agent = url.searchParams.get('agent');
      wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        answered.add(ws);
        ws.on('pong', () => answered.add(ws));
        // `ws` closes the connection itself after an error (1009 for a message over maxPayload); `close` always follows.
        ws.on('error', () => undefined);
        const off = events.subscribe((e) => {
          if (agent && e.agentId !== agent) return;
          if (ws.readyState !== ws.OPEN) return;
          if (ws.bufferedAmount > maxBufferedBytes) ws.terminate();
          else ws.send(JSON.stringify(e));
        });
        ws.once('close', off);
        ws.send(JSON.stringify({ kind: 'hello', actor: result.principal.actor, agent }));
      });
    } catch (err) {
      console.error(`[events] a stream connection was refused: ${err instanceof Error ? err.message : String(err)}`);
      if (!socket.destroyed) socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n', () => socket.destroy());
    }
  });
  return wss;
}

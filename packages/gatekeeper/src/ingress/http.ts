import http from 'node:http';
import type { AuthProvider } from '@beercanlabs/factory-auth';
import type { GatekeeperIngress } from './index.js';
import type { SlackHttpAdapter } from './slack.js';
import type { GithubIssuesHttpAdapter } from './github-issues.js';
import type { BuzzHttpAdapter } from './buzz.js';

/** Health is public; presence changes come only from the control plane (GATEKEEPER_INGRESS_TOKEN). */
type ActivityEvent = { agentId?: string; runId?: string; trigger?: string; route?: string; model?: string; kind?: string };

/** Optional engagement-head adapters mounted on the shared ingress HTTP server. */
export type IngressHttpAdapters = {
  slack?: SlackHttpAdapter;
  githubIssues?: GithubIssuesHttpAdapter;
  /** TSK-387: the Buzz head. Absent or unconfigured it reports `sleeping`; it never affects boot. */
  buzz?: BuzzHttpAdapter;
};

/** `POST /api/v1/activity` bounds: progress batches are small metadata (the control plane sends at most 500 events). */
const ACTIVITY_MAX_BODY_BYTES = 256 * 1024;
const ACTIVITY_MAX_EVENTS = 500;
const SLACK_MAX_BODY_BYTES = 256 * 1024;
const SLACK_EVENTS_PREFIX = '/api/v1/slack/events/';
const GITHUB_ISSUES_MAX_BODY_BYTES = 256 * 1024;
const GITHUB_ISSUES_PREFIX = '/api/v1/github/issues/';

async function readRawBodyBounded(req: http.IncomingMessage, maxBytes: number): Promise<{ ok: true; raw: string } | { ok: false }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) return { ok: false };
    chunks.push(buf);
  }
  return { ok: true, raw: Buffer.concat(chunks).toString('utf8') };
}

export function createGatekeeperIngressHttp(
  door: GatekeeperIngress,
  presenceAuth: AuthProvider,
  adapters?: IngressHttpAdapters,
): http.Server {
  const slack = adapters?.slack;
  const githubIssues = adapters?.githubIssues;
  const buzz = adapters?.buzz;
  return http.createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', ...door.status(), buzz: buzz?.status().buzz ?? 'sleeping' }));
      return;
    }
    if (path === '/api/v1/presence' && req.method === 'POST') {
      if (!(await presenceAuth.verify(req.headers.authorization)).ok) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      let body = '';
      for await (const c of req) body += c;
      let payload: { agentId?: string; presence?: string };
      try {
        payload = JSON.parse(body || '{}') as typeof payload;
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid json' }));
        return;
      }
      if (payload.agentId && payload.presence === 'offline') {
        await door.onAgentIdle(payload.agentId);
        await slack?.onAgentIdle(payload.agentId);
        await githubIssues?.onAgentIdle(payload.agentId);
        await buzz?.onAgentIdle(payload.agentId);
      }
      if (payload.agentId && payload.presence === 'starting') {
        await door.onAgentStarting(payload.agentId);
        await slack?.onAgentStarting(payload.agentId);
        await githubIssues?.onAgentStarting(payload.agentId);
        await buzz?.onAgentStarting(payload.agentId);
      }
      if (payload.agentId && payload.presence === 'available') {
        await door.onAgentWorking(payload.agentId);
        await slack?.onAgentWorking(payload.agentId);
        await githubIssues?.onAgentWorking(payload.agentId);
        await buzz?.onAgentWorking(payload.agentId);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(door.status()));
      return;
    }
    if (path === '/api/v1/activity' && req.method === 'POST') {
      if (!(await presenceAuth.verify(req.headers.authorization)).ok) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      let body = '';
      let tooLarge = false;
      for await (const c of req) {
        body += c;
        if (body.length > ACTIVITY_MAX_BODY_BYTES) {
          tooLarge = true;
          break;
        }
      }
      if (tooLarge) {
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: 'payload too large' }));
        return;
      }
      let payload: ActivityEvent & { events?: ActivityEvent[] };
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid json' }));
        return;
      }
      // Events are applied in order: a late call.start must not overwrite a newer call.end.
      const events = Array.isArray(payload.events) ? payload.events.slice(0, ACTIVITY_MAX_EVENTS) : [payload];
      for (const evt of events) {
        if (evt && typeof evt.agentId === 'string') {
          await door.onAgentActivity?.(evt.agentId, evt);
          await buzz?.onAgentActivity?.(evt.agentId, evt);
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (slack && req.method === 'POST' && path.startsWith(SLACK_EVENTS_PREFIX)) {
      const rawAgentId = path.slice(SLACK_EVENTS_PREFIX.length);
      if (!rawAgentId || rawAgentId.includes('/')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      let agentId: string;
      try {
        agentId = decodeURIComponent(rawAgentId);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_agent_id' }));
        return;
      }
      const read = await readRawBodyBounded(req, SLACK_MAX_BODY_BYTES);
      if (!read.ok) {
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: 'payload too large' }));
        return;
      }
      const result = await slack.handleSignedRequest({
        agentId,
        rawBody: read.raw,
        headers: req.headers,
      });
      res.writeHead(result.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
      return;
    }
    if (githubIssues && req.method === 'POST' && path.startsWith(GITHUB_ISSUES_PREFIX)) {
      const rawAgentId = path.slice(GITHUB_ISSUES_PREFIX.length);
      if (!rawAgentId || rawAgentId.includes('/')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      let agentId: string;
      try {
        agentId = decodeURIComponent(rawAgentId);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_agent_id' }));
        return;
      }
      const read = await readRawBodyBounded(req, GITHUB_ISSUES_MAX_BODY_BYTES);
      if (!read.ok) {
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: 'payload too large' }));
        return;
      }
      const result = await githubIssues.handleSignedRequest({
        agentId,
        rawBody: read.raw,
        headers: req.headers,
      });
      res.writeHead(result.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

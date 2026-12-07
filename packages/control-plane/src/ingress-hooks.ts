import http from 'node:http';

/**
 * Private network: gatekeeper-ingress is internal only. Third-party webhooks that wake agents through it arrive at
 * the public api. host under /api/v1/hooks/ and the control plane forwards them, raw body and signature headers
 * intact, to gatekeeper-ingress, which verifies the signature itself.
 *   /api/v1/hooks/slack/<agent>          -> gatekeeper-ingress /api/v1/slack/events/<agent>
 *   /api/v1/hooks/github-issues/<agent>  -> gatekeeper-ingress /api/v1/github/issues/<agent>
 */
const MAP: Array<[RegExp, (id: string) => string]> = [
  [/^\/api\/v1\/hooks\/slack\/([A-Za-z0-9_.-]{1,128})$/, (id) => `/api/v1/slack/events/${id}`],
  [/^\/api\/v1\/hooks\/github-issues\/([A-Za-z0-9_.-]{1,128})$/, (id) => `/api/v1/github/issues/${id}`],
];
const FORWARD_HEADERS = ['content-type', 'x-slack-signature', 'x-slack-request-timestamp', 'x-hub-signature-256', 'x-github-event', 'x-github-delivery', 'user-agent'];
const MAX_BODY = 256 * 1024;

export function ingressHookTarget(path: string): string | undefined {
  for (const [re, to] of MAP) {
    const m = re.exec(path);
    if (m) return to(m[1]!);
  }
  return undefined;
}

/** Returns true when the request was a forwarded hook (response written). */
export async function forwardIngressHook(ingressUrl: string | undefined, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  const path = (req.url ?? '/').split('?')[0]!;
  const target = ingressHookTarget(path);
  if (!target || req.method !== 'POST') return false;
  if (!ingressUrl) {
    res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'gatekeeper-ingress not configured' }));
    return true;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += b.length;
    if (total > MAX_BODY) {
      res.writeHead(413).end();
      return true;
    }
    chunks.push(b);
  }
  const headers: Record<string, string> = {};
  for (const h of FORWARD_HEADERS) {
    const v = req.headers[h];
    if (typeof v === 'string') headers[h] = v;
  }
  try {
    const r = await fetch(new URL(target, ingressUrl), { method: 'POST', headers, body: Buffer.concat(chunks), signal: AbortSignal.timeout(10_000) });
    const body = Buffer.from(await r.arrayBuffer());
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' }).end(body);
  } catch {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'gatekeeper-ingress unreachable' }));
  }
  return true;
}

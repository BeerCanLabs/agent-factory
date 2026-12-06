/**
 * Read-only docs profile for skill-builder discovery (DESIGN_AUTHORITY.md §6.3.1 E1–E6, E10, §6.3.2 S1; GAP-335, TSK-424, #704).
 *
 * An admin allowlists a public https host by approving a system with `profile: 'docs'`. gatekeeper-egress then GETs one
 * documentation path on that host for a live `skill-builder` run. Private, loopback, and metadata addresses are refused
 * before any byte leaves. The body is size-capped. No credential is injected (S1).
 */
import { lookup } from 'node:dns/promises';

export const SKILL_DOCS_ROUTE_ID = 'skill-docs';
export const SKILL_DOCS_MAX_BYTES = 16 * 1024;

export type DocsRouteLike = {
  id: string;
  kind?: string;
  upstream?: string;
  readOnly?: boolean;
  profile?: string;
};

export function isDocsProfile(route: { profile?: string; readOnly?: boolean; kind?: string }): boolean {
  return route.profile === 'docs' && route.readOnly === true && (route.kind === undefined || route.kind === 'http');
}

/** Why a hostname must not be contacted, or undefined when it is a public DNS name or a public IPv4 address. */
export function ssrfReason(hostname: string): string | undefined {
  let host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host) return 'empty_host';
  if (
    host === 'metadata' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'instance-data' ||
    host.endsWith('.ec2.internal')
  ) return 'metadata';
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return 'loopback_or_internal';
  if (host.includes(':')) return 'ipv6_literal';
  if (host.includes('%') || host.includes('0x')) return 'encoded_address';
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4) return undefined;
  const parts = v4.slice(1);
  if (parts.some((part) => part.length > 1 && part.startsWith('0'))) return 'private_ip';
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => n > 255)) return 'private_ip';
  const [a, b] = nums;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return 'private_ip';
  if (a === 169 && b === 254) return 'metadata';
  if (a === 172 && b >= 16 && b <= 31) return 'private_ip';
  if (a === 192 && b === 168) return 'private_ip';
  if (a === 100 && b >= 64 && b <= 127) return 'private_ip';
  return undefined;
}

/** Documentation and skill-metadata paths only. Anything else is not a discovery read. */
export function docsPathAllowed(pathname: string): boolean {
  if (!pathname.startsWith('/') || pathname.includes('\\') || pathname.includes('\0')) return false;
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (!path.startsWith('/') || path.includes('..') || path.includes('\\') || path.includes('\0')) return false;
  const lower = path.toLowerCase();
  if (lower === '/skill.yaml' || lower === '/skill.md' || lower.endsWith('/skill.yaml') || lower.endsWith('/skill.md')) return true;
  if (/\.(md|markdown|yaml|yml|json|txt|html)$/.test(lower)) return true;
  if (/\/(openapi|swagger|docs|reference|skills)(\/|$)/.test(lower)) return true;
  return false;
}

export type DocsMatch =
  | { ok: true; url: URL; routeId: string }
  | { ok: false; error: 'invalid_url' | 'ssrf_blocked' | 'path_not_allowed' | 'host_not_allowed'; host?: string; reason?: string };

export function matchDocsTarget(rawUrl: string, routes: Iterable<DocsRouteLike>): DocsMatch {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'invalid_url' };
  }
  if (url.username || url.password) return { ok: false, error: 'invalid_url' };
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, error: 'invalid_url' };
  const blocked = ssrfReason(url.hostname);
  if (blocked) return { ok: false, error: 'ssrf_blocked', host: url.hostname, reason: blocked };
  if (!docsPathAllowed(url.pathname)) return { ok: false, error: 'path_not_allowed', host: url.hostname };
  const host = url.hostname.toLowerCase();
  for (const route of routes) {
    if (!isDocsProfile(route) || !route.upstream || !route.id) continue;
    let upstream: URL;
    try {
      upstream = new URL(route.upstream);
    } catch {
      continue;
    }
    if (ssrfReason(upstream.hostname) || upstream.protocol !== url.protocol) continue;
    if (upstream.hostname.toLowerCase() !== host) continue;
    return { ok: true, url, routeId: route.id };
  }
  return { ok: false, error: 'host_not_allowed', host: url.hostname };
}

async function readCapped(res: Response, max: number): Promise<{ text: string; bytes: number; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) {
    const raw = Buffer.from(await res.arrayBuffer());
    const truncated = raw.length > max;
    const slice = truncated ? raw.subarray(0, max) : raw;
    return { text: slice.toString('utf8').replace(/\0/g, ''), bytes: slice.length, truncated };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    const value = step.value;
    if (total + value.length > max) {
      chunks.push(value.subarray(0, max - total));
      total = max;
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  return { text: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8').replace(/\0/g, ''), bytes: total, truncated };
}

export type DocsRead =
  | { ok: true; host: string; routeId: string; contentType: string; truncated: boolean; bytes: number; text: string }
  | { ok: false; status: number; error: string; host?: string; reason?: string };

/**
 * Allowlist, SSRF, and a single GET. `resolveDns` is on in production so a public name that resolves to a private
 * address is refused before connect. Tests pass `docsFetch` and skip DNS.
 */
export async function readDocsBody(
  rawUrl: string,
  routes: Iterable<DocsRouteLike>,
  fetchImpl: typeof fetch,
  opts: { maxBytes?: number; resolveDns?: boolean } = {},
): Promise<DocsRead> {
  const matched = matchDocsTarget(rawUrl, routes);
  if (!matched.ok) {
    const status = matched.error === 'invalid_url' ? 400 : 403;
    return {
      ok: false,
      status,
      error: matched.error,
      ...(matched.host ? { host: matched.host } : {}),
      ...(matched.reason ? { reason: matched.reason } : {}),
    };
  }
  if (opts.resolveDns) {
    try {
      const found = await lookup(matched.url.hostname, { all: true, verbatim: true });
      if (!found.length) return { ok: false, status: 502, error: 'upstream_unreachable', host: matched.url.hostname };
      for (const row of found) {
        const why = ssrfReason(row.address);
        if (why) return { ok: false, status: 403, error: 'ssrf_blocked', host: matched.url.hostname, reason: why };
      }
    } catch {
      return { ok: false, status: 502, error: 'upstream_unreachable', host: matched.url.hostname };
    }
  }
  const max = opts.maxBytes ?? SKILL_DOCS_MAX_BYTES;
  let res: Response;
  try {
    res = await fetchImpl(matched.url.toString(), { method: 'GET', redirect: 'error' });
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (/redirect/i.test(message)) return { ok: false, status: 403, error: 'redirect_blocked', host: matched.url.hostname };
    return { ok: false, status: 502, error: 'upstream_unreachable', host: matched.url.hostname };
  }
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, status: 502, error: 'upstream_unreachable', host: matched.url.hostname, reason: `status_${res.status}` };
  }
  const contentType = (res.headers.get('content-type') ?? 'text/plain').split(';')[0].trim().toLowerCase();
  const body = await readCapped(res, max);
  return { ok: true, host: matched.url.hostname, routeId: matched.routeId, contentType, ...body };
}

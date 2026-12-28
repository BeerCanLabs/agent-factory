import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import type net from 'node:net';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { lensReturnTo, neckOrigin, signInLocation } from './src/lens/return-to.js';
import { setupPageHeaders, setupPageHtml } from './src/setup/setup-page.js';
import {
  BffSessions,
  BFF_COOKIE,
  BFF_PKCE_COOKIE,
  attachCallerAccessToken,
  authorizationCodeFields,
  authorizePath,
  bffSessionCookie,
  clearBffCookie,
  clearPkceCookie,
  consoleBearerEnabled,
  omitSessionCookie,
  pkceCookie,
  pkcePair,
  readCookie,
  readTokenResult,
  refreshFields,
  revokeFields,
  safeReturnPath,
  wantsDocument,
} from './src/bff.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);


const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

export type ConsoleOptions = {
  controlPlaneUrl: string;
  garrisonUrl?: string;
  clientDir?: string;
  /**
   * Front-door Phase 0 (R17): whether an anonymous GET /healthz or /api/v1/health still gets the minimal liveness
   * answer `{"status":"ok"}`. Default true because the live ALB target groups (`factory-prod-console`,
   * `factory-prod-garrison`) probe `/api/v1/health` on the public port without credentials. Set false (env
   * `FACTORY_CONSOLE_ANON_LIVENESS=off`) once those probes move to the private probe port.
   */
  anonymousLiveness?: boolean;
  /** #597: when true, `/api/v1/*` uses the caller's BFF access token and does not forward `factory_session`. */
  bearer?: boolean;
  /** Public console origin registered as the first-party redirect (`FACTORY_FACTORY_ORIGIN`). */
  publicOrigin?: string;
  /** Authorization-server origin for the `api` and `mcp` resource values. Defaults to `publicOrigin`. */
  oauthIssuer?: string;
  now?: () => number;
  /** Environment badge shown in the header (`FACTORY_ENVIRONMENT_LABEL`). Unset or blank: no badge. */
  environmentLabel?: string;
  /** Whether the Overworld head is installed (`FACTORY_CONSOLE_OVERWORLD=on`). Off by default: no link, `/lens/overworld` is 404. */
  overworld?: boolean;
  /**
   * §6.20 AS3: where an add-on service listens, as a template with `{name}` and `{port}`
   * (`FACTORY_CONSOLE_ADDON_UPSTREAM`, e.g. `http://factory-addon-{name}:{port}`). Unset: no add-on is proxied.
   */
  addonUpstream?: string;
  /**
   * AS3: names the console to an add-on that is open only to callers it knows: a signed token for that one address
   * (`FACTORY_CONSOLE_ADDON_IDENTITY=google`). Unset: the add-on's network decides who may call.
   */
  addonIdentity?: (origin: string) => Promise<string>;
  /** How long the add-on route list from the control plane is cached. Default 15 seconds. */
  addonRoutesTtlMs?: number;
};

/** One add-on front door, as `GET /api/v1/addons/routes` lists it. */
export type AddonRoute = { name: string; path: string; port: number };

const ADDON_SEGMENT = /^\/([a-z][a-z0-9-]{1,30}[a-z0-9])(?:\/|$)/;

/** The add-on name a request path could belong to (`/fleet/x` gives `fleet`), or undefined. */
export function addonNameOf(pathname: string): string | undefined {
  return ADDON_SEGMENT.exec(pathname)?.[1];
}

/** Tokens from the metadata server that name this service's account to one address. Google signs them for an hour; each is used for 50 minutes. */
export function googleIdentity(fetchFn: typeof fetch = fetch, now: () => number = Date.now): (origin: string) => Promise<string> {
  const held = new Map<string, { token: string; until: number }>();
  return async (origin) => {
    const have = held.get(origin);
    if (have && have.until > now()) return have.token;
    const res = await fetchFn(`http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(origin)}`, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`identity token request failed (${res.status})`);
    const token = (await res.text()).trim();
    held.set(origin, { token, until: now() + 50 * 60_000 });
    return token;
  };
}

/** AS3: an add-on never receives a factory credential: no Authorization, no Access assertion, no factory cookie. */
export function stripFactoryCredentials(headers: http.OutgoingHttpHeaders): void {
  delete headers.authorization;
  delete headers['proxy-authorization'];
  delete headers['cf-access-jwt-assertion'];
  // §6.20 AS6: only the gatekeeper-egress says which agent is calling an add-on. `_` too: some servers read it as `-`.
  for (const h of Object.keys(headers)) if (h.toLowerCase().replace(/_/g, '-') === 'x-factory-agent-assertion') delete headers[h];
  delete headers['x-serverless-authorization'];
  const raw = headers.cookie;
  if (raw === undefined) return;
  const kept = (Array.isArray(raw) ? raw.join('; ') : String(raw))
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c && !/^(factory_[A-Za-z0-9_]*|CF_Authorization)=/.test(c));
  if (kept.length) headers.cookie = kept.join('; ');
  else delete headers.cookie;
}

/**
 * AS3: an add-on may set only its own cookies, scoped to its own path. A cookie named like a factory cookie, one with a
 * Domain, or one whose Path is outside `/<name>` is dropped; one with no Path gets `Path=/<name>`.
 */
export function addonSetCookies(name: string, raw: string | string[] | undefined): string[] {
  const base = `/${name}`;
  const out: string[] = [];
  for (const cookie of raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]) {
    const [pair, ...attrs] = cookie.split(';').map((p) => p.trim());
    const cookieName = (pair ?? '').split('=')[0]?.trim() ?? '';
    if (!cookieName || /^(factory_|cf_|__host-|__secure-factory)/i.test(cookieName)) continue;
    if (attrs.some((a) => /^domain=/i.test(a))) continue;
    const pathAttr = attrs.find((a) => /^path=/i.test(a));
    if (pathAttr) {
      const p = pathAttr.slice(5).trim();
      if (p !== base && !p.startsWith(`${base}/`)) continue;
      out.push(cookie);
    } else {
      out.push(`${cookie}; Path=${base}`);
    }
  }
  return out;
}

/** The upstream URL for an add-on request; the path is passed unchanged so the add-on sees its own base path. */
export function resolveAddonTarget(template: string, route: AddonRoute, pathname: string, search: string): URL | undefined {
  if (pathname.includes('\\') || pathname.startsWith('//')) return undefined;
  try {
    const base = new URL(template.replace(/\{name\}/g, route.name).replace(/\{port\}/g, String(route.port)));
    const target = new URL(`${pathname}${search}`, base);
    return target.origin === base.origin ? target : undefined;
  } catch {
    return undefined;
  }
}

function isAddonRoute(value: unknown): value is AddonRoute {
  const r = value as AddonRoute;
  return Boolean(r) && typeof r.name === 'string' && ADDON_SEGMENT.test(`/${r.name}`) && r.path === `/${r.name}` && Number.isInteger(r.port) && r.port > 0 && r.port < 65536;
}

/** `FACTORY_ENVIRONMENT_LABEL`: free text, trimmed, at most 32 characters. Blank means no badge. */
export function resolveEnvironmentLabel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = (env.FACTORY_ENVIRONMENT_LABEL ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32);
  return raw || undefined;
}

/** `FACTORY_CONSOLE_OVERWORLD`: on/true/1 installs the Overworld head. Anything else leaves it off. */
export function overworldEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['on', 'true', '1', 'yes'].includes((env.FACTORY_CONSOLE_OVERWORLD ?? '').trim().toLowerCase());
}

/**
 * Body of `GET /console-config.json`: what this deployment installed. The head switcher shows only these heads, so a
 * head is linked because it is deployed, not because the HTML names it. Names no host, upstream, version or secret.
 */
export function consoleConfigBody(opts: { environmentLabel?: string; garrison: boolean; overworld: boolean }): {
  environmentLabel: string | null;
  heads: string[];
} {
  return {
    environmentLabel: opts.environmentLabel?.trim() || null,
    heads: ['console', ...(opts.garrison ? ['garrison'] : []), ...(opts.overworld ? ['overworld'] : [])],
  };
}

/** Whether an `Accept-Encoding` header takes `encoding` (a quality of 0 refuses it). */
export function acceptsEncoding(header: string | string[] | undefined, encoding: string): boolean {
  const wanted = new Map(
    String(header ?? '').split(',').map((part) => {
      const [name, ...params] = part.trim().toLowerCase().split(';');
      const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
      return [name!.trim(), q ? Number(q.slice(2)) : 1] as const;
    }),
  );
  return (wanted.get(encoding) ?? wanted.get('*') ?? 0) > 0;
}

/**
 * Cache-Control for a file of the built client, by its path under the client directory. The HTML shell is never stored
 * (#1332). Every file here is served to a verified caller only, so nothing is public. Content-hashed build output under
 * assets/ (a new build gives a new name) is kept by the browser for a year; every other file is revalidated.
 */
export function staticCacheControl(relativePath: string): string {
  const p = relativePath.split(path.sep).join('/');
  if (p.toLowerCase().endsWith('.html')) return 'no-store';
  // private: these files sit behind the verified-caller gate (S12), so no shared cache may keep and replay them.
  if (/^assets\/(?:[^/]+\/)*[^/]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/.test(p)) return 'private, max-age=31536000, immutable';
  return 'private, no-cache';
}

/** Served to verified callers only (see openStatic). */
export const CONSOLE_CONFIG_PATH = '/console-config.json';

/** Minimal liveness: names no service, version, dependency or timing. */
const LIVENESS_BODY = JSON.stringify({ status: 'ok' });

export function resolveGarrisonUpstream(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = (env.GARRISON_UPSTREAM || env.FACTORY_GARRISON_URL || env.GARRISON_URL || '').trim();
  return raw || undefined;
}

function parseUrlSafe(raw: string | undefined, base?: URL): URL | undefined {
  try {
    const u = base ? new URL(raw || '/', base) : raw ? new URL(raw) : undefined;
    return u && (u.protocol === 'http:' || u.protocol === 'https:') ? u : undefined;
  } catch {
    return undefined;
  }
}

function transportOf(target: URL): typeof http | typeof https {
  return target.protocol === 'https:' ? https : http;
}

function forwardHeaders(req: http.IncomingMessage, target: URL, extra: Record<string, string> = {}): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = { ...req.headers, host: target.host, ...extra };
  if (req.headers.host) headers['x-forwarded-host'] = req.headers.host;
  return headers;
}

export function stripGarrisonPrefix(pathname: string): string {
  if (pathname === '/garrison' || pathname === '/garrison/') return '/';
  return pathname.startsWith('/garrison/') ? pathname.slice('/garrison'.length) || '/' : pathname;
}

function resolveGarrisonTarget(upstreamPath: string, search: string, base: URL): URL | undefined {
  if (upstreamPath.startsWith('//') || upstreamPath.includes('\\')) return undefined;
  try {
    if (decodeURIComponent(upstreamPath).includes('\\')) return undefined;
    const target = new URL(`${upstreamPath}${search}`, base);
    return target.origin === base.origin ? target : undefined;
  } catch {
    return undefined;
  }
}

export const GARRISON_SHIM_JS = `(function(){if(!location.pathname.startsWith('/garrison'))return;var f=window.fetch.bind(window);window.fetch=function(input,init){try{var r=input instanceof Request?input.url:String(input);var u=new URL(r,location.href);if(u.origin===location.origin&&(u.pathname==='/api'||u.pathname.startsWith('/api/')||u.pathname.startsWith('/ws/')||u.pathname.startsWith('/assets/')||u.pathname.startsWith('/models/'))){u.pathname='/garrison'+u.pathname;input=input instanceof Request?new Request(u.toString(),input):u.toString();}}catch(_){}return f(input,init);};var W=window.WebSocket;if(W){window.WebSocket=function(url,p){try{var u=new URL(String(url),location.href);if(u.origin===location.origin&&u.pathname==='/ws'){u.pathname='/garrison/ws';url=u.toString();}}catch(_){}return p!==undefined?new W(url,p):new W(url);};window.WebSocket.prototype=W.prototype;['CONNECTING','OPEN','CLOSING','CLOSED'].forEach(function(k){window.WebSocket[k]=W[k];});}})();`;

const GARRISON_SHIM_TAG = '<script src="/garrison/__shim.js"></script>';

export function rewriteGarrisonHtml(html: string): string {
  const out = html.replace(
    /\b(src|href|action)=(["'])\/(?!\/|garrison(?:\/|$)|login(?:[/?#"']|$)|logout(?:[/?#"']|$)|authorize(?:[/?#"']|$))/gi,
    '$1=$2/garrison/',
  );
  return /<head(\s[^>]*)?>/i.test(out) ? out.replace(/<head(\s[^>]*)?>/i, (m) => `${m}${GARRISON_SHIM_TAG}`) : `${GARRISON_SHIM_TAG}${out}`;
}

export function rewriteGarrisonLocation(loc: string | undefined): string | undefined {
  if (typeof loc !== 'string') return loc;
  const skip = loc.startsWith('//') || loc.startsWith('/garrison') || loc === '/login' || loc.startsWith('/login?') || loc.startsWith('/authorize') || loc.startsWith('/logout');
  return loc.startsWith('/') && !skip ? `/garrison${loc}` : loc;
}

const LENS_RETURN_COOKIE = 'factory_lens_return';

export function lensReturnCookieValue(header: string | undefined): string | undefined {
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0 || part.slice(0, i).trim() !== LENS_RETURN_COOKIE) continue;
    try {
      return lensReturnTo(decodeURIComponent(part.slice(i + 1).trim()));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function lensReturnSetCookie(value: string, maxAge: number): string {
  return `${LENS_RETURN_COOKIE}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

function appendSetCookie(headers: http.OutgoingHttpHeaders, cookie: string) {
  const cur = headers['set-cookie'];
  headers['set-cookie'] = cur === undefined ? cookie : Array.isArray(cur) ? [...cur, cookie] : [String(cur), cookie];
}

function sendJsonError(res: http.ServerResponse, status: number, error: string, message?: string) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(message ? { error, message } : { error }));
}

/** A request presenting any credential the control plane could verify (bearer, factory session, Access assertion). */
export function presentsCredential(req: http.IncomingMessage): boolean {
  if (req.headers.authorization) return true;
  if (req.headers['cf-access-jwt-assertion']) return true;
  const cookie = String(req.headers.cookie ?? '');
  return /(?:^|;\s*)(factory_session|CF_Authorization)=/.test(cookie);
}

/**
 * Front-door Phase 0 / S16 (R17): the console's private probe listener, mirroring the control plane's
 * FACTORY_INTERNAL_HEALTH_PORT. Answers GET /healthz with `{"status":"ok"}` only. Bind it to a port the load balancer can
 * reach but the public hostname does not route to.
 */
const CONSOLE_LOCAL = new URL('http://console.local');

/** #941: the anonymous first-run setup routes; the control plane checks the setup code or setup session itself. */
export const SETUP_API = /^\/api\/v1\/setup\/(?:state|claim|session(?:\/(?:provider|test))?)$/;
const SETUP_STATE_TTL_MS = 5_000;

export function createConsoleProbeServer(): http.Server {
  return http.createServer((req, res) => {
    const pathname = parseUrlSafe(req.url, CONSOLE_LOCAL)?.pathname;
    if (req.method === 'GET' && pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(LIVENESS_BODY);
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
}

/**
 * The dashboard: static files plus a pass-through to the control plane.
 *
 * DESIGN_AUTHORITY.md §6.12 A2: the console adds no credential of its own. The caller's factory session cookie,
 * bearer token, or (legacy) Access assertion is forwarded unchanged, and the control plane verifies them, so every
 * operator acts as themselves. The identity chip label comes from whoami `signedInWith`, never a guessed IdP.
 */
/** #432: the label for how the current session signed in (from whoami's signedInWith), never a linked IdP. */
export function providerLabel(signedInWith: unknown, access = false): string {
  const labels: Record<string, string> = {
    google: 'Google',
    meta: 'Meta',
    cloudflare: 'Cloudflare',
    oidc: 'OIDC',
    'cloudflare-access': 'Cloudflare Access',
    'api-key': 'API key',
    oauth: 'Connected app (OAuth)',
    'access-jwt': 'Factory access token',
    'static-token': 'Static token',
    'oidc-bearer': 'OIDC token',
    'run-token': 'Agent run',
  };
  return (typeof signedInWith === 'string' && labels[signedInWith]) || (access ? 'Cloudflare Access' : 'API key');
}

export function createConsoleServer(opts: ConsoleOptions): http.Server {
  const clientDir = opts.clientDir ?? path.join(__dirname, 'dist', 'client');
  const cp = opts.controlPlaneUrl;
  const garrisonUpstream = parseUrlSafe(opts.garrisonUrl);
  const overworldOn = opts.overworld === true;
  const consoleConfigJson = JSON.stringify(consoleConfigBody({ environmentLabel: opts.environmentLabel, garrison: Boolean(garrisonUpstream), overworld: overworldOn }));
  const anonymousLiveness = opts.anonymousLiveness !== false;
  const bearer = opts.bearer === true;
  const sessions = new BffSessions();
  const clock = opts.now ?? (() => Date.now());
  const addonUpstream = opts.addonUpstream?.trim() || undefined;
  const addonTtl = opts.addonRoutesTtlMs ?? 15_000;
  let addonCache: { at: number; routes: AddonRoute[] } | undefined;
  let addonInflight: Promise<AddonRoute[]> | undefined;

  /** The add-on routes the control plane publishes, cached; on a failed refresh the last good list is kept. */
  function addonRoutes(): Promise<AddonRoute[]> {
    if (addonCache && clock() - addonCache.at < addonTtl) return Promise.resolve(addonCache.routes);
    addonInflight ??= (async () => {
      let routes = addonCache?.routes ?? [];
      try {
        const r = await fetch(new URL('/api/v1/addons/routes', cp), { headers: { accept: 'application/json' } });
        if (r.ok) {
          const body = (await r.json()) as { routes?: unknown };
          if (Array.isArray(body.routes)) routes = body.routes.filter(isAddonRoute);
        }
      } catch {
        // keep the last good list
      }
      addonCache = { at: clock(), routes };
      return routes;
    })().finally(() => {
      addonInflight = undefined;
    });
    return addonInflight;
  }

  async function proxyAddon(req: http.IncomingMessage, res: http.ServerResponse, target: URL, name: string) {
    // AS3 (GAP-525): a service worker would stay in the browser, on the factory's own address, after the add-on is gone.
    if (req.headers['service-worker'] !== undefined) return sendJsonError(res, 403, 'addon_service_worker_refused', 'An add-on cannot register a service worker on the factory address');
    const headers = forwardHeaders(req, target);
    stripFactoryCredentials(headers);
    headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] ?? 'http';
    if (opts.addonIdentity) {
      try {
        headers['x-serverless-authorization'] = `Bearer ${await opts.addonIdentity(target.origin)}`;
      } catch {
        return sendJsonError(res, 502, 'addon_unreachable', 'The add-on service is not answering');
      }
    }
    const proxyReq = transportOf(target).request(target, { method: req.method, headers }, (proxyRes) => {
      proxyRes.on('error', () => res.destroy());
      const outHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
      const cookies = addonSetCookies(name, proxyRes.headers['set-cookie']);
      if (cookies.length) outHeaders['set-cookie'] = cookies;
      else delete outHeaders['set-cookie'];
      delete outHeaders['service-worker-allowed'];
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      proxyRes.pipe(res);
    });
    proxyReq.on('error', () => sendJsonError(res, 502, 'addon_unreachable', 'The add-on service is not answering'));
    req.on('aborted', () => proxyReq.destroy());
    req.pipe(proxyReq);
  }

  function originOf(req: http.IncomingMessage): string {
    if (opts.publicOrigin?.trim()) return opts.publicOrigin.trim().replace(/\/$/, '');
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost');
    const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    return `${proto}://${host}`;
  }

  function issuerOf(req: http.IncomingMessage): string {
    const configured = (opts.oauthIssuer || opts.publicOrigin || '').trim().replace(/\/$/, '');
    return configured || originOf(req);
  }

  function hasLegacyCredential(req: http.IncomingMessage): boolean {
    if (req.headers.authorization) return true;
    if (req.headers['cf-access-jwt-assertion']) return true;
    return /(?:^|;\s*)CF_Authorization=/.test(String(req.headers.cookie ?? ''));
  }

  function proxy(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    target: URL,
    plantReturn?: string,
    prepare?: (headers: http.OutgoingHttpHeaders) => void,
    extraSetCookies?: readonly string[],
  ) {
    const headers = forwardHeaders(req, target);
    prepare?.(headers);
    const resume = lensReturnCookieValue(typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined);
    const proxyReq = transportOf(target).request(target, { method: req.method, headers }, (proxyRes) => {
      proxyRes.on('error', (err) => sendJsonError(res, 502, `Control Plane unreachable: ${err.message}`));
      const outHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
      if (plantReturn) appendSetCookie(outHeaders, lensReturnSetCookie(plantReturn, 600));
      for (const cookie of extraSetCookies ?? []) appendSetCookie(outHeaders, cookie);
      const loc = typeof proxyRes.headers.location === 'string' ? proxyRes.headers.location : undefined;
      const status = proxyRes.statusCode || 500;
      if (resume && status >= 300 && status < 400 && (loc === '/ui' || loc === '/')) {
        outHeaders.location = resume;
        appendSetCookie(outHeaders, lensReturnSetCookie(resume, 0));
      }
      res.writeHead(status, outHeaders);
      proxyRes.pipe(res);
    });
    proxyReq.on('error', (err) => {
      if (extraSetCookies?.length && !res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': [...extraSetCookies] });
        res.end(JSON.stringify({ error: `Control Plane unreachable: ${err.message}` }));
        return;
      }
      sendJsonError(res, 502, `Control Plane unreachable: ${err.message}`);
    });
    req.on('aborted', () => proxyReq.destroy());
    req.pipe(proxyReq);
  }

  async function postOAuth(oauthPath: string, fields: Record<string, string>): Promise<{ status: number; body: unknown }> {
    const res = await fetch(new URL(oauthPath, cp), {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(fields),
    });
    const text = await res.text();
    if (!text) return { status: res.status, body: {} };
    try {
      return { status: res.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: res.status, body: {} };
    }
  }

  async function gateAccess(req: http.IncomingMessage): Promise<{ token?: string; signedOut: boolean }> {
    const id = readCookie(req.headers.cookie, BFF_COOKIE);
    if (!id) return { signedOut: false };
    const outcome = await sessions.refreshIfDue(id, clock(), async (refreshToken) => {
      const posted = await postOAuth('/token', refreshFields(refreshToken));
      return readTokenResult(posted.status, posted.body);
    });
    if (outcome === 'invalid_grant') return { signedOut: true };
    const token = sessions.accessToken(id);
    if (!token) return { signedOut: true };
    return { token, signedOut: false };
  }

  function applyCallerToken(headers: http.OutgoingHttpHeaders, token: string | undefined): void {
    omitSessionCookie(headers);
    if (token && !headers.authorization) attachCallerAccessToken(headers, token);
  }

  function beginSignIn(req: http.IncomingMessage, res: http.ServerResponse, returnPath: string): void {
    const pair = pkcePair();
    sessions.savePending(pair.state, { verifier: pair.verifier, returnPath: safeReturnPath(returnPath), expiresAt: clock() + 10 * 60 * 1000 });
    const location = authorizePath({
      redirectUri: `${originOf(req)}/oauth/callback`,
      challenge: pair.challenge,
      state: pair.state,
      issuer: issuerOf(req),
    });
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'Set-Cookie': [pkceCookie(pair.state), clearBffCookie()] });
    res.end();
  }

  function sendSignedOut(req: http.IncomingMessage, res: http.ServerResponse, returnPath: string): void {
    const pathOnly = returnPath.split('?')[0] || '/';
    if (wantsDocument(req.method, pathOnly, typeof req.headers.accept === 'string' ? req.headers.accept : undefined)) {
      beginSignIn(req, res, returnPath);
      return;
    }
    res.writeHead(401, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'x-factory-sign-in': `/oauth/start?return_to=${encodeURIComponent(safeReturnPath(returnPath))}`,
      'Set-Cookie': [clearBffCookie(), clearPkceCookie()],
    });
    res.end(JSON.stringify({ error: 'invalid_grant' }));
  }

  async function finishCallback(req: http.IncomingMessage, res: http.ServerResponse, parsedUrl: URL): Promise<void> {
    const code = parsedUrl.searchParams.get('code') ?? '';
    const state = parsedUrl.searchParams.get('state') ?? '';
    const pending = state && state === readCookie(req.headers.cookie, BFF_PKCE_COOKIE) ? sessions.takePending(state, clock()) : undefined;
    if (!pending || !code || parsedUrl.searchParams.get('error')) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': clearPkceCookie() });
      res.end(JSON.stringify({ error: 'invalid_request' }));
      return;
    }
    const redirectUri = `${originOf(req)}/oauth/callback`;
    const posted = await postOAuth('/token', authorizationCodeFields({ code, verifier: pending.verifier, redirectUri }));
    const token = readTokenResult(posted.status, posted.body);
    if (!token.ok) {
      res.writeHead(token.error === 'invalid_grant' ? 401 : 502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': clearPkceCookie() });
      res.end(JSON.stringify({ error: token.error === 'invalid_grant' ? 'invalid_grant' : 'token_unavailable' }));
      return;
    }
    const id = sessions.save(token, clock());
    res.writeHead(302, { Location: pending.returnPath, 'Cache-Control': 'no-store', 'Set-Cookie': [bffSessionCookie(id), clearPkceCookie()] });
    res.end();
  }

  async function bffSignOut(req: http.IncomingMessage, res: http.ServerResponse, parsedUrl: URL): Promise<void> {
    const id = readCookie(req.headers.cookie, BFF_COOKIE);
    const refresh = id ? sessions.takeRefresh(id) : undefined;
    if (refresh) {
      try {
        await postOAuth('/revoke', revokeFields(refresh));
      } catch {
        // The browser session still ends.
      }
    }
    proxy(req, res, new URL(parsedUrl.pathname + parsedUrl.search, cp), undefined, undefined, [clearBffCookie(), clearPkceCookie()]);
  }

  async function bffProxyApi(req: http.IncomingMessage, res: http.ServerResponse, parsedUrl: URL): Promise<void> {
    const gate = await gateAccess(req);
    const returnPath = parsedUrl.pathname + parsedUrl.search;
    if (gate.signedOut || (!gate.token && !req.headers.authorization && !hasLegacyCredential(req))) return sendSignedOut(req, res, returnPath);
    proxy(req, res, new URL(returnPath, cp), undefined, (headers) => applyCallerToken(headers, gate.token));
  }

  function proxyGarrisonHttp(req: http.IncomingMessage, res: http.ServerResponse, parsedUrl: URL) {
    if (!garrisonUpstream) return sendJsonError(res, 503, 'garrison_unconfigured', 'Garrison 3D upstream is not configured');
    const strippedPath = stripGarrisonPrefix(parsedUrl.pathname);
    const target = resolveGarrisonTarget(strippedPath, parsedUrl.search, garrisonUpstream);
    if (!target) return sendJsonError(res, 400, 'invalid_path', 'Invalid Garrison target path');
    const mayBeHtml = !/\.(js|mjs|css|map|png|jpg|jpeg|svg|ico|webp|woff2?|glb|gltf|bin|wasm|json)$/i.test(strippedPath);
    const headers = forwardHeaders(req, target, { 'x-forwarded-prefix': '/garrison', ...(mayBeHtml ? { 'accept-encoding': 'identity' } : {}) });
    const proxyReq = transportOf(target).request(target, { method: req.method, headers }, (proxyRes) => {
      proxyRes.on('error', (err) => sendJsonError(res, 502, 'garrison_unreachable', `Garrison 3D upstream unreachable: ${err.message}`));
      const outHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
      if (proxyRes.headers.location) outHeaders.location = rewriteGarrisonLocation(proxyRes.headers.location);
      const isHtml = String(proxyRes.headers['content-type'] ?? '').toLowerCase().includes('text/html') && req.method !== 'HEAD';
      if (!isHtml) {
        res.writeHead(proxyRes.statusCode || 500, outHeaders);
        return proxyRes.pipe(res);
      }
      const chunks: Buffer[] = [];
      proxyRes.on('data', (chunk: Buffer) => chunks.push(chunk));
      proxyRes.on('end', () => {
        const body = rewriteGarrisonHtml(Buffer.concat(chunks).toString('utf8'));
        delete outHeaders['content-length'];
        delete outHeaders['content-encoding'];
        delete outHeaders['transfer-encoding'];
        outHeaders['content-length'] = String(Buffer.byteLength(body, 'utf8'));
        res.writeHead(proxyRes.statusCode || 500, outHeaders);
        res.end(body);
      });
    });
    proxyReq.on('error', (err) => sendJsonError(res, 502, 'garrison_unreachable', `Garrison 3D upstream unreachable: ${err.message}`));
    req.on('aborted', () => proxyReq.destroy());
    req.pipe(proxyReq);
  }

  function respondUnauthorized(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
    const html = ((req.method === 'GET' || req.method === 'HEAD') && !/\.[A-Za-z0-9]+$/.test(pathname)) || String(req.headers.accept ?? '').includes('text/html');
    res.writeHead(html ? 302 : 401, html ? { Location: '/login', 'Cache-Control': 'no-store' } : { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(html ? '' : JSON.stringify({ error: 'unauthorized' }));
  }

  // #941: first-run setup. The anonymous setup routes pass straight through (the setup code or the setup session cookie
  // is the credential, checked by the control plane); the welcome page is served while setup is not locked.
  let setupStateCache: { at: number; value?: { state: string; recoveryOpen: boolean } } | undefined;
  /**
   * The control plane's setup state, cached 5 s. `undefined` means it did not answer (network error or 5xx). Any other
   * answer without a state (a 404 from a control plane before #940) reads as locked, so an older factory never shows the
   * welcome page.
   */
  async function setupState(): Promise<{ state: string; recoveryOpen: boolean } | undefined> {
    const now = clock();
    if (setupStateCache && now - setupStateCache.at < SETUP_STATE_TTL_MS) return setupStateCache.value;
    let value: { state: string; recoveryOpen: boolean } | undefined;
    try {
      const r = await fetch(new URL('/api/v1/setup/state', cp), { headers: { accept: 'application/json' } });
      const body = r.ok ? ((await r.json().catch(() => undefined)) as { state?: unknown; recoveryOpen?: unknown } | undefined) : undefined;
      if (body && typeof body.state === 'string') value = { state: body.state, recoveryOpen: body.recoveryOpen === true };
      else if (r.status < 500) value = { state: 'locked', recoveryOpen: false };
    } catch {
      value = undefined;
    }
    setupStateCache = { at: now, value };
    return value;
  }
  function sendSetupPage(res: http.ServerResponse, head: boolean) {
    const nonce = randomBytes(16).toString('base64');
    res.writeHead(200, setupPageHeaders(nonce));
    res.end(head ? undefined : setupPageHtml(nonce));
  }

  const server = http.createServer((req, res) => {
    // §6.20 AS3: `/<name>` and `/<name>/*` go to an installed add-on service, without any factory credential.
    const candidate = addonUpstream ? addonNameOf(parseUrlSafe(req.url, CONSOLE_LOCAL)?.pathname ?? '') : undefined;
    if (!addonUpstream || !candidate) return handle(req, res);
    void addonRoutes().then((routes) => {
      const route = routes.find((r) => r.name === candidate);
      if (!route) return handle(req, res);
      const url = parseUrlSafe(req.url, CONSOLE_LOCAL);
      const target = url && resolveAddonTarget(addonUpstream, route, url.pathname, url.search);
      if (!target) return sendJsonError(res, 400, 'bad_request', 'Invalid add-on path');
      return proxyAddon(req, res, target, route.name);
    });
  });

  const handle = (req: http.IncomingMessage, res: http.ServerResponse): unknown => {
    const parsedUrl = parseUrlSafe(req.url, CONSOLE_LOCAL);
    if (!parsedUrl) return sendJsonError(res, 400, 'bad_request', 'Invalid request URL');
    const pathname = parsedUrl.pathname;

    // 1. Health (R17, front-door Phase 0). A caller presenting a credential gets the control plane's verified health
    // (401 if the credential is not valid). An anonymous caller gets only `{"status":"ok"}` so the ALB keeps working, and
    // nothing about the service, its version or its dependencies; or 401 once anonymous liveness is turned off.
    if (pathname === '/healthz' || pathname === '/api/v1/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'GET, HEAD' });
        return res.end(JSON.stringify({ error: 'method_not_allowed' }));
      }
      if (bearer) {
        void (async () => {
          const gate = await gateAccess(req);
          if (gate.signedOut) {
            res.writeHead(anonymousLiveness ? 200 : 401, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
              'Set-Cookie': [clearBffCookie(), clearPkceCookie()],
            });
            res.end(anonymousLiveness && req.method !== 'HEAD' ? LIVENESS_BODY : anonymousLiveness ? undefined : JSON.stringify({ error: 'unauthorized' }));
            return;
          }
          if (gate.token || hasLegacyCredential(req)) {
            return proxy(req, res, new URL('/api/v1/health', cp), undefined, (headers) => applyCallerToken(headers, gate.token));
          }
          if (anonymousLiveness) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            return res.end(req.method === 'HEAD' ? undefined : LIVENESS_BODY);
          }
          res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
        })().catch((err) => sendJsonError(res, 502, 'bff_error', err instanceof Error ? err.message : 'bff'));
        return;
      }
      if (presentsCredential(req)) {
        return proxy(req, res, new URL('/api/v1/health', cp));
      }
      if (anonymousLiveness) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(req.method === 'HEAD' ? undefined : LIVENESS_BODY);
      }
      res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ error: 'unauthorized' }));
    }

    if (bearer && (pathname === '/oauth/start' || pathname === '/oauth/callback')) {
      void (async () => {
        if (pathname === '/oauth/start') return beginSignIn(req, res, parsedUrl.searchParams.get('return_to') ?? '/');
        await finishCallback(req, res, parsedUrl);
      })().catch((err) => sendJsonError(res, 502, 'bff_error', err instanceof Error ? err.message : 'bff'));
      return;
    }

    // 2. Who the control plane says the caller is (verified there, never decoded here).
    if (pathname === '/api/auth/me') {
      const target = new URL('/api/v1/whoami', cp);
      const headers = forwardHeaders(req, target);
      delete headers['content-length'];
      if (bearer) {
        void (async () => {
          const gate = await gateAccess(req);
          if (gate.signedOut) return sendSignedOut(req, res, '/');
          applyCallerToken(headers, gate.token);
          relayWhoami(res, target, headers);
        })().catch((err) => sendJsonError(res, 502, 'bff_error', err instanceof Error ? err.message : 'bff'));
        return;
      }
      relayWhoami(res, target, headers);
      return;
    }

  function relayWhoami(res: http.ServerResponse, target: URL, headers: http.OutgoingHttpHeaders) {
    const r = transportOf(target).request(target, { method: 'GET', headers }, (cpRes) => {
        const chunks: Buffer[] = [];
        cpRes.on('data', (c) => chunks.push(c));
        cpRes.on('error', (err) => sendJsonError(res, 502, `Control Plane unreachable: ${err.message}`));
        cpRes.on('end', () => {
          let who: { actor?: string; roles?: string[] } = {};
          try {
            who = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            // fall through to 401
          }
          if (cpRes.statusCode !== 200 || typeof who.actor !== 'string') {
            res.writeHead(cpRes.statusCode === 200 ? 502 : cpRes.statusCode || 502, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'unauthorized' }));
          }
          const access = who.actor.startsWith('cloudflare:');
          const email = access ? who.actor.slice('cloudflare:'.length) : who.actor;
          const roles = (who.roles ?? []).filter((x) => ['admin', 'operator', 'approver', 'viewer'].includes(x));
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          const w = who as { principal?: unknown; grants?: unknown[]; privileges?: unknown; onBehalfOf?: string; breakGlassAlert?: unknown; githubLogin?: unknown };
          res.end(JSON.stringify({ user: { email, name: (typeof (who as { displayName?: unknown }).displayName === 'string' && (who as { displayName: string }).displayName) || email, actor: who.actor, roles, provider: providerLabel((who as { signedInWith?: unknown }).signedInWith, access) }, whoami: { actor: who.actor, ...(typeof w.principal === 'string' ? { principal: w.principal } : {}), roles, grants: w.grants ?? [], privileges: w.privileges ?? {}, ...(typeof w.githubLogin === 'string' && w.githubLogin ? { githubLogin: w.githubLogin } : {}), ...(w.onBehalfOf ? { onBehalfOf: w.onBehalfOf } : {}), ...(w.breakGlassAlert ? { breakGlassAlert: w.breakGlassAlert } : {}) } }));
        });
      });
      r.on('error', (err) => {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Control Plane unreachable: ${err.message}` }));
      });
      return r.end();
    }

    // 3. Transparent proxy to control plane:
    // API calls, login page (S12), OAuth 2.1 AS endpoints & discovery (TSK-339/TSK-340), and MCP surfaces.
    const isControlPlaneRoute =
      pathname.startsWith('/api/v1/') ||
      pathname === '/login' ||
      pathname.startsWith('/.well-known/') ||
      pathname === '/jwks' ||
      pathname === '/authorize' ||
      pathname === '/token' ||
      pathname === '/revoke' ||
      pathname === '/register' ||
      pathname === '/mcp' ||
      pathname.startsWith('/mcp/');

    if (isControlPlaneRoute) {
      if (SETUP_API.test(pathname)) return proxy(req, res, new URL(pathname + parsedUrl.search, cp));
      if (bearer && pathname === '/api/v1/auth/logout' && req.method === 'POST') {
        void bffSignOut(req, res, parsedUrl).catch((err) => sendJsonError(res, 502, 'bff_error', err instanceof Error ? err.message : 'bff'));
        return;
      }
      if (bearer && pathname.startsWith('/api/v1/')) {
        void bffProxyApi(req, res, parsedUrl).catch((err) => sendJsonError(res, 502, 'bff_error', err instanceof Error ? err.message : 'bff'));
        return;
      }
      let plantReturn: string | undefined;
      if (pathname === '/login' && req.method === 'GET') {
        const requested = parsedUrl.searchParams.get('return_to');
        if (requested !== null) {
          plantReturn = lensReturnTo(requested);
          parsedUrl.searchParams.delete('return_to');
        }
      }
      return proxy(req, res, new URL(pathname + parsedUrl.search, cp), plantReturn);
    }

    // Shared session → BFF bearer. The cookie stays on this origin. The neck receives only the bearer.
    if (pathname === '/bff/session' && (req.method === 'GET' || req.method === 'POST')) {
      return verifyCaller(req, (ok) => {
        if (!ok) {
          res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify({ error: 'unauthorized' }));
        }
        let api: string;
        try {
          api = neckOrigin(process.env.FACTORY_API_ORIGIN);
          // The session cookie is host-only, so the neck must be another origin than the page that holds it.
          if (new URL(api).host === String(req.headers.host ?? '').toLowerCase()) throw new Error('neck origin must differ from the console origin');
        } catch (err) {
          return sendJsonError(res, 503, 'neck_origin', err instanceof Error ? err.message : 'neck origin refused');
        }
        const target = new URL('/api/v1/auth/bff/token', cp);
        const headers = forwardHeaders(req, target);
        delete headers['content-length'];
        delete headers['transfer-encoding'];
        headers.origin = target.origin;
        headers.accept = 'application/json';
        const r = transportOf(target).request(target, { method: 'POST', headers }, (cpRes) => {
          const chunks: Buffer[] = [];
          cpRes.on('data', (c) => chunks.push(c));
          cpRes.on('error', (err) => sendJsonError(res, 502, `Control Plane unreachable: ${err.message}`));
          cpRes.on('end', () => {
            let body: Record<string, unknown> = {};
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
            } catch {
              body = {};
            }
            if (cpRes.statusCode !== 200 || body.token_type !== 'Bearer' || typeof body.access_token !== 'string') {
              res.writeHead(cpRes.statusCode && cpRes.statusCode >= 400 ? cpRes.statusCode : 502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
              return res.end(JSON.stringify({ error: 'unauthorized' }));
            }
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ access_token: body.access_token, token_type: 'Bearer', expires_in: body.expires_in, api }));
          });
        });
        r.on('error', (err) => sendJsonError(res, 502, `Control Plane unreachable: ${err.message}`));
        return r.end();
      });
    }

    if (pathname === '/lens/overworld' || pathname.startsWith('/lens/overworld/')) {
      // Not installed on this deployment: no route at all (no sign-in redirect either).
      if (!overworldOn) return sendJsonError(res, 404, 'not_found', 'Overworld is not installed on this factory');
      return verifyCaller(req, (ok) => {
        if (!ok) {
          const html = ((req.method === 'GET' || req.method === 'HEAD') && !/\.[A-Za-z0-9]+$/.test(pathname)) || String(req.headers.accept ?? '').includes('text/html');
          if (!html) {
            res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            return res.end(JSON.stringify({ error: 'unauthorized' }));
          }
          const safe = lensReturnTo(pathname + parsedUrl.search);
          const location = safe ? signInLocation(safe) : '/login';
          res.writeHead(302, {
            Location: location,
            'Cache-Control': 'no-store',
            ...(safe ? { 'Set-Cookie': lensReturnSetCookie(safe, 600) } : {}),
          });
          return res.end('');
        }
        return serveStatic(req, pathname, res);
      });
    }

    // 4. Garrison (3D) proxy under /garrison and /garrison/* (S12 verified caller, §6.12 A2 zero added credentials).
    if (pathname === '/garrison' || pathname.startsWith('/garrison/')) {
      return verifyCaller(req, (ok) => {
        if (!ok) return respondUnauthorized(req, res, pathname);
        if (pathname === '/garrison/__shim.js' && (req.method === 'GET' || req.method === 'HEAD')) {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
          return res.end(req.method === 'HEAD' ? undefined : GARRISON_SHIM_JS);
        }
        return proxyGarrisonHttp(req, res, parsedUrl);
      });
    }

    // 4b. First-run setup (#941): an anonymous browser at / or /setup gets the welcome page until setup locks; /setup
    // stays open after the lock only while a recovery code is waiting.
    if ((pathname === '/' || pathname === '/setup') && (req.method === 'GET' || req.method === 'HEAD') && !presentsCredential(req) && !readCookie(req.headers.cookie, BFF_COOKIE)) {
      void (async () => {
        const st = await setupState();
        // Control plane not answering: the setup page says so and checks again itself, then sends a locked factory to /.
        if (!st || st.state !== 'locked' || (pathname === '/setup' && st.recoveryOpen)) return sendSetupPage(res, req.method === 'HEAD');
        if (pathname === '/setup') return sendJsonError(res, 404, 'not_found', 'Setup is complete. Sign in instead.');
        serveApp();
      })().catch((err) => sendJsonError(res, 502, 'setup_error', err instanceof Error ? err.message : 'setup'));
      return;
    }
    serveApp();

    function serveApp() {
      const search = parsedUrl!.search;
      // 5. SPA assets only for a caller the control plane verifies (S12, D22): HTML navigations go to /login, the rest 401.
      if (bearer && wantsDocument(req.method, pathname, typeof req.headers.accept === 'string' ? req.headers.accept : undefined) && !readCookie(req.headers.cookie, BFF_COOKIE) && !hasLegacyCredential(req)) {
        beginSignIn(req, res, pathname + search);
        return;
      }
      // /console-config.json (installed heads, environment label) is answered only here, inside verifyCaller, like the
      // SPA assets: an anonymous or unverified caller gets 401 (or the sign-in redirect), never the config.
      const openStatic = (token?: string) => verifyCaller(req, (ok) => {
        if (!ok) return respondUnauthorized(req, res, pathname);
        if (pathname === CONSOLE_CONFIG_PATH) return sendConsoleConfig(res);
        return serveStatic(req, pathname, res);
      }, token);
      if (!bearer) return openStatic();
      void (async () => {
        const gate = await gateAccess(req);
        if (gate.signedOut) return sendSignedOut(req, res, pathname + search);
        openStatic(gate.token);
      })().catch((err) => sendJsonError(res, 502, 'bff_error', err instanceof Error ? err.message : 'bff'));
      return;
    }
  };

  server.on('upgrade', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    let aborted = false;
    let upstreamReq: http.ClientRequest | undefined;
    const abortUpgrade = () => {
      aborted = true;
      upstreamReq?.destroy();
      if (!socket.destroyed) socket.destroy();
    };
    socket.on('error', abortUpgrade);
    socket.on('close', abortUpgrade);

    const parsedUrl = parseUrlSafe(req.url, CONSOLE_LOCAL);
    if (!parsedUrl) return socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    const pathname = parsedUrl.pathname;
    if (pathname !== '/garrison' && !pathname.startsWith('/garrison/') && pathname !== '/ws') {
      return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    }

    verifyCaller(req, (ok) => {
      if (aborted || socket.destroyed) return;
      if (!ok) return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      if (!garrisonUpstream) {
        const body = JSON.stringify({ error: 'garrison_unconfigured', message: 'Garrison 3D upstream is not configured' });
        return socket.end(`HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      }
      const target = resolveGarrisonTarget(pathname.startsWith('/garrison') ? stripGarrisonPrefix(pathname) : pathname, parsedUrl.search, garrisonUpstream);
      if (!target) return socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');

      const rawHdrs = (raw: string[], skipConn = false) => {
        let out = '';
        for (let i = 0; i < raw.length; i += 2) {
          if (!skipConn || raw[i].toLowerCase() !== 'connection') out += `${raw[i]}: ${raw[i + 1]}\r\n`;
        }
        return out;
      };

      upstreamReq = transportOf(target).request(target, { method: req.method || 'GET', headers: forwardHeaders(req, target, { 'x-forwarded-prefix': '/garrison' }) });
      upstreamReq.on('upgrade', (uRes, uSock, uHead) => {
        if (aborted || socket.destroyed) return uSock.destroy();
        socket.write(`HTTP/${uRes.httpVersion || '1.1'} ${uRes.statusCode || 101} ${uRes.statusMessage || 'Switching Protocols'}\r\n${rawHdrs(uRes.rawHeaders)}\r\n`);
        if (uHead.length > 0) socket.write(uHead);
        if (head.length > 0) uSock.write(head);
        uSock.pipe(socket);
        socket.pipe(uSock);
        const cleanup = () => {
          if (!socket.destroyed) socket.destroy();
          if (!uSock.destroyed) uSock.destroy();
        };
        socket.on('end', cleanup);
        uSock.on('error', cleanup);
        uSock.on('end', cleanup);
        uSock.on('close', cleanup);
      });
      upstreamReq.on('response', (uRes) => {
        const status = uRes.statusCode || 502;
        uRes.on('error', abortUpgrade);
        if (!socket.destroyed) {
          socket.write(`HTTP/1.1 ${status} ${uRes.statusMessage || http.STATUS_CODES[status] || 'Bad Gateway'}\r\n${rawHdrs(uRes.rawHeaders, true)}Connection: close\r\n\r\n`);
          uRes.pipe(socket);
        }
      });
      upstreamReq.on('error', (err) => {
        if (!socket.destroyed) {
          const body = JSON.stringify({ error: 'garrison_unreachable', message: `Garrison 3D upstream unreachable: ${err.message}` });
          socket.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
        }
      });
      upstreamReq.end();
    });
  });

  return server;

  function verifyCaller(req: http.IncomingMessage, done: (ok: boolean) => void, accessToken?: string) {
    const target = new URL('/api/v1/whoami', cp);
    const headers = forwardHeaders(req, target);
    for (const h of ['content-length', 'transfer-encoding', 'upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']) {
      delete headers[h];
    }
    if (accessToken) applyCallerToken(headers, accessToken);
    const r = transportOf(target).request(target, { method: 'GET', headers }, (cpRes) => {
      cpRes.resume();
      cpRes.on('error', () => done(false));
      cpRes.on('end', () => done(cpRes.statusCode === 200));
    });
    r.on('error', () => done(false));
    r.end();
  }

  /** Only ever called for a caller verifyCaller accepted (see openStatic). */
  function sendConsoleConfig(res: http.ServerResponse) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(consoleConfigJson);
  }

  function serveStatic(req: http.IncomingMessage, pathname: string, res: http.ServerResponse) {
    let filePath = path.join(clientDir, path.normalize(pathname));
    if (!filePath.startsWith(clientDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      // A built file that is gone (the console was updated under an open tab) is missing, not the page.
      if (pathname.startsWith('/assets/')) {
        res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        return res.end('Not Found');
      }
      filePath = path.join(clientDir, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    // TSK-687: the build leaves compressed copies beside its assets; send the smallest one this browser takes.
    const copies = [['br', '.br'], ['gzip', '.gz']].filter(([, suffix]) => fs.existsSync(filePath + suffix));
    const copy = copies.find(([encoding]) => acceptsEncoding(req.headers['accept-encoding'], encoding!));

    fs.readFile(copy ? filePath + copy[1] : filePath, (err, content) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Not Found');
      }
      // #1332: the HTML shell is no-store, so the browser never restores or reuses it (back/forward cache, HTTP cache)
      // after the session ends; every load asks again and an expired session is sent to sign-in instead of a blank page.
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': staticCacheControl(path.relative(clientDir, filePath)),
        ...(copies.length ? { Vary: 'Accept-Encoding' } : {}),
        ...(copy ? { 'Content-Encoding': copy[0] } : {}),
      });
      res.end(content);
    });
  }
}

// Run as the entry point (`tsx server.ts`); imported by tests without listening.
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const PORT = Number(process.env.PORT || 3000);
  const CP_URL = process.env.FACTORY_CONTROL_PLANE_URL || 'http://127.0.0.1:8088';
  const GARRISON_UPSTREAM = resolveGarrisonUpstream();
  const anonymousLiveness = (process.env.FACTORY_CONSOLE_ANON_LIVENESS ?? '').toLowerCase() !== 'off';
  const bearerOn = consoleBearerEnabled();
  createConsoleServer({
    controlPlaneUrl: CP_URL,
    garrisonUrl: GARRISON_UPSTREAM,
    anonymousLiveness,
    bearer: bearerOn,
    publicOrigin: process.env.FACTORY_FACTORY_ORIGIN,
    oauthIssuer: process.env.FACTORY_OAUTH_ISSUER || process.env.FACTORY_FACTORY_ORIGIN,
    environmentLabel: resolveEnvironmentLabel(),
    overworld: overworldEnabled(),
    addonUpstream: process.env.FACTORY_CONSOLE_ADDON_UPSTREAM,
    addonIdentity: process.env.FACTORY_CONSOLE_ADDON_IDENTITY === 'google' ? googleIdentity() : undefined,
  }).listen(PORT, '0.0.0.0', () => {
    console.log(`[factory-console] Listening on http://0.0.0.0:${PORT}`);
    console.log(`[factory-console] Control Plane target: ${CP_URL}`);
    console.log(`[factory-console] Garrison 3D target: ${GARRISON_UPSTREAM ?? '(unconfigured)'}`);
    console.log(`[factory-console] Overworld: ${overworldEnabled() ? 'installed' : 'not installed'}`);
    console.log(`[factory-console] BFF bearer: ${bearerOn ? 'on' : 'off'}`);
  });
  const PROBE_PORT = parseInt(process.env.FACTORY_CONSOLE_INTERNAL_HEALTH_PORT ?? '', 10);
  if (Number.isInteger(PROBE_PORT) && PROBE_PORT > 0 && PROBE_PORT !== PORT) {
    createConsoleProbeServer().listen(PROBE_PORT, '0.0.0.0', () => {
      console.log(`[factory-console] Private probe listener on :${PROBE_PORT} (GET /healthz)`);
    });
  }
}

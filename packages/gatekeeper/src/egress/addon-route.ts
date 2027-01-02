/**
 * §6.20 AS6 (GAP-540): the pure parts of the `/addons/<name>/…` route: which address, which action, which headers.
 * The order of the checks and everything that is sent or recorded is in gatekeeper-egress.ts.
 */
import type http from 'node:http';
import { addonNameIssue, isAddonHost, type AddonAction } from '@beercanlabs/factory-contract';

/** One add-on this run may call, as the control plane gives it: only what is granted, declared and installed. */
export type RunAddon = { name: string; port: number; running: boolean; actions: AddonAction[] };

/** `/addons/<name><rest>`, or undefined when the request is not for this route. A name no add-on can have is ''. */
export function parseAddonUrl(url: string): { name: string; rest: string } | undefined {
  const m = /^\/addons(?=[/?#]|$)(?:\/([^/?#]*))?([^]*)$/.exec(url);
  if (!m) return undefined;
  const rest = m[2] ?? '';
  const name = m[1] ?? '';
  return { name: name && !addonNameIssue(name) ? name : '', rest: rest.startsWith('/') ? rest : `/${rest}` };
}

/**
 * Why the landing zone's address template cannot be used, or undefined. Its first label must be `factory-addon-{name}`,
 * or Cloud Run's own form of it: that is how every other way in recognises an add-on's address and refuses it (E1).
 */
export function addonTemplateProblem(template: string): string | undefined {
  if (/^https:\/\/[a-z0-9-]+-addon-\{name\}-\d+\.[a-z0-9-]+\.run\.app\/?$/.test(template)) return undefined;
  if (!/^https?:\/\/factory-addon-\{name\}(?:\.[A-Za-z0-9.-]+)?:\{port\}\/?$/.test(template)) return 'must be http://factory-addon-{name}[.<namespace>]:{port}, or https://<factory>-addon-{name}-<project number>.<region>.run.app';
  return undefined;
}

/** The add-on's base address: the template, the installed name and port, and its base path `/<name>`. */
export function addonUpstream(template: string, addon: { name: string; port: number }): string | undefined {
  if (addonNameIssue(addon.name) || !Number.isInteger(addon.port) || addon.port < 1 || addon.port > 65535) return undefined;
  const url = `${template.replace('{name}', addon.name).replace('{port}', String(addon.port)).replace(/\/$/, '')}/${addon.name}`;
  return isAddonHost(new URL(url).hostname) ? url : undefined;
}

const TEMPLATE = /^\{[^}]*\}$/;

function segmentsMatch(pattern: readonly string[], path: readonly string[], fold: (s: string) => string): boolean {
  return pattern.length === path.length && pattern.every((p, i) => (TEMPLATE.test(p) ? path[i]!.length > 0 : fold(p) === fold(path[i]!)));
}

/** The path as it will be sent, split at every `/` (an empty segment stays one), each part decoded. */
function sentSegments(pathname: string): string[] | undefined {
  try {
    return pathname.slice(1).split('/').map(decodeURIComponent);
  } catch {
    return undefined;
  }
}

export type AddonMatch = { ok: true; pattern: string; hold: boolean } | { ok: false };

/**
 * The granted action a request is. It must match as sent and in every way the path could be read after another
 * normalisation (`candidates`), so nothing is granted that the add-on could take for something else. Segments are
 * compared exactly. E9: it is held when any grant it could be read as is held, in any letter case.
 */
export function matchAddonAction(actions: readonly AddonAction[], method: string, sentPath: string, candidates: readonly (readonly string[])[]): AddonMatch {
  const sent = sentSegments(sentPath);
  if (!sent || !candidates.length) return { ok: false };
  const same = (s: string) => s;
  const lower = (s: string) => s.toLowerCase();
  const of = actions.filter((a) => a.method === method).map((a) => ({ ...a, segs: a.path.slice(1).split('/') }));
  const reads = (a: (typeof of)[number], fold: (s: string) => string, c: readonly string[]) => segmentsMatch(a.segs.filter(Boolean), c, fold);
  const direct = of.filter((a) => segmentsMatch(a.segs, sent, same) || (a.path === '/' && sentPath === '/'));
  if (!direct.length || !candidates.every((c) => of.some((a) => reads(a, same, c)))) return { ok: false };
  // The most exact pattern names the row.
  const exact = [...direct].sort((a, b) => a.segs.filter((s) => TEMPLATE.test(s)).length - b.segs.filter((s) => TEMPLATE.test(s)).length)[0]!;
  return { ok: true, pattern: exact.path, hold: of.some((a) => a.hold && candidates.some((c) => reads(a, lower, c))) };
}

/** Never sent to an add-on: every place a run token travels, who-is-calling headers, and what belongs to one connection. */
const NEVER_SENT = new Set([
  'authorization', 'proxy-authorization', 'x-api-key', 'x-factory-run-token', 'x-upstream-authorization', 'cookie',
  'x-factory-agent-assertion', 'x-serverless-authorization', 'cf-access-jwt-assertion', 'forwarded',
  'host', 'connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'expect', 'accept-encoding',
]);

/** The caller's headers an add-on may see. A name is judged with `_` read as `-`, as some servers do. */
export function addonHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const named = new Set(String(headers.connection ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const name = k.toLowerCase().replace(/_/g, '-');
    if (v === undefined || NEVER_SENT.has(name) || name.startsWith('x-forwarded-') || named.has(k.toLowerCase())) continue;
    out[k] = Array.isArray(v) ? v.join(', ') : v;
  }
  return out;
}

/** `google`: the metadata server's token for this service's account, made for one add-on's address. Unset: the platform checks nothing. */
export function addonIdentityFromEnv(kind: string | undefined, fetchFn: typeof fetch = fetch): ((origin: string) => Promise<string>) | undefined {
  if (!kind) return undefined;
  if (kind !== 'google') throw new Error('FACTORY_GATEKEEPER_ADDON_IDENTITY must be google or unset');
  return async (origin) => {
    const res = await fetchFn(`http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(origin)}`, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(3000),
    });
    const token = res.ok ? (await res.text()).trim() : '';
    if (!token) throw new Error(`the metadata server gave no token (${res.status})`);
    return token;
  };
}

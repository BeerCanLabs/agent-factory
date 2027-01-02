/**
 * E1: where an agent's connection may go. A tunnel or proxied connection needs its own host grant, and every
 * connection an agent causes goes to the address that was checked here: the name is resolved once, the answer is
 * judged, and the socket is opened to that answer.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import { isAddonHost } from '@beercanlabs/factory-contract';

export type Address = { address: string; family: number };
export type Resolve = (hostname: string) => Promise<Address[]>;

/** How far a connection may reach. `public`: public addresses only. `private`: private and loopback too. Link-local and metadata: never. */
export type Reach = 'public' | 'private';

export class AddressRefusedError extends Error {
  readonly code = 'ERR_ADDRESS_NOT_ALLOWED';
  constructor(readonly host: string, readonly reason: string) {
    super(`address not allowed for ${host}: ${reason}`);
  }
}

const block = (v4: Array<[string, number]>, v6: Array<[string, number]>): net.BlockList => {
  const list = new net.BlockList();
  for (const [a, p] of v4) list.addSubnet(a, p, 'ipv4');
  for (const [a, p] of v6) list.addSubnet(a, p, 'ipv6');
  return list;
};
/** Never reached, whatever an operator lists: instance metadata, task credentials, link-local, unspecified, multicast. */
const NEVER = block([['0.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4], ['100.100.100.200', 32], ['168.63.129.16', 32]], [['fe80::', 10], ['ff00::', 8], ['fd00:ec2::', 32], ['fd20:ce::', 32]]);
/** Reached only where a private address is allowed. */
const PRIVATE = block(
  [['10.0.0.0', 8], ['127.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['192.0.0.0', 24], ['198.18.0.0', 15]],
  [['::1', 128], ['fc00::', 7], ['fec0::', 10]],
);
const UNSPECIFIED_V6 = block([], [['::', 128]]);

/** The eight 16-bit groups of an IPv6 address, or undefined. */
function groups(address: string): number[] | undefined {
  let text = address.split('%')[0].toLowerCase();
  const v4 = text.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) text = `${v4[1]}${((Number(v4[2]) << 8) | Number(v4[3])).toString(16)}:${((Number(v4[4]) << 8) | Number(v4[5])).toString(16)}`;
  const [head, tail] = text.split('::');
  const parse = (s: string | undefined) => (s ? s.split(':').map((g) => parseInt(g, 16)) : []);
  const a = parse(head);
  const b = parse(tail);
  const out = tail === undefined ? a : [...a, ...new Array<number>(Math.max(0, 8 - a.length - b.length)).fill(0), ...b];
  return out.length === 8 && out.every((g) => g >= 0 && g <= 0xffff) ? out : undefined;
}

/** The IPv4 address an IPv6 address stands for (mapped, compatible, NAT64, 6to4), or undefined. */
function embeddedV4(address: string): string | undefined {
  const g = groups(address);
  if (!g) return undefined;
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || (g[5] === 0 && g[6] !== 0))) return v4(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b) return v4(g[6], g[7]);
  if (g[0] === 0x2002) return v4(g[1], g[2]);
  return undefined;
}

/** Why an address may not be connected to, or undefined. */
export function addressProblem(address: string, reach: Reach = 'public'): string | undefined {
  const family = net.isIP(address.split('%')[0]);
  if (!family) return 'not_an_address';
  const plain = address.split('%')[0];
  const type = family === 6 ? 'ipv6' : 'ipv4';
  if (family === 6) {
    const inner = embeddedV4(plain);
    if (inner) return addressProblem(inner, reach);
    if (UNSPECIFIED_V6.check(plain, 'ipv6')) return 'link_local_or_metadata';
  }
  if (NEVER.check(plain, type)) return 'link_local_or_metadata';
  if (reach === 'public' && PRIVATE.check(plain, type)) return 'private_address';
  return undefined;
}

/** A hostname as it is compared: lower case, no trailing dot, no brackets. */
export function normalHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
}

/** True for an IP address in any spelling a resolver accepts (`127.1`, `0x7f000001`, `2130706433`, IPv6). */
export function isAddressLiteral(host: string): boolean {
  const h = normalHost(host);
  if (net.isIP(h.split('%')[0]) || h.includes(':')) return true;
  return /^(\d+|0x[0-9a-f]*)$/.test(h.split('.').at(-1) ?? '');
}

/** `host:port` of a CONNECT request, or undefined when it is not one. */
export function parseAuthority(raw: string | undefined): { host: string; port: number } | undefined {
  const m = /^(\[[0-9A-Fa-f:.%]+\]|[^:[\]/?#@\s]+)(?::(\d{1,5}))?$/.exec(raw ?? '');
  if (!m) return undefined;
  const port = m[2] === undefined ? 443 : Number(m[2]);
  return port >= 1 && port <= 65535 ? { host: normalHost(m[1]), port } : undefined;
}

export type HostGrant = { host: string; wildcard: boolean; port: number };
const LABEL = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?';
const GRANT = new RegExp(`^(\\*\\.)?(${LABEL}(?:\\.${LABEL})*)(?::(\\d{1,5}))?$`);

/** A `policy.hosts` entry: a name or `*.name` (two labels or more), port 443 unless it names one. Undefined when it is not a valid grant. An add-on's own address is never one (§6.20 AS6). */
export function parseHostGrant(entry: string): HostGrant | undefined {
  const m = GRANT.exec(entry.trim().toLowerCase().replace(/\.(?=$|:)/, ''));
  if (!m || m[2].length > 253 || isAddressLiteral(m[2]) || isAddonHost(m[2])) return undefined;
  const port = m[3] === undefined ? 443 : Number(m[3]);
  if (port < 1 || port > 65535) return undefined;
  if (m[1] && !m[2].includes('.')) return undefined;
  return { host: m[2], wildcard: Boolean(m[1]), port };
}

/** Whether a grant in `hosts` covers this host and port. `*.x` covers `x` and every name under it. */
export function hostGranted(hosts: readonly string[] | undefined, host: string, port: number): boolean {
  const h = normalHost(host);
  if (isAddressLiteral(h) || isAddonHost(h)) return false;
  return (hosts ?? []).some((entry) => {
    const g = parseHostGrant(entry);
    if (!g || g.port !== port) return false;
    return h === g.host || (g.wildcard && h.endsWith(`.${g.host}`));
  });
}

const systemResolve: Resolve = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/** Resolves a name once and returns only checked addresses. Throws AddressRefusedError when any answer is refused. */
export async function resolveChecked(host: string, reach: Reach, resolve: Resolve = systemResolve): Promise<Address[]> {
  const h = normalHost(host);
  const literal = net.isIP(h);
  const found = literal ? [{ address: h, family: literal }] : await resolve(h);
  if (!found.length) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${h}`), { code: 'ENOTFOUND' });
  for (const a of found) {
    const why = addressProblem(a.address, reach);
    if (why) throw new AddressRefusedError(h, why);
  }
  return found;
}

/** A socket `lookup` that answers with addresses already checked, so nothing is resolved a second time. */
export function pinned(addresses: Address[]): net.LookupFunction {
  return (_hostname, options, callback) => {
    const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family;
    const usable = family ? addresses.filter((a) => a.family === family) : addresses;
    const first = usable[0];
    if (!first) return callback(Object.assign(new Error('no address of the requested family'), { code: 'ENOTFOUND' }), '', 0);
    if (options.all) callback(null, usable);
    else callback(null, first.address, first.family);
  };
}

/** A GET to a checked public address, as `fetch` for `readDocsBody`: redirects are refused. */
export function checkedFetch(resolve?: Resolve): typeof fetch {
  return async (input) => {
    const url = new URL(String(input));
    const addresses = await resolveChecked(url.hostname, 'public', resolve);
    return new Promise<Response>((done, fail) => {
      const transport = url.protocol === 'https:' ? https : http;
      const req = transport.request(url, { method: 'GET', agent: false, lookup: pinned(addresses), timeout: 30_000, headers: { 'accept-encoding': 'identity' } }, (res) => {
        const status = res.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          res.destroy();
          return fail(new Error('redirect refused'));
        }
        const empty = status === 204 || status === 205;
        if (empty) res.resume();
        done(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream), { status, headers: { 'content-type': String(res.headers['content-type'] ?? 'text/plain') } }));
      });
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', fail);
      req.end();
    });
  };
}

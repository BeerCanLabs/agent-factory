/**
 * §6.12 A2 (GAP-523): the address a limit counts by.
 *
 * Each proxy appends the address it saw to `X-Forwarded-For`, so with N proxies of the factory's own in front, the
 * N-th entry from the right is the client as the outermost of them saw it. Everything further left was sent by the
 * client. `FACTORY_TRUSTED_PROXY_COUNT` is N: 0 with nothing in front, 1 behind one load balancer (the default), 2
 * behind a CDN and a load balancer, or behind a load balancer that appends its own address as well.
 */
import type http from 'node:http';
import { isIPv4, isIPv6 } from 'node:net';

export const DEFAULT_TRUSTED_PROXY_COUNT = 1;
const MAX_TRUSTED_PROXY_COUNT = 8;

export function trustedProxyCountFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.FACTORY_TRUSTED_PROXY_COUNT ?? '').trim();
  if (raw === '') return DEFAULT_TRUSTED_PROXY_COUNT;
  if (!/^\d$/.test(raw) || Number(raw) > MAX_TRUSTED_PROXY_COUNT) {
    throw new Error(`FACTORY_TRUSTED_PROXY_COUNT must be a whole number from 0 to ${MAX_TRUSTED_PROXY_COUNT} (got ${JSON.stringify(raw)})`);
  }
  return Number(raw);
}

/** One key per client: an IPv4 address, or the /64 network of an IPv6 address (one client holds a whole /64). */
function addressKey(raw: string): string {
  let a = raw.trim().toLowerCase().replace(/^\[([^\]]*)\](?::\d+)?$/, '$1').replace(/%.*$/, '');
  const withPort = a.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/);
  if (withPort) a = withPort[1];
  const mapped = a.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) a = mapped[1];
  if (isIPv4(a)) return a;
  if (!isIPv6(a)) return a.slice(0, 64);
  const [left, right] = a.split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const width = tail.at(-1)?.includes('.') ? tail.length + 1 : tail.length;
  const full = a.includes('::') ? [...head, ...Array(Math.max(0, 8 - head.length - width)).fill('0'), ...tail] : head;
  return `${full.slice(0, 4).map((h) => parseInt(h, 16).toString(16)).join(':')}::/64`;
}

/** The client's address. A request that did not come through every configured proxy counts as its own connection. */
export function clientAddress(req: Pick<http.IncomingMessage, 'headers' | 'socket'>, proxies: number = trustedProxyCountFromEnv()): string {
  const direct = addressKey(req.socket?.remoteAddress ?? '') || 'unknown';
  if (proxies === 0) return direct;
  const chain = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const seen = chain.at(-proxies);
  return chain.length >= proxies && seen ? addressKey(seen) || direct : direct;
}

/** At most `perAddress` events a window from one client, and `total` from everyone. A refused event uses up nothing. */
export class AddressLimit {
  private readonly byAddress = new Map<string, number[]>();
  private all: number[] = [];

  constructor(
    private readonly limits: { windowMs: number; perAddress: number; total: number },
    private readonly now: () => number = Date.now,
  ) {}

  allow(address: string): boolean {
    const now = this.now();
    const from = now - this.limits.windowMs;
    this.all = this.all.filter((t) => t > from);
    // Every address kept here has an event in `all`, so this map is never larger than `total`.
    for (const [key, times] of this.byAddress) {
      const live = times.filter((t) => t > from);
      if (live.length) this.byAddress.set(key, live);
      else this.byAddress.delete(key);
    }
    const mine = this.byAddress.get(address) ?? [];
    if (mine.length >= this.limits.perAddress || this.all.length >= this.limits.total) return false;
    this.byAddress.set(address, [...mine, now]);
    this.all.push(now);
    return true;
  }
}

export const MAX_PENDING = 5000;
export const MAX_PENDING_PER_CLIENT = 200;

/**
 * Short-lived sign-in state kept in memory, with a bound. Expired entries go first. A client over its share loses its
 * own oldest entry, and when the table is full the client holding the most loses its oldest, so one busy client never
 * pushes out another person's sign-in.
 */
export class PendingTable<T extends { expiresAt: number }> {
  private readonly entries = new Map<string, { value: T; client: string }>();

  constructor(
    private readonly max = MAX_PENDING,
    private readonly perClient = MAX_PENDING_PER_CLIENT,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  set(key: string, value: T, client: string): void {
    const now = this.now();
    const held = new Map<string, number>();
    for (const [k, e] of this.entries) {
      if (e.value.expiresAt <= now) this.entries.delete(k);
      else held.set(e.client, (held.get(e.client) ?? 0) + 1);
    }
    if ((held.get(client) ?? 0) >= this.perClient) this.dropOldestOf(client);
    else if (this.entries.size >= this.max) this.dropOldestOf([...held].reduce((a, b) => (b[1] > a[1] ? b : a))[0]);
    this.entries.set(key, { value, client });
  }

  get(key: string): T | undefined {
    return this.entries.get(key)?.value;
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  deleteWhere(match: (value: T) => boolean): void {
    for (const [k, e] of this.entries) if (match(e.value)) this.entries.delete(k);
  }

  some(match: (value: T) => boolean): boolean {
    for (const e of this.entries.values()) if (match(e.value)) return true;
    return false;
  }

  private dropOldestOf(client: string): void {
    for (const [k, e] of this.entries) {
      if (e.client !== client) continue;
      this.entries.delete(k);
      return;
    }
  }
}

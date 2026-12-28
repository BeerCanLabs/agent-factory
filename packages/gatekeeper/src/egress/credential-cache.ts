/**
 * K3, S1: secret values the gatekeeper-egress holds for a short time. A value is kept for at most `ttlMs` and dropped at
 * once when its source is known to have changed; a read already on its way when that happens is used by the call that
 * asked for it but not kept.
 */
export class CredentialCache<T> {
  private readonly held = new Map<string, { value: T; at: number; until: number }>();
  private generation = 0;

  constructor(private readonly ttlMs: number, private readonly now: () => number = Date.now) {}

  /** The kept value, or what `load` gives. `undefined` is never kept. `until` may shorten how long a value is good for. */
  async get(key: string, load: () => Promise<T | undefined>, until?: (value: T) => number): Promise<T | undefined> {
    const hit = this.held.get(key);
    if (hit && this.now() < hit.until) return hit.value;
    this.held.delete(key);
    const { generation } = this;
    const at = this.now();
    const value = await load();
    if (value !== undefined && generation === this.generation) this.held.set(key, { value, at, until: Math.min(at + this.ttlMs, until?.(value) ?? Infinity) });
    return value;
  }

  /** Drops the values whose key matches, or all of them. True when one had been kept since before `since`. */
  drop(match?: (key: string) => boolean, since = Infinity): boolean {
    this.generation++;
    let old = false;
    for (const [key, v] of this.held) {
      if (match && !match(key)) continue;
      old ||= v.at < since;
      this.held.delete(key);
    }
    return old;
  }
}

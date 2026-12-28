/**
 * S1: watches an answer for the credential that was sent with the request, so it cannot come back to the agent. Each
 * value is looked for as it is, in base64 (at any alignment), percent-encoded, JSON-escaped and in hex. A match split
 * between two chunks is caught: bytes that could be the start of one are held until the next chunk decides.
 */
const MIN_LENGTH = 8;

function forms(secret: string): Buffer[] {
  const raw = Buffer.from(secret);
  const out = new Set<string>([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1), raw.toString('hex'), raw.toString('hex').toUpperCase()]);
  for (let shift = 0; shift < 3; shift++) {
    // The characters that also depend on what comes before or after the secret are left out.
    const b64 = Buffer.concat([Buffer.alloc(shift), raw]).toString('base64').replace(/=+$/, '');
    const whole = Math.floor(((shift + raw.length) * 8) / 6);
    const core = b64.slice(Math.ceil((shift * 8) / 6), whole);
    if (core.length >= MIN_LENGTH) for (const v of [core, core.replace(/\+/g, '-').replace(/\//g, '_'), core.replace(/\//g, '\\/')]) out.add(v);
  }
  return [...out].map((v) => Buffer.from(v));
}

export class EchoGuard {
  private readonly needles: Buffer[];
  private readonly longest: number;
  private held: Buffer = Buffer.alloc(0);

  constructor(secrets: Iterable<string>) {
    this.needles = [...secrets].filter((s) => s.length >= MIN_LENGTH).flatMap(forms);
    this.longest = Math.max(0, ...this.needles.map((n) => n.length));
  }

  /** Whether there is anything to look for. */
  get watching(): boolean {
    return this.needles.length > 0;
  }

  /** Whether a header block or other whole text holds a secret. */
  found(text: string): boolean {
    const b = Buffer.from(text);
    return this.needles.some((n) => b.includes(n));
  }

  /** The bytes that may go on, or undefined when a secret is in them: then nothing more may be sent. */
  push(chunk: Buffer): Buffer | undefined {
    if (!this.needles.length) return chunk;
    const all = this.held.length ? Buffer.concat([this.held, chunk]) : chunk;
    if (this.needles.some((n) => all.includes(n))) return undefined;
    let cut = all.length;
    for (let i = Math.max(0, all.length - this.longest + 1); i < all.length; i++) {
      const rest = all.length - i;
      if (this.needles.some((n) => rest < n.length && n[0] === all[i] && n.compare(all, i, all.length, 0, rest) === 0)) {
        cut = i;
        break;
      }
    }
    this.held = all.subarray(cut);
    return all.subarray(0, cut);
  }

  /** What was held at the end: it was only the start of something else. */
  flush(): Buffer {
    const rest = this.held;
    this.held = Buffer.alloc(0);
    return rest;
  }
}

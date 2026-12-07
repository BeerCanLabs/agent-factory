// GAP-304 / TSK-387, §6.3 S1: the typed client of the control plane's gatekeeper-side Buzz exchange. The ingress head (NIP-42
// AUTH, sender link lookup) and, later, the egress `buzz` route use it; neither process ever holds an nsec, they ask the
// control plane (which wraps the Keymaster's `BuzzSigner`) to sign. The token must hold `gatekeeper-ingress` or
// `gatekeeper-egress` (`buzz.sign`); anything else is refused with a 403 and this client throws.

export type NostrEventTemplate = { kind: number; created_at: number; tags: string[][]; content: string };
export type NostrEvent = NostrEventTemplate & { id: string; pubkey: string; sig: string };
export type BuzzSenderLink = { linked: boolean; actor?: string };

export type BuzzExchange = {
  /** The agent's hosted pubkey (64 hex), or undefined when it has none (a self-held agent never does). */
  pubkey(agentId: string): Promise<string | undefined>;
  /** A BIP-340 signed event for a hosted agent. The control plane only signs allowlisted Buzz event kinds (e.g. 22242, 9, 20001, 20002, 40003, 41010). */
  sign(agentId: string, event: NostrEventTemplate): Promise<NostrEvent>;
  /** Whether a sender pubkey is identity-linked (provider `buzz`). Fail closed: an error is thrown, never `linked: true`. */
  link(pubkey: string): Promise<BuzzSenderLink>;
};

export function createBuzzExchangeClient(opts: { factoryUrl: string; token?: string; fetch?: typeof fetch }): BuzzExchange {
  const base = opts.factoryUrl.replace(/\/$/, '');
  const doFetch = opts.fetch ?? fetch;
  const call = (path: string, init?: { method: 'POST'; body: unknown }) =>
    doFetch(`${base}/api/v1/gatekeeper/buzz/${path}`, {
      method: init?.method ?? 'GET',
      headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) },
      body: init ? JSON.stringify(init.body) : undefined,
    });
  return {
    async pubkey(agentId) {
      const res = await call(`pubkey/${encodeURIComponent(agentId)}`);
      if (res.status === 404) return undefined;
      if (!res.ok) throw new Error(`factory answered ${res.status}`);
      const body = (await res.json()) as { pubkey?: unknown };
      return typeof body.pubkey === 'string' && /^[0-9a-f]{64}$/.test(body.pubkey) ? body.pubkey : undefined;
    },
    async sign(agentId, event) {
      const res = await call('sign', { method: 'POST', body: { agentId, event } });
      if (!res.ok) throw new Error(`factory answered ${res.status}`);
      const signed = (await res.json()) as Partial<NostrEvent>;
      if (
        typeof signed.id !== 'string' ||
        !/^[0-9a-f]{64}$/.test(signed.id) ||
        typeof signed.pubkey !== 'string' ||
        !/^[0-9a-f]{64}$/.test(signed.pubkey) ||
        typeof signed.sig !== 'string' ||
        !/^[0-9a-f]{128}$/.test(signed.sig)
      ) {
        throw new Error('factory returned malformed signed event');
      }
      return signed as NostrEvent;
    },
    async link(pubkey) {
      const res = await call(`links/${encodeURIComponent(pubkey)}`);
      if (!res.ok) throw new Error(`factory answered ${res.status}`);
      const body = (await res.json()) as { linked?: unknown; actor?: unknown };
      return body.linked === true ? { linked: true, ...(typeof body.actor === 'string' ? { actor: body.actor } : {}) } : { linked: false };
    },
  };
}

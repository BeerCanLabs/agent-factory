// GAP-304 / TSK-386, DESIGN_AUTHORITY.md §6.3 S1, §6.11 K1: hosted Buzz keys. A Factory cartridge that takes part in Buzz
// (a Nostr group chat) is a *hosted* participant: the factory generates its keypair here, the `nsec` is written only to
// the secret store (Secrets Manager) and never leaves this module, and events are signed (BIP-340) on the agent's behalf.
// A *self-held* participant (AGY, Grok, Claude, ...) keeps its own `nsec`; only its npub is linked (identity links) and
// this module is never involved. Both resolve identically: the link is `provider: 'buzz'`, id = pubkey.
//
// Enforcement (S1 exchange-route pattern, as for `egress.keymaster.checkout`): every method takes the verified `Principal`
// the Gatekeeper's authentication produced, and refuses unless it holds the `gatekeeper-ingress` or `gatekeeper-egress`
// role. A cartridge holds only a run token, which is not a Principal and carries no such role; an admin or operator does
// not hold these service roles either. The `nsec` is never returned, logged or ledgered: only pubkeys and event ids are.
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { bech32 } from '@scure/base';
import type { Principal } from '@beercanlabs/factory-auth';
import type { LedgerStore } from '@beercanlabs/factory-ledger';
import { payloadHash } from '@beercanlabs/factory-ledger';
import { writableProvider, type SecretProvider } from '@beercanlabs/factory-secrets-bind';

/** The only roles that may use the signing helper. */
export const BUZZ_SIGNER_ROLES = ['gatekeeper-ingress', 'gatekeeper-egress'] as const;

export class BuzzSignerDenied extends Error {
  readonly status = 403;
  constructor() {
    super('only gatekeeper-ingress or gatekeeper-egress may use the Buzz signer');
    this.name = 'BuzzSignerDenied';
  }
}

export type NostrEventTemplate = { kind: number; created_at: number; tags: string[][]; content: string };
export type NostrEvent = NostrEventTemplate & { id: string; pubkey: string; sig: string };
export type BuzzPubkey = { pubkey: string; npub: string };

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** The secret that holds an agent's nsec, e.g. `BUZZ_NSEC_ECHO_1`. Never a cartridge-declared name (S1). */
export const buzzSecretName = (agentId: string): string => `BUZZ_NSEC_${agentId.toUpperCase().replace(/-/g, '_')}`;

const encodeKey = (hrp: 'nsec' | 'npub', bytes: Uint8Array) => bech32.encode(hrp, bech32.toWords(bytes), 1000);

export type BuzzSignerOptions = { providers: SecretProvider[]; ledger?: LedgerStore };

export class BuzzSigner {
  constructor(private readonly opts: BuzzSignerOptions) {}

  private guard(caller: Principal | undefined): asserts caller is Principal {
    const roles = caller?.roles ?? [];
    if (!BUZZ_SIGNER_ROLES.some((r) => roles.includes(r))) throw new BuzzSignerDenied();
  }

  private async secretKey(agentId: string): Promise<Uint8Array | undefined> {
    if (!AGENT_ID.test(agentId)) throw new Error('invalid agent id');
    const name = buzzSecretName(agentId);
    for (const p of this.opts.providers) {
      const v = await p.get(name).catch(() => undefined);
      if (!v) continue;
      const { prefix, words } = bech32.decode(v as `nsec1${string}`, 1000);
      if (prefix !== 'nsec') throw new Error('stored Buzz key is malformed');
      return Uint8Array.from(bech32.fromWords(words));
    }
    return undefined;
  }

  private async record(action: string, caller: Principal, agentId: string, detail: Record<string, unknown>) {
    await this.opts.ledger?.append({
      timestamp: new Date().toISOString(),
      agentId,
      type: 'action',
      action,
      actor: caller.actor,
      payloadSha256: payloadHash(detail),
    });
  }

  /** Generates and stores a hosted keypair for an agent, once. Returns only the public half. Idempotent. */
  async provisionHosted(caller: Principal, agentId: string): Promise<BuzzPubkey & { created: boolean }> {
    this.guard(caller);
    const existing = await this.getBuzzPubkey(caller, agentId);
    if (existing) return { ...existing, created: false };
    const store = writableProvider(this.opts.providers);
    if (!store) throw new Error('no writable secret store for Buzz keys');
    const sk = schnorr.utils.randomSecretKey();
    await store.put(buzzSecretName(agentId), encodeKey('nsec', sk));
    const pub = schnorr.getPublicKey(sk);
    const out = { pubkey: bytesToHex(pub), npub: encodeKey('npub', pub) };
    await this.record('BUZZ_KEY_PROVISIONED', caller, agentId, { agentId, pubkey: out.pubkey });
    return { ...out, created: true };
  }

  /** `get_buzz_pubkey`: the agent's hosted pubkey, or undefined when it has none (a self-held agent never does). */
  async getBuzzPubkey(caller: Principal, agentId: string): Promise<BuzzPubkey | undefined> {
    this.guard(caller);
    const sk = await this.secretKey(agentId);
    if (!sk) return undefined;
    const pub = schnorr.getPublicKey(sk);
    return { pubkey: bytesToHex(pub), npub: encodeKey('npub', pub) };
  }

  /** `sign_nostr_event`: a BIP-340 signed NIP-01 event for the agent. The caller supplies the template, never the key. */
  async signNostrEvent(caller: Principal, agentId: string, template: NostrEventTemplate): Promise<NostrEvent> {
    this.guard(caller);
    const sk = await this.secretKey(agentId);
    if (!sk) throw new Error('agent has no hosted Buzz key');
    const { kind, created_at, tags, content } = template;
    if (!Number.isInteger(kind) || !Number.isInteger(created_at) || !Array.isArray(tags) || typeof content !== 'string') {
      throw new Error('invalid nostr event template');
    }
    const pubkey = bytesToHex(schnorr.getPublicKey(sk));
    const id = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([0, pubkey, created_at, kind, tags, content]))));
    const sig = bytesToHex(schnorr.sign(Buffer.from(id, 'hex'), sk));
    // Ledger: the event id and pubkey only, never the content (no prompt bodies) or any key.
    await this.record('BUZZ_EVENT_SIGNED', caller, agentId, { agentId, id, pubkey });
    return { id, pubkey, sig, kind, created_at, tags, content };
  }
}

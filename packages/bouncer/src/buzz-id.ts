// GAP-304 / TSK-386: a Buzz participant is a Nostr pubkey (BIP-340 x-only, 32 bytes). Every participant, hosted
// Factory cartridge or self-held external agent (AGY, Grok, Claude, ...), is just a pubkey; nothing here knows a vendor.
// The canonical form is 64 lowercase hex characters. NIP-19 `npub1...` input is decoded to it, so one key is one link.
import { bech32 } from '@scure/base';

const HEX64 = /^[0-9a-f]{64}$/i;

/** Canonical lowercase hex of an `npub1...` (NIP-19) or 64-hex pubkey, or undefined when it is neither. */
export function normalizeBuzzPubkey(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const s = input.trim();
  if (HEX64.test(s)) return s.toLowerCase();
  if (!/^npub1/i.test(s) || s !== s.toLowerCase() && s !== s.toUpperCase()) return undefined;
  try {
    const { prefix, words } = bech32.decodeUnsafe(s.toLowerCase(), 1000) ?? {};
    if (prefix !== 'npub' || !words) return undefined;
    const bytes = bech32.fromWords(words);
    return bytes.length === 32 ? Buffer.from(bytes).toString('hex') : undefined;
  } catch {
    return undefined;
  }
}

/** The NIP-19 `npub1...` of a 64-hex pubkey. */
export function buzzNpub(hex: string): string {
  if (!HEX64.test(hex)) throw new Error('pubkey must be 64 hex characters');
  return bech32.encode('npub', bech32.toWords(Buffer.from(hex, 'hex')), 1000);
}

/** True for a NIP-19 private key (`nsec1...`): never accepted as an identity id (S1). */
export const looksLikeNsec = (input: unknown): boolean => typeof input === 'string' && /^nsec1/i.test(input.trim());

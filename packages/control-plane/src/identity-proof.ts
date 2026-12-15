// E6-S1: channel proof flows. Before a person may link a channel identity to their own principal, the channel must have a
// way to prove the person controls it. The web console proves it with the signed-in session. Discord, Slack, Teams,
// GitHub, Buzz and the CLI have no proof flow yet, so self-service linking of them is refused (403
// channel_proof_unavailable). Nothing here grants authority; the Bouncer still decides what a linked person may do.
import { PROVIDERS, type IdentityProvider } from '@beercanlabs/factory-bouncer';

export type ProofFlow = 'session';

/** One entry per provider. `null` means no proof flow exists, so the channel cannot be linked by the person. */
export const CHANNEL_PROOF_FLOWS: Readonly<Record<IdentityProvider, ProofFlow | null>> = {
  webui: 'session',
  discord: null,
  slack: null,
  teams: null,
  github: null,
  buzz: null,
  cli: null,
};

// Fail at load if a provider is added without a decision about its proof flow.
for (const p of PROVIDERS) {
  if (!(p in CHANNEL_PROOF_FLOWS)) throw new Error(`channel ${p} has no proof-flow registry entry`);
}

export interface ChannelProofRequest {
  channel: IdentityProvider;
  /** The principal the person asks to link the channel to. */
  subject: string;
  /** The channel identity being claimed. For webui it is the person's own principal. */
  externalId: string;
  /** The verified signed-in session, if any. */
  session?: { actor: string };
}

export type ChannelProofResult =
  | { ok: true; flow: ProofFlow }
  | { ok: false; status: 403; error: 'channel_proof_unavailable' | 'channel_proof_mismatch' | 'session_required'; message: string };

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function proveChannel(req: ChannelProofRequest): ChannelProofResult {
  const flow = CHANNEL_PROOF_FLOWS[req.channel] ?? null;
  if (!flow) {
    return { ok: false, status: 403, error: 'channel_proof_unavailable', message: `there is no way yet to prove you own a ${req.channel} identity; ask an admin to link it` };
  }
  if (!req.session?.actor) {
    return { ok: false, status: 403, error: 'session_required', message: 'sign in to link this channel' };
  }
  if (!same(req.session.actor, req.subject) || !same(req.session.actor, req.externalId)) {
    return { ok: false, status: 403, error: 'channel_proof_mismatch', message: 'a channel can be linked only to the signed-in person' };
  }
  return { ok: true, flow };
}

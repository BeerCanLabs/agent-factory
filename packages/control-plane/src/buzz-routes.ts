/**
 * GAP-304 / TSK-387, DESIGN_AUTHORITY.md §6.3 S1, §6.11 K1: the gatekeeper-side exchange for Buzz (Nostr group chat).
 * A hosted agent's `nsec` lives only in the Keymaster's secret store; the Gatekeeper never holds it. Instead the ingress
 * (NIP-42 AUTH) and, later, the egress (publishing) ask the control plane, which wraps `BuzzSigner`, to sign for an agent.
 *
 *   GET  /api/v1/gatekeeper/buzz/pubkey/:agentId   the agent's hosted pubkey (404 `no_hosted_key` for a self-held agent)
 *   POST /api/v1/gatekeeper/buzz/sign              `{ agentId, event: { kind, created_at, tags, content } }`: a signed event
 *   GET  /api/v1/gatekeeper/buzz/links/:pubkey     `{ linked, actor? }`: is this sender's pubkey identity-linked (provider `buzz`)
 *   POST /api/v1/agents/:id/buzz/provision         admin only: generate the agent's hosted key and link its pubkey
 *
 * The first three need `buzz.sign`, held only by `gatekeeper-ingress` and `gatekeeper-egress`: a cartridge run token is
 * not a principal, and an admin or operator does not hold those roles, so each gets 403. The ledger records the event id
 * and pubkey only (never content or a key). Provisioning is an admin action; the control plane, which hosts the Keymaster,
 * calls the signer as itself after the admin privilege check, so no service role is needed to mint a key.
 */
import type http from 'node:http';
import type { Principal } from '@beercanlabs/factory-auth';
import { normalizeBuzzPubkey, parseActor } from '@beercanlabs/factory-bouncer';
import { BUZZ_SIGNER_ROLES, BuzzSigner, BuzzSignerDenied } from '@beercanlabs/factory-keymaster';
import { payloadHash } from '@beercanlabs/factory-ledger';
import { json, readJson, requirePrivilege, type FactoryState } from './app.js';

/**
 * The event kinds the exchange will sign: NIP-01 profile metadata (0, strictly name/display_name/about),
 * NIP-42 AUTH (22242), NIP-29 chat message (9), Buzz presence (20001), Buzz typing indicator (20002),
 * NIP-29 join request (9021), NIP-98 HTTP auth (27235, strictly scoped to POST /api/invites/claim),
 * Buzz stream/status message edit (40003), and Buzz 1:1 DM open/resolve (41010). Never an arbitrary kind.
 */
export const BUZZ_SIGNABLE_KINDS: readonly number[] = [0, 22242, 9, 20001, 20002, 9021, 27235, 40003, 41010];
const ALLOWED_PROFILE_KEYS = new Set(['name', 'display_name', 'about']);
const GROUP_ID = /^[\w.'-]{1,128}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_EDIT_CONTENT = 4096;
const MAX_TAGS = 64;
const MAX_CONTENT = 64 * 1024;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const PUBKEY = /^\/api\/v1\/gatekeeper\/buzz\/pubkey\/([^/]+)$/;
const LINKS = /^\/api\/v1\/gatekeeper\/buzz\/links\/([^/]+)$/;
const SIGN = '/api/v1/gatekeeper/buzz/sign';
const PROVISION = /^\/api\/v1\/agents\/([^/]+)\/buzz\/provision$/;

const signers = new WeakMap<FactoryState, BuzzSigner>();
export function getBuzzSigner(state: FactoryState): BuzzSigner {
  let s = signers.get(state);
  if (!s) {
    s = new BuzzSigner({ providers: state.providers, ledger: state.ledger });
    signers.set(state, s);
  }
  return s;
}

/** The control plane as the Keymaster's host: used only after an admin passed `buzz.provision`. */
const HOST: Principal = { actor: 'service:control-plane', roles: [BUZZ_SIGNER_ROLES[0]] };

const validTemplate = (e: unknown): e is { kind: number; created_at: number; tags: string[][]; content: string } => {
  if (!e || typeof e !== 'object') return false;
  const t = e as Record<string, unknown>;
  if (
    !Number.isInteger(t.kind) ||
    !BUZZ_SIGNABLE_KINDS.includes(t.kind as number) ||
    !Number.isInteger(t.created_at) ||
    typeof t.content !== 'string' ||
    t.content.length > MAX_CONTENT ||
    !Array.isArray(t.tags) ||
    t.tags.length > MAX_TAGS ||
    !t.tags.every((tag) => Array.isArray(tag) && tag.length <= 8 && tag.every((v) => typeof v === 'string' && v.length <= 1024))
  ) {
    return false;
  }
  if (t.kind === 0) {
    if ((t.tags as string[][]).length !== 0) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(t.content as string);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const obj = parsed as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (
      keys.length === 0 ||
      keys.length > 3 ||
      !keys.every((k) => ALLOWED_PROFILE_KEYS.has(k) && typeof obj[k] === 'string' && (obj[k] as string).length <= 256)
    ) {
      return false;
    }
    if (typeof obj.name !== 'string' || obj.name.trim().length === 0) return false;
  }
  if (t.kind === 20002) {
    if (t.content !== '') return false;
    const tags = t.tags as string[][];
    if (tags.length < 1 || tags.length > 3) return false;
    const hTags = tags.filter((tag) => tag[0] === 'h');
    const eTags = tags.filter((tag) => tag[0] === 'e');
    if (hTags.length !== 1 || hTags.length + eTags.length !== tags.length) return false;
    if (typeof hTags[0][1] !== 'string' || !GROUP_ID.test(hTags[0][1])) return false;
    if (eTags.length > 2 || !eTags.every((tag) => typeof tag[1] === 'string' && HEX64.test(tag[1]))) return false;
  }
  if (t.kind === 40003) {
    if ((t.content as string).trim().length === 0 || (t.content as string).length > MAX_EDIT_CONTENT) return false;
    const tags = t.tags as string[][];
    if (tags.length < 2 || tags.length > 3) return false;
    const hTags = tags.filter((tag) => tag[0] === 'h');
    const eTags = tags.filter((tag) => tag[0] === 'e');
    const a2aTags = tags.filter((tag) => tag[0] === 'a2a');
    if (hTags.length !== 1 || eTags.length !== 1 || hTags.length + eTags.length + a2aTags.length !== tags.length) return false;
    if (typeof hTags[0][1] !== 'string' || !GROUP_ID.test(hTags[0][1])) return false;
    if (eTags[0].length !== 2 || typeof eTags[0][1] !== 'string' || !HEX64.test(eTags[0][1])) return false;
    if (
      a2aTags.length > 0 &&
      (a2aTags[0].length !== 5 ||
        a2aTags[0][1] !== 'v1' ||
        a2aTags[0][2] !== 'system-notice' ||
        a2aTags[0][3] !== '0' ||
        a2aTags[0][4] !== 'status')
    ) {
      return false;
    }
  }
  if (t.kind === 41010) {
    if (t.content !== '') return false;
    const tags = t.tags as string[][];
    const pTags = tags.filter((tag) => tag[0] === 'p');
    const clientTags = tags.filter((tag) => tag[0] === 'client');
    if (pTags.length !== 1 || clientTags.length > 1 || pTags.length + clientTags.length !== tags.length) return false;
    if (pTags[0].length !== 2 || typeof pTags[0][1] !== 'string' || !HEX64.test(pTags[0][1])) return false;
    if (clientTags.length === 1 && (clientTags[0].length !== 2 || typeof clientTags[0][1] !== 'string' || clientTags[0][1].trim().length === 0)) {
      return false;
    }
  }
  if (t.kind === 27235) {
    if (t.content !== '') return false;
    const tags = t.tags as string[][];
    const methodTags = tags.filter((tag) => tag[0] === 'method');
    const urlTags = tags.filter((tag) => tag[0] === 'u');
    if (methodTags.length !== 1 || methodTags[0][1] !== 'POST') return false;
    if (urlTags.length !== 1) return false;
    try {
      const parsed = new URL(urlTags[0][1]);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      if (parsed.pathname !== '/api/invites/claim' || parsed.search !== '' || parsed.hash !== '') return false;
    } catch {
      return false;
    }
  }
  return true;
};

function safeDecodeParam(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

/** Handles the Buzz exchange and provisioning routes. Returns false for any other path or method. */
export async function handleBuzz(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const pub = path.match(PUBKEY);
  const links = path.match(LINKS);
  const prov = path.match(PROVISION);
  const isSign = path === SIGN && req.method === 'POST';
  if (!((pub || links) && req.method === 'GET') && !isSign && !(prov && req.method === 'POST')) return false;

  if (prov) {
    const admin = await requirePrivilege(req, res, state, 'buzz.provision');
    if (!admin) return true;
    const agentId = safeDecodeParam(prov[1]);
    if (!agentId || !AGENT_ID.test(agentId) || !state.agents.get(agentId)) return json(res, 404, { error: 'unknown_agent' }), true;
    const store = state.identityLinks;
    if (!store) return json(res, 503, { error: 'identity_links_unavailable' }), true;
    const actor = parseActor(`agent:${agentId}`);
    if (!actor) return json(res, 400, { error: 'invalid_agent_id' }), true;
    const key = await getBuzzSigner(state).provisionHosted({ actor: admin.actor, roles: [BUZZ_SIGNER_ROLES[0]] }, agentId);
    const existingLink = store.resolveLink('buzz', key.pubkey);
    if (existingLink && existingLink.actor !== actor) return json(res, 409, { error: 'buzz_identity_conflict', message: 'this pubkey is already linked to another principal' }), true;
    const roles = existingLink ? existingLink.roles : (['operator'] as const);
    const { changed } = store.link('buzz', key.pubkey, actor, admin.actor, { name: agentId, ...(roles ? { roles: [...roles] } : {}) });
    if (changed) {
      await state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId,
        type: 'action',
        action: 'IDENTITY_LINKED',
        actor: admin.actor,
        payloadSha256: payloadHash({ provider: 'buzz', id: key.pubkey, actor, name: agentId }),
      });
    }
    return json(res, 200, { agentId, pubkey: key.pubkey, npub: key.npub, created: key.created, linked: true, actor }), true;
  }

  const caller = await requirePrivilege(req, res, state, 'buzz.sign');
  if (!caller) return true;
  const signer = getBuzzSigner(state);
  try {
    if (pub) {
      const agentId = safeDecodeParam(pub[1]);
      if (!agentId || !AGENT_ID.test(agentId)) return json(res, 400, { error: 'invalid_agent_id' }), true;
      const k = await signer.getBuzzPubkey(caller, agentId);
      if (!k) return json(res, 404, { error: 'no_hosted_key' }), true;
      return json(res, 200, { agentId, pubkey: k.pubkey, npub: k.npub }), true;
    }
    if (links) {
      const rawPubkey = safeDecodeParam(links[1]);
      const hex = rawPubkey ? normalizeBuzzPubkey(rawPubkey) : undefined;
      if (!hex) return json(res, 400, { error: 'invalid_buzz_pubkey' }), true;
      const link = state.identityLinks?.resolveLink('buzz', hex);
      return json(res, 200, link ? { linked: true, actor: link.actor } : { linked: false }), true;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch {
      return json(res, 400, { error: 'invalid_json' }), true;
    }
    const agentId = body.agentId;
    if (typeof agentId !== 'string' || !AGENT_ID.test(agentId)) return json(res, 400, { error: 'invalid_agent_id' }), true;
    if (!validTemplate(body.event)) return json(res, 400, { error: 'invalid_event', message: `event must be a kind ${BUZZ_SIGNABLE_KINDS.join(' or ')} template` }), true;
    if (!(await signer.getBuzzPubkey(caller, agentId))) return json(res, 404, { error: 'no_hosted_key' }), true;
    return json(res, 200, await signer.signNostrEvent(caller, agentId, body.event)), true;
  } catch (err) {
    if (err instanceof BuzzSignerDenied) return json(res, 403, { error: 'forbidden' }), true;
    console.error(`[control-plane] buzz exchange failed: ${err instanceof Error ? err.message : String(err)}`);
    return json(res, 500, { error: 'buzz_signer_error' }), true;
  }
}

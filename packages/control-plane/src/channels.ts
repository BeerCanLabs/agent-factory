// CH-API (#1257): the chat channels an admin sets up for the factory. A new factory has none, and an agent engages people
// only through a channel set up here. An admin cannot link a slack or discord id (identity-links.ts) until a channel of that
// kind exists: the link route refuses with no_channel. A link is tied to the channel it was made through.
//
//   GET    /api/v1/channels            the channels, without any secret (identity.links.read)
//   POST   /api/v1/channels            { kind: slack|discord, displayName, credentialRef }: add (identity.links.set; ledgered)
//   DELETE /api/v1/channels/:id        remove (identity.links.set; ledgered). Links made through it stay, each shown as channel removed
//   POST   /api/v1/channels/:id/test   a harmless read with the stored credential (identity.links.set; ledgered)
//
// `credentialRef` names a secret already in the credential store. The value is read only to test the channel, is never
// returned, logged or ledgered, and the ledger carries a hash of the change, not the reference's value.
import type http from 'node:http';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { payloadHash } from '@beercanlabs/factory-ledger';
import { requirePrivilege, json, readJson, type FactoryState } from './app.js';
import { readSecret } from './app-setup-providers.js';

export const CHANNEL_KINDS = ['slack', 'discord'] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

export type Channel = { id: string; kind: ChannelKind; displayName: string; credentialRef: string; addedBy: string; addedAt: string };

const CREDENTIAL_REF = /^[A-Za-z][A-Za-z0-9_]{1,127}$/;
/** The most a connectivity test waits for the chat host before it reports the channel unreachable. */
const TEST_TIMEOUT_MS = 8000;
const ONE = /^\/api\/v1\/channels\/([a-z0-9-]{1,80})(\/test)?$/;

/**
 * A credential is tagged for a channel kind by its name: one of its underscore-separated words is the kind (SLACK_BOT_TOKEN,
 * OPS_DISCORD_BOT_TOKEN) and it names no other kind. Any other stored credential (a GitHub or model key) is refused, so a
 * channel can never make the factory send it to a chat host.
 */
export function credentialFitsKind(name: string, kind: ChannelKind): boolean {
  const words = name.toUpperCase().split('_');
  return words.includes(kind.toUpperCase()) && !CHANNEL_KINDS.some((k) => k !== kind && words.includes(k.toUpperCase()));
}
const wrongKindMessage = (kind: string) => `that credential is not a ${kind} credential; name one with ${kind.toUpperCase()} as a word in its name (for example ${kind.toUpperCase()}_BOT_TOKEN)`;

/** One channel instance: a channel added again under a removed one's name is a new channel. */
const channelKey = (c: Channel) => `${c.id}@${c.addedAt}`;

/** The channels, in memory and (when given a file) on disk. `removedIds` remembers channel instances that were removed, and
 * `linkedVia` which channel instance each chat link (`provider/id`) was made through. */
export class ChannelStore {
  private readonly items = new Map<string, Channel>();
  private readonly removed = new Set<string>();
  private readonly linkedVia = new Map<string, string>();

  constructor(private readonly file?: string) {
    if (!file) return;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as { channels?: Channel[]; removedIds?: string[]; linkedVia?: Record<string, string> };
      for (const c of data.channels ?? []) this.items.set(c.id, c);
      for (const k of data.removedIds ?? []) this.removed.add(k);
      for (const [k, v] of Object.entries(data.linkedVia ?? {})) this.linkedVia.set(k, v);
    } catch (err) {
      // Fail loudly: ignoring a corrupt file would let the next save overwrite the removed-channel history and the link map.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('the channel file is unreadable or corrupt; repair or move it aside before starting', { cause: err });
    }
  }

  list(): Channel[] {
    return [...this.items.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
  get(id: string): Channel | undefined {
    return this.items.get(id);
  }
  add(c: Channel): void {
    this.items.set(c.id, c);
    this.save();
  }
  remove(id: string): Channel | undefined {
    const c = this.items.get(id);
    if (!c) return undefined;
    this.items.delete(id);
    this.removed.add(channelKey(c));
    this.save();
    return c;
  }
  /** The channels of one kind. */
  ofKind(kind: string): Channel[] {
    return this.list().filter((c) => c.kind === kind);
  }
  /** Records the channel a chat link was made through (a re-link through another channel replaces it). */
  recordLink(provider: string, id: string, channel: Channel): void {
    const key = channelKey(channel);
    if (this.linkedVia.get(`${provider}/${id}`) === key) return;
    this.linkedVia.set(`${provider}/${id}`, key);
    this.save();
  }
  /** True when a channel was recorded for this link. */
  hasLinkRecord(provider: string, id: string): boolean {
    return this.linkedVia.has(`${provider}/${id}`);
  }
  forgetLink(provider: string, id: string): void {
    if (this.linkedVia.delete(`${provider}/${id}`)) this.save();
  }
  /** True when this link was made through a channel that has since been removed. Another channel of the same kind does not clear it. */
  linkChannelRemoved(provider: string, id: string): boolean {
    const via = this.linkedVia.get(`${provider}/${id}`);
    return via !== undefined && this.removed.has(via);
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ channels: this.list(), removedIds: [...this.removed], linkedVia: Object.fromEntries(this.linkedVia) }), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

/** The store, created empty on first use so a factory that never sets one up has none. */
export function channelStore(state: FactoryState): ChannelStore {
  return (state.channels ??= new ChannelStore());
}

/** The identity link list marks a link whose channel was removed; a link of a kind that never had a channel is untouched. */
export function channelRemovedFor(state: FactoryState, provider: string, id: string): boolean {
  return state.channels?.linkChannelRemoved(provider, id) ?? false;
}

/** The channel a slack or discord link goes through: the named one, or the only one of its kind. An error reply when there is none. */
export function channelForLink(state: FactoryState, provider: string, named: unknown): { channel?: Channel; status?: number; body?: Record<string, unknown> } {
  if (!(CHANNEL_KINDS as readonly string[]).includes(provider)) return {};
  const ofKind = channelStore(state).ofKind(provider);
  if (ofKind.length === 0) return { status: 409, body: { error: 'no_channel', message: `no ${provider} channel is set up; add one before linking ${provider} ids` } };
  if (typeof named === 'string' && named) {
    const hit = ofKind.find((c) => c.id === named);
    return hit ? { channel: hit } : { status: 400, body: { error: 'unknown_channel', message: `no ${provider} channel has that id` } };
  }
  if (ofKind.length > 1) return { status: 400, body: { error: 'channel_required', message: `more than one ${provider} channel exists; name one with channel` } };
  return { channel: ofKind[0] };
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);

type TestResult = { ok: boolean; detail: string };

/** Slack `auth.test` or Discord `users/@me`: both read who the token is, and post nothing. */
async function reach(state: FactoryState, channel: Channel, token: string): Promise<TestResult> {
  const signal = AbortSignal.timeout(state.channelTestTimeoutMs ?? TEST_TIMEOUT_MS);
  try {
    if (channel.kind === 'slack') {
      const base = (state.slackApiBase ?? 'https://slack.com/api').replace(/\/$/, '');
      const r = await fetch(`${base}/auth.test`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, signal });
      if (!r.ok) return { ok: false, detail: `Slack answered HTTP ${r.status}` };
      const body = (await r.json()) as { ok?: boolean; error?: string };
      return body.ok ? { ok: true, detail: 'Slack accepted the token' } : { ok: false, detail: `Slack refused the token (${String(body.error ?? 'unknown').slice(0, 40)})` };
    }
    const base = (state.discordApiBase ?? 'https://discord.com/api/v10').replace(/\/$/, '');
    const r = await fetch(`${base}/users/@me`, { headers: { authorization: `Bot ${token}` }, signal });
    if (r.status === 401) return { ok: false, detail: 'Discord did not accept the token' };
    return r.ok ? { ok: true, detail: 'Discord accepted the token' } : { ok: false, detail: `Discord answered HTTP ${r.status}` };
  } catch {
    return { ok: false, detail: `${channel.kind} could not be reached` };
  }
}

/** Handles the channel routes. Returns false for any other path or method. */
export async function handleChannels(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const one = path.match(ONE);
  const collection = path === '/api/v1/channels';
  if (!collection && !one) return false;
  const ledger = (action: 'CHANNEL_ADDED' | 'CHANNEL_REMOVED' | 'CHANNEL_TESTED', actor: string, details: Record<string, unknown>) =>
    state.ledger.append({ timestamp: new Date().toISOString(), agentId: 'factory', type: 'action', action, actor, payloadSha256: payloadHash(details) });
  const view = (c: Channel) => ({ id: c.id, kind: c.kind, displayName: c.displayName, credentialRef: c.credentialRef, addedBy: c.addedBy, addedAt: c.addedAt });

  if (collection && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'identity.links.read'))) return true;
    json(res, 200, { channels: channelStore(state).list().map(view) });
    return true;
  }
  if (collection && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'identity.links.set');
    if (!principal) return true;
    const b = await readJson(req);
    if (!CHANNEL_KINDS.includes(b.kind as ChannelKind)) return json(res, 400, { error: 'invalid_kind', message: 'kind must be slack or discord' }), true;
    const displayName = typeof b.displayName === 'string' ? b.displayName.trim() : '';
    if (!displayName || displayName.length > 64 || !slug(displayName)) return json(res, 400, { error: 'invalid_display_name', message: 'displayName must be 1 to 64 characters with a letter or digit' }), true;
    if (typeof b.credentialRef !== 'string' || !CREDENTIAL_REF.test(b.credentialRef)) {
      return json(res, 400, { error: 'invalid_credential_ref', message: 'credentialRef is the name of a stored credential (letters, digits, underscore), never the secret itself' }), true;
    }
    const kind = b.kind as ChannelKind;
    if (!credentialFitsKind(b.credentialRef, kind)) return json(res, 400, { error: 'credential_wrong_kind', message: wrongKindMessage(kind) }), true;
    const value = await readSecret(state, b.credentialRef);
    if (!value) return json(res, 400, { error: 'credential_not_found', message: 'no stored credential has that name; store it first' }), true;
    state.secretValues.add(value);
    const store = channelStore(state);
    const id = `${kind}-${slug(displayName)}`;
    if (store.get(id)) return json(res, 409, { error: 'channel_exists', message: `a ${kind} channel named ${displayName} already exists` }), true;
    const channel: Channel = { id, kind, displayName, credentialRef: b.credentialRef, addedBy: principal.actor, addedAt: new Date().toISOString() };
    // Ledger first: if the append throws, no channel exists without a record.
    ledger('CHANNEL_ADDED', principal.actor, { id, kind, displayName, credentialRef: channel.credentialRef });
    store.add(channel);
    json(res, 201, view(channel));
    return true;
  }
  if (!one) return false;
  const id = one[1];
  if (!one[2] && req.method === 'DELETE') {
    const principal = await requirePrivilege(req, res, state, 'identity.links.set');
    if (!principal) return true;
    const existing = channelStore(state).get(id);
    if (!existing) return json(res, 404, { error: 'not_found' }), true;
    ledger('CHANNEL_REMOVED', principal.actor, { id, kind: existing.kind });
    channelStore(state).remove(id);
    json(res, 200, { ok: true });
    return true;
  }
  if (one[2] && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'identity.links.set');
    if (!principal) return true;
    const channel = channelStore(state).get(id);
    if (!channel) return json(res, 404, { error: 'not_found' }), true;
    let result: TestResult;
    // The wrong kind is refused before the secret is read, so it is never sent to a chat host.
    const token = credentialFitsKind(channel.credentialRef, channel.kind) ? await readSecret(state, channel.credentialRef) : undefined;
    if (!credentialFitsKind(channel.credentialRef, channel.kind)) result = { ok: false, detail: wrongKindMessage(channel.kind) };
    else if (!token) result = { ok: false, detail: 'the stored credential is missing' };
    else {
      state.secretValues.add(token);
      result = await reach(state, channel, token);
    }
    ledger('CHANNEL_TESTED', principal.actor, { id, kind: channel.kind, ok: result.ok });
    json(res, 200, { id, ok: result.ok, detail: result.detail });
    return true;
  }
  return false;
}

/** A store holding one slack and one discord channel, for tests that link chat ids and are not about channels. */
export function seededChannels(): ChannelStore {
  const store = new ChannelStore();
  for (const kind of CHANNEL_KINDS) store.add({ id: `${kind}-test`, kind, displayName: 'Test', credentialRef: 'TEST_TOKEN', addedBy: 'test', addedAt: '2026-01-01T00:00:00.000Z' });
  return store;
}

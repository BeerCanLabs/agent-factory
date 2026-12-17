// CH-API (#1257): the chat channels an admin sets up for the factory. A new factory has none, and an agent engages people
// only through a channel set up here. People cannot link their chat ids (identity-links.ts) until their channel exists.
//
//   GET    /api/v1/channels            the channels, without any secret (identity.links.read)
//   POST   /api/v1/channels            { kind: slack|discord, displayName, credentialRef }: add (identity.links.set; ledgered)
//   DELETE /api/v1/channels/:id        remove (identity.links.set; ledgered). Links made through it stay, shown as channel removed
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

/** The channels, in memory and (when given a file) on disk. `removedKinds` remembers kinds that once had a channel. */
export class ChannelStore {
  private readonly items = new Map<string, Channel>();
  private readonly removed = new Set<ChannelKind>();

  constructor(private readonly file?: string) {
    if (!file) return;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as { channels?: Channel[]; removedKinds?: ChannelKind[] };
      for (const c of data.channels ?? []) this.items.set(c.id, c);
      for (const k of data.removedKinds ?? []) this.removed.add(k);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[channels] the channel file was unreadable and is ignored');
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
    this.removed.add(c.kind);
    this.save();
    return c;
  }
  /** True when a channel of this kind was set up and every one of them has since been removed. */
  channelRemoved(kind: string): boolean {
    return this.removed.has(kind as ChannelKind) && ![...this.items.values()].some((c) => c.kind === kind);
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ channels: this.list(), removedKinds: [...this.removed] }), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

/** The store, created empty on first use so a factory that never sets one up has none. */
export function channelStore(state: FactoryState): ChannelStore {
  return (state.channels ??= new ChannelStore());
}

/** The identity link list marks a link whose channel was removed; a link of a kind that never had a channel is untouched. */
export function channelRemovedFor(state: FactoryState, provider: string): boolean {
  return state.channels?.channelRemoved(provider) ?? false;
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
    const value = await readSecret(state, b.credentialRef);
    if (!value) return json(res, 400, { error: 'credential_not_found', message: 'no stored credential has that name; store it first' }), true;
    state.secretValues.add(value);
    const store = channelStore(state);
    const id = `${kind}-${slug(displayName)}`;
    if (store.get(id)) return json(res, 409, { error: 'channel_exists', message: `a ${kind} channel named ${displayName} already exists` }), true;
    const channel: Channel = { id, kind, displayName, credentialRef: b.credentialRef, addedBy: principal.actor, addedAt: new Date().toISOString() };
    store.add(channel);
    ledger('CHANNEL_ADDED', principal.actor, { id, kind, displayName, credentialRef: channel.credentialRef });
    json(res, 201, view(channel));
    return true;
  }
  if (!one) return false;
  const id = one[1];
  if (!one[2] && req.method === 'DELETE') {
    const principal = await requirePrivilege(req, res, state, 'identity.links.set');
    if (!principal) return true;
    const removed = channelStore(state).remove(id);
    if (!removed) return json(res, 404, { error: 'not_found' }), true;
    ledger('CHANNEL_REMOVED', principal.actor, { id, kind: removed.kind });
    json(res, 200, { ok: true });
    return true;
  }
  if (one[2] && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'identity.links.set');
    if (!principal) return true;
    const channel = channelStore(state).get(id);
    if (!channel) return json(res, 404, { error: 'not_found' }), true;
    const token = await readSecret(state, channel.credentialRef);
    let result: TestResult;
    if (!token) result = { ok: false, detail: 'the stored credential is missing' };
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

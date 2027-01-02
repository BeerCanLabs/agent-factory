/**
 * §6.20 AS1 to AS3 and AS5 (GAP-423, TSK-514; GAP-429, TSK-524): add-on services. An admin installs a product's web service through the factory
 * API; the Property Manager's add-on host runs it, and the console reaches it at `/<name>`. A record is kept per
 * add-on under the registry directory, so the factory brings every add-on back after a restart.
 */
import type http from 'node:http';
import { StateDir } from '@beercanlabs/factory-ledger';
import { addonNameIssue, addonOAuthClientId, validateAddon, type AddonRecord } from '@beercanlabs/factory-contract';
import type { AddonHost } from '@beercanlabs/factory-property-manager';
import { json, readJson, requestApiKey, requirePrivilege, type FactoryState } from './app.js';
import { requestAccessJwt } from './auth-method.js';
import { applyFamilyRevocation, isValidRedirectUri } from './mcp-oauth.js';
import { removeAddonGrants } from './addon-grants.js';
import { forgetAddonSetup } from './addon-setup.js';

export type { AddonRecord };

const PROBE_TIMEOUT_MS = 3000;

/** The records on disk (R2). Kept per directory: it knows which records are damaged. */
const dirs = new WeakMap<Map<string, AddonRecord>, StateDir<AddonRecord>>();

/** The add-on records, read back from the registry directory on first use. */
export function addonsOf(state: FactoryState): Map<string, AddonRecord> {
  if (state.addons) return state.addons;
  const map = new Map<string, AddonRecord>();
  if (state.addonsDir) {
    const dir = new StateDir<AddonRecord>(state.addonsDir, {
      parse: (raw) => {
        if (!raw || typeof raw !== 'object' || typeof (raw as AddonRecord).name !== 'string') throw new Error('not an add-on record');
        return raw as AddonRecord;
      },
    });
    dirs.set(map, dir);
    for (const [name, r] of dir.load()) {
      const v = validateAddon(r.name, { image: r.image, port: r.port, healthPath: r.healthPath, settings: r.settings, egress: r.egress });
      if (v.ok) map.set(r.name, r);
      else console.warn(`[control-plane] skipped invalid add-on record ${name}`);
    }
  }
  state.addons = map;
  return map;
}

function save(state: FactoryState, record: AddonRecord): void {
  dirs.get(addonsOf(state))?.write(record.name, record);
}

function forget(state: FactoryState, name: string): void {
  dirs.get(addonsOf(state))?.remove(name);
}

/** The one redirect of an add-on's own sign-in client: `/<name>/auth/callback` on the factory's public address. */
function addonCallback(state: FactoryState, name: string): string | undefined {
  if (!state.consoleBaseUrl) return undefined;
  try {
    const uri = `${new URL(state.consoleBaseUrl).origin}/${name}/auth/callback`;
    return isValidRedirectUri(uri) ? uri : undefined;
  } catch {
    return undefined;
  }
}

/** §6.20 AS5: whether this request carries a sign-in the factory issued to this installed add-on's own client. */
export function signedInThrough(state: FactoryState, req: http.IncomingMessage, name: string): boolean {
  const clientId = requestAccessJwt.get(req)?.clientId ?? requestApiKey.get(req)?.oauthClientId;
  return clientId === addonOAuthClientId(name) && addonsOf(state).has(name) && state.mcpOAuthStore?.getClient(clientId)?.firstParty === true;
}

/** The address of a page of this add-on on the factory's public address. */
export function addonPage(state: FactoryState, name: string, page: string): string | undefined {
  return addonCallback(state, name)?.replace(/auth\/callback$/, page);
}

/**
 * §6.20 AS5: the add-on's first-party OAuth client, `addon-<name>`, with exactly its callback. An admin installed the
 * add-on by digest, so a person signing in to it gets no third-party consent screen and the add-on acts with that
 * person's own grants. Returns whether the client was created by this call (so a failed install can take it back).
 * A client with this id that is not first-party was not made by an install, and is never taken over.
 */
async function ensureAddonClient(state: FactoryState, name: string): Promise<boolean> {
  const store = state.mcpOAuthStore;
  const redirect = addonCallback(state, name);
  if (!store || !redirect) return false;
  const clientId = addonOAuthClientId(name);
  const existing = store.getClient(clientId);
  if (existing && existing.firstParty !== true) throw new AddonClientTaken(clientId);
  await store.upsertAdminClient({ clientId, clientName: `Add-on ${name}`, redirectUris: [redirect], firstParty: true });
  return !existing;
}

class AddonClientTaken extends Error {
  constructor(readonly clientId: string) {
    super(`an OAuth client ${clientId} already exists and was not made by an add-on install`);
  }
}

/** Removing an add-on deletes its client, its consents and its refresh families; outstanding tokens are revoked. */
async function removeAddonClient(state: FactoryState, name: string): Promise<void> {
  const store = state.mcpOAuthStore;
  if (!store) return;
  try {
    const removed = await store.deleteClient(addonOAuthClientId(name));
    if (removed.families.length > 0) await applyFamilyRevocation(state, removed.families, 'addon-removed');
  } catch (err) {
    if (!(err instanceof Error && err.message === 'not_found')) throw err;
  }
}

/** The variables the factory sets for an add-on, on top of its settings (docs/design/addon-services.md). */
export function addonEnv(state: FactoryState, record: Pick<AddonRecord, 'name' | 'settings'>): Record<string, string> {
  return {
    ...record.settings,
    ADDON_NAME: record.name,
    ADDON_BASE_PATH: `/${record.name}`,
    ...(state.mcpOAuthStore && addonCallback(state, record.name) ? { ADDON_OAUTH_CLIENT_ID: addonOAuthClientId(record.name) } : {}),
    ...(state.publicUrl ? { FACTORY_URL: state.publicUrl } : {}),
    ...(state.consoleBaseUrl ? { FACTORY_PUBLIC_URL: state.consoleBaseUrl } : {}),
  };
}

/** Running when the host says so and the service answers HTTP at its health path (any status below 500). */
async function probe(state: FactoryState, host: AddonHost, record: AddonRecord): Promise<Pick<AddonRecord, 'state' | 'health'>> {
  const st = await host.status(record.name).catch((err: unknown) => ({ running: false, detail: err instanceof Error ? err.message : 'status failed' }));
  if (!st.running || !('address' in st) || !st.address) return { state: 'failed', health: st.detail ?? 'not running' };
  const fetchImpl = state.addonFetch ?? fetch;
  try {
    const url = `${st.address}${record.path}${record.healthPath ?? '/healthz'}`;
    const res = await fetchImpl(url, { method: 'GET', headers: await host.callHeaders?.(url), redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return res.status < 500 ? { state: 'running', health: 'ok' } : { state: 'failed', health: `HTTP ${res.status}` };
  } catch {
    return { state: 'starting', health: 'not answering yet' };
  }
}

async function refresh(state: FactoryState, host: AddonHost, record: AddonRecord): Promise<AddonRecord> {
  const next = { ...record, ...(await probe(state, host, record)) };
  // Removed or upgraded while it was being looked at: what was seen is about something else.
  if (addonsOf(state).get(record.name) === record && (next.state !== record.state || next.health !== record.health)) {
    addonsOf(state).set(next.name, next);
    try {
      save(state, next);
    } catch {
      /* a status refresh that cannot be written is still answered */
    }
  }
  return next;
}

const REPROBE_MS = 5_000;
const reprobedAt = new WeakMap<AddonRecord, number>();

/** Looks again at an add-on that was not answering, in the background and at most every few seconds. */
export function reprobeAddon(state: FactoryState, name: string): void {
  const record = addonsOf(state).get(name);
  if (!record || !state.addonHost || Date.now() - (reprobedAt.get(record) ?? 0) < REPROBE_MS) return;
  reprobedAt.set(record, Date.now());
  void refresh(state, state.addonHost, record).catch(() => {});
}

/** On start: brings every recorded add-on back on its recorded image. Failures are logged, not thrown. */
export async function reconcileAddons(state: FactoryState): Promise<void> {
  const host = state.addonHost;
  if (!host) return;
  for (const record of addonsOf(state).values()) {
    try {
      await ensureAddonClient(state, record.name);
      await host.ensure({ name: record.name, image: record.image, port: record.port, env: addonEnv(state, record) });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.warn(`[control-plane] add-on ${record.name} could not be started:`, detail);
      // Not routed while it is down (addonRoutes leaves out failed add-ons); the next status read probes it again.
      const failed = { ...record, state: 'failed' as const, health: `not started: ${detail}`.slice(0, 200) };
      addonsOf(state).set(record.name, failed);
      try {
        save(state, failed);
      } catch {
        /* kept in memory */
      }
    }
  }
}

/** The public routing table the console reads: only names, paths and ports of running add-ons. */
export function addonRoutes(state: FactoryState): Array<{ name: string; path: string; port: number }> {
  return [...addonsOf(state).values()].filter((r) => r.state !== 'failed').map((r) => ({ name: r.name, path: r.path, port: r.port }));
}

/** Handles /api/v1/addons[/:name]; returns false when the path is not one of these. */
export async function handleAddons(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (!path.startsWith('/api/v1/addons')) return false;
  if (path === '/api/v1/addons/routes' && req.method === 'GET') {
    res.setHeader('cache-control', 'no-store');
    json(res, 200, { routes: addonRoutes(state) });
    return true;
  }
  const host = state.addonHost;
  if (path === '/api/v1/addons' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'addons.read'))) return true;
    const list = [...addonsOf(state).values()];
    json(res, 200, { items: host ? await Promise.all(list.map((r) => refresh(state, host, r))) : list });
    return true;
  }
  const m = path.match(/^\/api\/v1\/addons\/([^/]+)$/);
  if (!m) return false;
  let name: string;
  try {
    name = decodeURIComponent(m[1]);
  } catch {
    json(res, 400, { error: 'invalid_name' });
    return true;
  }
  if (req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'addons.read'))) return true;
    const record = addonsOf(state).get(name);
    if (!record) return json(res, 404, { error: 'not_found' }), true;
    json(res, 200, host ? await refresh(state, host, record) : record);
    return true;
  }
  if (req.method === 'PUT') {
    const principal = await requirePrivilege(req, res, state, 'addons.manage');
    if (!principal) return true;
    if (!host) return json(res, 501, { error: 'addons_not_supported', message: 'this factory has no add-on host' }), true;
    dirs.get(addonsOf(state))?.assertWritable(name);
    const v = validateAddon(name, await readJson(req));
    if (!v.ok) return json(res, 400, { error: 'invalid_addon', errors: v.errors }), true;
    const current = addonsOf(state).get(name);
    const now = new Date().toISOString();
    const base: AddonRecord = {
      ...v.value,
      name,
      path: `/${name}`,
      state: 'starting',
      revision: (current?.revision ?? 0) + 1,
      installedBy: current?.installedBy ?? principal.actor,
      installedAt: current?.installedAt ?? now,
      updatedAt: now,
    };
    // §6.20 AS6, AS7: a product installed for the first time starts with no agent's grant and no approval, whoever had this name before.
    if (!current) {
      forgetAddonSetup(state, name, principal.actor);
      await removeAddonGrants(state, name, principal.actor);
    }
    let createdClient = false;
    try {
      createdClient = await ensureAddonClient(state, name);
    } catch (err) {
      if (err instanceof AddonClientTaken) return json(res, 409, { error: 'addon_client_taken', message: err.message }), true;
      json(res, 500, { error: 'addon_client_not_registered', message: err instanceof Error ? err.message : 'the sign-in client was not registered' });
      return true;
    }
    try {
      await host.ensure({ name, image: base.image, port: base.port, env: addonEnv(state, base) });
    } catch (err) {
      if (createdClient) await removeAddonClient(state, name).catch(() => undefined);
      json(res, 502, { error: 'addon_not_started', message: err instanceof Error ? err.message : 'the add-on host refused' });
      return true;
    }
    const record = { ...base, ...(await probe(state, host, base)) };
    try {
      save(state, record);
    } catch (err) {
      console.warn(`[control-plane] failed to persist add-on ${name}:`, err);
      json(res, 500, { error: 'addon_not_stored' });
      return true;
    }
    addonsOf(state).set(name, record);
    state.ledger.append({
      timestamp: now,
      agentId: `addon:${name}`,
      type: 'action',
      action: current ? 'ADDON_UPGRADED' : 'ADDON_INSTALLED',
      actor: principal.actor,
      detail: `image ${record.image}`,
    });
    json(res, current ? 200 : 201, record);
    return true;
  }
  if (req.method === 'DELETE') {
    const principal = await requirePrivilege(req, res, state, 'addons.manage');
    if (!principal) return true;
    if (addonNameIssue(name)) return json(res, 400, { error: 'invalid_name' }), true;
    const record = addonsOf(state).get(name);
    if (!record) return json(res, 404, { error: 'not_found' }), true;
    const purge = new URL(req.url ?? '/', 'http://x').searchParams.get('purge') === 'true';
    // The client goes first: an add-on that cannot be removed from its host is then still installed, but no one can
    // sign in to it, and DELETE can be retried.
    try {
      await removeAddonClient(state, name);
    } catch (err) {
      json(res, 500, { error: 'addon_client_not_removed', message: err instanceof Error ? err.message : 'the sign-in client was not removed' });
      return true;
    }
    try {
      if (host) await (purge ? host.purge(name) : host.remove(name));
    } catch (err) {
      json(res, 502, { error: 'addon_not_removed', message: err instanceof Error ? err.message : 'the add-on host refused' });
      return true;
    }
    forget(state, name);
    addonsOf(state).delete(name);
    state.ledger.append({ timestamp: new Date().toISOString(), agentId: `addon:${name}`, type: 'action', action: 'ADDON_REMOVED', actor: principal.actor, detail: purge ? 'data deleted' : 'data kept' });
    const teamsLeft = forgetAddonSetup(state, name, principal.actor);
    await removeAddonGrants(state, name, principal.actor);
    json(res, 200, {
      name,
      removed: true,
      dataDeleted: purge,
      // §6.20 AS7: an add-on installed again starts with no record of these, and a team's id is never used twice.
      ...(teamsLeft.length ? { teamsLeft, warning: `${teamsLeft.length} team(s) that ${name} added stay, with their members, agents and CI jobs; an admin manages them from now on. If ${name} is installed again it cannot take them over, and their ids cannot be used for a new team: a product then needs a new id, and starts with an empty memory.` } : {}),
    });
    return true;
  }
  return false;
}

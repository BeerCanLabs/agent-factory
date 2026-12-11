/**
 * Lens mount of the Overworld (#623, GAP-310). API calls go to the neck with a BFF Bearer token.
 * The session cookie stays on the factory origin. This head holds no privileged factory credential.
 */
import { createOverworldClient, isAuthFailure, OverworldHttpError, type OverworldClient } from './client.js';
import { openHoldDialog } from './dialog.js';
import { mountOverworld, type OverworldController } from './index.js';
import type { World } from './movement.js';

export const LENS_OVERWORLD_PATH = '/lens/overworld';
const HOLD_ID = /^HLD-[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

export function parseHoldQuery(search: string): string | undefined {
  const hold = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search).get('hold') ?? undefined;
  return hold && HOLD_ID.test(hold) ? hold : undefined;
}

/** The neck is the origin the console's BFF names (its FACTORY_API_ORIGIN). There is no built-in default. */
export function neckOrigin(raw?: string): string {
  const value = (raw ?? '').trim();
  if (!value) throw new Error('neck origin is not configured (the console names it from FACTORY_API_ORIGIN)');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('neck origin must be an https origin such as https://<your api hostname>');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('neck origin must be an https origin such as https://<your api hostname>');
  }
  return url.origin;
}

export type LensSession = { accessToken: string; apiOrigin: string };

/** Read the shared-session bearer from the factory-origin BFF. The cookie never leaves that origin. */
export async function bearerFromBff(fetchImpl: typeof fetch, bffUrl = '/bff/session'): Promise<LensSession> {
  const res = await fetchImpl(bffUrl, { credentials: 'same-origin', headers: { accept: 'application/json' } });
  if (res.status === 401) throw new OverworldHttpError('session expired', 401);
  if (!res.ok) throw new OverworldHttpError('bff session failed', res.status);
  const body = (await res.json()) as { access_token?: unknown; token_type?: unknown; api?: unknown; refresh_token?: unknown };
  if (body.refresh_token !== undefined) throw new Error('the BFF must not hand the browser a refresh token');
  if (body.token_type !== 'Bearer' || typeof body.access_token !== 'string' || body.access_token.length === 0) {
    throw new Error('the BFF did not return a bearer token');
  }
  return { accessToken: body.access_token, apiOrigin: neckOrigin(typeof body.api === 'string' ? body.api : undefined) };
}

export type LensNeckOptions = {
  bearer: string;
  apiOrigin?: string;
  fetch?: typeof fetch;
  /** When set, a bearer equal to this value is refused. Production passes the privileged factory credential, if any. */
  forbiddenBearer?: string;
};

/** Every Overworld call uses the neck origin, a Bearer token, and no cookie. */
export function createLensNeckClient(options: LensNeckOptions): OverworldClient {
  const origin = neckOrigin(options.apiOrigin);
  if (!options.bearer) throw new Error('a BFF bearer token is required');
  if (options.forbiddenBearer && options.bearer === options.forbiddenBearer) throw new Error('privileged factory credential refused');
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const guarded: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.startsWith(`${origin}/`)) throw new Error('Overworld calls only the neck');
    const headers = new Headers(init?.headers);
    if (headers.has('cookie')) throw new Error('cookies are not sent to the neck');
    headers.set('authorization', `Bearer ${options.bearer}`);
    headers.delete('cookie');
    return fetchImpl(url, { ...init, credentials: 'omit', headers });
  };
  return createOverworldClient({
    baseUrl: origin,
    credentials: 'omit',
    headers: { authorization: `Bearer ${options.bearer}` },
    fetch: guarded,
  });
}

/** Open the NES hold popup on the approval named by `?hold=`. */
export function openQueriedHold(world: World, holdId: string): boolean {
  if (!HOLD_ID.test(holdId)) return false;
  const hold = world.approvals.find((row) => row.approvalId === holdId && row.state === 'pending');
  openHoldDialog(world, hold?.agentId);
  if (world.dialog?.kind !== 'hold') return false;
  world.dialog.approvalId = holdId;
  if (hold) world.dialog.agentId = hold.agentId;
  return Boolean(hold);
}

export type LensMount = OverworldController & { paused: boolean; overlay: 'session-expired' | null };

function watchAuth(client: OverworldClient, onExpired: () => void): OverworldClient {
  const wrap = <T>(fn?: (...args: never[]) => Promise<T>) =>
    fn && (async (...args: never[]) => {
      try {
        return await fn(...args);
      } catch (err) {
        if (err instanceof OverworldHttpError && err.status === 401) onExpired();
        throw err;
      }
    });
  return {
    fetchTopology: wrap(client.fetchTopology.bind(client))!,
    fetchAgents: wrap(client.fetchAgents.bind(client))!,
    ...(client.fetchApprovals ? { fetchApprovals: wrap(client.fetchApprovals.bind(client)) } : {}),
    ...(client.wakeAgent ? { wakeAgent: wrap(client.wakeAgent.bind(client)) } : {}),
    ...(client.decideHold ? { decideHold: wrap(client.decideHold.bind(client)) } : {}),
  };
}

/**
 * Mount the compound under the Lens shell. A 401 from the neck pauses the view until the operator signs in again.
 * `?hold=` opens that hold once the snapshot is in.
 */
export async function mountLensOverworld(
  canvas: HTMLCanvasElement,
  options: { client: OverworldClient; holdId?: string; scale?: number; onSessionExpired?: () => void },
): Promise<LensMount> {
  let expired = false;
  const expire = () => {
    expired = true;
  };
  const ctrl = mountOverworld(canvas, {
    client: watchAuth(options.client, expire),
    scale: options.scale,
    onError: (err) => {
      if (isAuthFailure(err) && err instanceof OverworldHttpError && err.status === 401) expire();
    },
  });
  await ctrl.refresh();
  if (expired) {
    ctrl.destroy();
    options.onSessionExpired?.();
    return { ...ctrl, paused: true, overlay: 'session-expired' };
  }
  if (options.holdId) openQueriedHold(ctrl.world, options.holdId);
  return { ...ctrl, paused: false, overlay: null };
}

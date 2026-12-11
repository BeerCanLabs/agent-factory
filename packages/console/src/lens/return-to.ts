/**
 * Lens return paths and the Overworld shortcut (#623, GAP-310).
 * A sign-in may come back only to a `/lens/` path. Outside URLs, including the legacy dashboard host, are refused.
 */

export const LENS_OVERWORLD_PATH = '/lens/overworld';
export const GARRISON_PATH = '/garrison/';

/** Only a parsing base so a relative `/lens/` path resolves; it is never a host the factory serves or redirects to. */
const LENS_ORIGIN = 'https://lens.invalid';
const HOLD_ID = /^HLD-[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/** A same-origin `/lens/` path, optionally `?hold=HLD-…`. Anything else is refused. */
export function lensReturnTo(raw: string | null | undefined): string | undefined {
  if (raw == null) return undefined;
  const value = raw.trim();
  if (value.length === 0 || value.length > 256) return undefined;
  if (value.includes('\\') || value.includes('://') || value.startsWith('//') || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  if (!value.startsWith('/lens/')) return undefined;
  let url: URL;
  try {
    url = new URL(value, LENS_ORIGIN);
  } catch {
    return undefined;
  }
  if (url.origin !== LENS_ORIGIN || url.username || url.password || url.hash) return undefined;
  if (!url.pathname.startsWith('/lens/') || url.pathname.includes('//')) return undefined;
  const holds = url.searchParams.getAll('hold');
  if (holds.length > 1) return undefined;
  for (const key of url.searchParams.keys()) if (key !== 'hold') return undefined;
  const hold = holds[0];
  if (hold !== undefined && !HOLD_ID.test(hold)) return undefined;
  return hold ? `${url.pathname}?hold=${encodeURIComponent(hold)}` : url.pathname;
}

/** Shared sign-in. `return_to` is attached only when it is a `/lens/` path. */
export function signInLocation(pathAndQuery: string): string {
  const safe = lensReturnTo(pathAndQuery);
  return safe ? `/login?return_to=${encodeURIComponent(safe)}` : '/login';
}

/** Alt+3 opens Overworld. Game keys (W/A/S/D, Space, E, B, Z) are not shortcuts. */
export function isOverworldShortcut(event: { altKey: boolean; ctrlKey?: boolean; metaKey?: boolean; key: string }): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey) return false;
  return event.key === '3' || event.key === 'Digit3';
}

/**
 * The neck the Overworld may call: the origin this factory is configured with (`FACTORY_API_ORIGIN`, set from the
 * deployment's api hostname). There is no default, so an unset value refuses instead of naming some other deployment's
 * host. Any https hostname is accepted (api.<domain> is only the installer's suggestion).
 */
export function neckOrigin(raw?: string): string {
  const value = (raw ?? '').trim();
  if (!value) throw new Error('neck origin is not configured (set FACTORY_API_ORIGIN to https://<your api hostname>)');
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

/** Switching heads keeps the same factory session. Garrison is not a second sign-in. */
export function lensHeadHref(id: 'console' | 'garrison' | 'overworld'): string {
  if (id === 'overworld') return LENS_OVERWORLD_PATH;
  if (id === 'garrison') return GARRISON_PATH;
  return '/';
}

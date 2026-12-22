import type { ScreenId } from './components/Sidebar.js';

const DEEP_LINK_VIEWS = new Set<ScreenId>([
  'guide',
  'readiness',
  'credentials',
  'identities',
  'skills',
  'systems',
  'models',
  'subscriptions',
  'studio',
  'keys',
  'profile',
  'sign-in',
  'channels',
  'legacy-credentials',
]);

/** Deep link, e.g. `/?view=guide`, `/?view=credentials&agent=<id>`, or `/?view=identities`. */
export function screenFromSearch(search: string): { screen: ScreenId; agentId?: string } {
  const q = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const view = q.get('view');
  return {
    screen: view && DEEP_LINK_VIEWS.has(view as ScreenId) ? (view as ScreenId) : 'fleet',
    agentId: q.get('agent') ?? undefined,
  };
}

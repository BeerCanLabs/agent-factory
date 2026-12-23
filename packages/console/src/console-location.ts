import type { ScreenId } from './components/Sidebar.js';
import { isKnownScreen, resolveScreen, type ScreenTab } from './copy/screen-routes.js';
import type { MenuScreenId } from './copy/screen-names.js';

/**
 * Deep link, e.g. `/?view=guide`, `/?view=credentials&agent=<id>`, `/?view=people&tab=chat-accounts`.
 * Slice 4 (TSK-528): every screen has a link under its id, and every old id still works: it opens the screen and tab it
 * moved to. An unknown value opens Agents, as before.
 */
export function screenFromSearch(search: string): { screen: MenuScreenId; tab?: ScreenTab; agentId?: string } {
  const q = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const view = q.get('view');
  const route = resolveScreen(view && isKnownScreen(view) ? (view as ScreenId) : 'fleet', q.get('tab'));
  return { ...route, agentId: q.get('agent') ?? undefined };
}

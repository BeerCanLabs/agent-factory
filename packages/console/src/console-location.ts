import type { ScreenId } from './components/Sidebar.js';
import { isKnownScreen, resolveScreen, type ScreenTab } from './copy/screen-routes.js';
import { screenTitle, type MenuScreenId } from './copy/screen-names.js';
import { agentDisplayName } from './copy/plain-state.js';
import type { AgentRecord } from './api/types.js';

/**
 * Deep link, e.g. `/?view=guide`, `/?view=credentials&agent=<id>`, `/?view=people&tab=chat-accounts`.
 * Slice 4 (TSK-528): every screen has a link under its id, and every old id still works: it opens the screen and tab it
 * moved to. An unknown value opens Agents, as before.
 */
export function screenFromSearch(search: string): { screen: MenuScreenId; tab?: ScreenTab; agentId?: string; agentPage?: true } {
  const q = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const view = q.get('view');
  const route = resolveScreen(view && isKnownScreen(view) ? (view as ScreenId) : 'fleet', q.get('tab'));
  const agentId = q.get('agent') ?? undefined;
  // GAP-458 (d5): `page=agent` is the agent's own page (Open on Agents), titled with its name; without it Talk to an agent.
  const agentPage = route.screen === 'workbench' && agentId !== undefined && q.get('page') === 'agent';
  return { ...route, agentId, ...(agentPage ? { agentPage: true as const } : {}) };
}

/**
 * GAP-458 (d5): the title over the agent screens. The agent's own page (Open on Agents) is titled with the agent's name;
 * every other screen, Talk to an agent included, with its menu name.
 */
export function screenHeading(screen: ScreenId, agent?: Pick<AgentRecord, 'id' | 'name' | 'houseStaff'>): string {
  return screen === 'workbench' && agent ? agentDisplayName(agent) : screenTitle(screen);
}

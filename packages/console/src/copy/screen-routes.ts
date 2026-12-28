// Slice 4 (TSK-528): where every screen id, old or new, opens. Dale's approved screen map (decision 2): old menu items and
// deep links stay valid forever as aliases; an alias opens the new screen and tab, and the address bar is rewritten to the
// new form. Kept free of React so it is testable on its own.
import type { ScreenId } from '../components/Sidebar.js';
import { MENU_SCREENS, SCREEN_NAMES, type MenuScreenId } from './screen-names.js';

export type PeopleTab = 'people' | 'roles' | 'teams' | 'chat-accounts';
export type SecurityTab = 'sign-in' | 'sessions' | 'api-keys' | 'old-sign-in' | 'not-approved';
export type ScreenTab = PeopleTab | SecurityTab;

export const PEOPLE_TABS: ReadonlyArray<{ id: PeopleTab; label: string }> = [
  { id: 'people', label: 'People' },
  { id: 'roles', label: 'Roles' },
  { id: 'teams', label: 'Teams' },
  { id: 'chat-accounts', label: SCREEN_NAMES.identities.label },
];

export const SECURITY_TABS: ReadonlyArray<{ id: SecurityTab; label: string }> = [
  { id: 'sign-in', label: SCREEN_NAMES['sign-in'].label },
  { id: 'sessions', label: 'Sessions' },
  { id: 'api-keys', label: 'API keys' },
  { id: 'old-sign-in', label: SCREEN_NAMES['legacy-credentials'].label },
  { id: 'not-approved', label: 'Actions not approved' },
];

export interface Route {
  screen: MenuScreenId;
  tab?: ScreenTab;
}

/** Every old id and the screen and tab it now opens. */
export const SCREEN_ALIASES: Readonly<Partial<Record<ScreenId, Route>>> = {
  guide: { screen: 'get-started' },
  readiness: { screen: 'get-started' },
  identities: { screen: 'people', tab: 'chat-accounts' },
  'sign-in': { screen: 'security', tab: 'sign-in' },
  keys: { screen: 'security', tab: 'api-keys' },
  'legacy-credentials': { screen: 'security', tab: 'old-sign-in' },
};

const MENU = new Set<string>(MENU_SCREENS);
const TABS: Partial<Record<MenuScreenId, ReadonlySet<string>>> = {
  people: new Set(PEOPLE_TABS.map((t) => t.id)),
  security: new Set(SECURITY_TABS.map((t) => t.id)),
};

export function isKnownScreen(id: string): id is ScreenId {
  return Object.prototype.hasOwnProperty.call(SCREEN_NAMES, id);
}

/** The screen and tab an id opens. A tab the screen does not have is dropped (the screen opens on its first tab). */
export function resolveScreen(id: ScreenId, tab?: string | null): Route {
  const alias = SCREEN_ALIASES[id];
  if (alias) return alias;
  const screen = (MENU.has(id) ? id : 'fleet') as MenuScreenId;
  const known = tab && TABS[screen]?.has(tab) ? (tab as ScreenTab) : undefined;
  return known ? { screen, tab: known } : { screen };
}

/** The address for a screen: `?view=<id>`, plus `&tab=` and `&agent=` when they apply. */
export function searchFor(route: Route, agentId?: string): string {
  const q = new URLSearchParams();
  q.set('view', route.screen);
  if (route.tab) q.set('tab', route.tab);
  if (agentId && (route.screen === 'workbench' || route.screen === 'credentials')) q.set('agent', agentId);
  return `?${q.toString()}`;
}

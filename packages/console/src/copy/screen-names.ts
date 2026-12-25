// The console's names map (shared contract, GAP-426): the menu section, the menu label and the page title of every screen.
// The sidebar and every page heading read from here, so a menu item and its page always say the same thing.
// Slice 4 adds entries for merged screens; an existing ScreenId stays valid (as a redirect once its screen is merged).
import type { ScreenId } from '../components/Sidebar.js';

/** The menu's task sections, in menu order. */
export const SCREEN_SECTIONS = [
  // GAP-444: the heading is not "Get started", so it and the item under it never read the same.
  'Setup',
  'Agents',
  'Tools and connections',
  'People and access',
  'Costs',
  'Approvals and problems',
  'Activity log',
] as const;

export type ScreenSection = (typeof SCREEN_SECTIONS)[number];

export interface ScreenName {
  /** The menu section the screen sits under. */
  section: ScreenSection;
  /** The menu item's text. */
  label: string;
  /** The page heading. Equal to `label`, so the page you land on says what you clicked. */
  title: string;
}

const name = (section: ScreenSection, label: string): ScreenName => ({ section, label, title: label });

export const SCREEN_NAMES: Record<ScreenId, ScreenName> = {
  'get-started': name('Setup', 'Get started'),
  // Slice 4 (TSK-528): readiness and guide are old ids for Get started; identities, sign-in, keys and legacy-credentials are
  // old ids for tabs of People and Security. Their names stay here as the tab names and for old links.
  readiness: name('Setup', 'Setup checklist'),
  guide: name('Setup', 'Setup guide'),
  fleet: name('Agents', 'Agents'),
  workbench: name('Agents', 'Talk to an agent'),
  // GAP-437: new agents are added with Add an agent on the Agents page; this screen only re-registers a repository agent.
  studio: name('Agents', 'Agents from a code repository'),
  models: name('Tools and connections', 'AI models'),
  subscriptions: name('Tools and connections', 'AI subscriptions'),
  systems: name('Tools and connections', 'Connected services'),
  skills: name('Tools and connections', 'Skills'),
  credentials: name('Tools and connections', 'Saved logins'),
  channels: name('Tools and connections', 'Chat apps'),
  people: name('People and access', 'People'),
  identities: name('People and access', 'Chat accounts'),
  profile: name('People and access', 'Your profile'),
  security: name('People and access', 'Security'),
  'sign-in': name('People and access', 'Sign-in methods'),
  keys: name('People and access', 'Your API keys'),
  'legacy-credentials': name('People and access', 'Old sign-in methods'),
  finops: name('Costs', 'Costs and budgets'),
  approvals: name('Approvals and problems', 'Approvals'),
  triage: name('Approvals and problems', 'Problems'),
  ledger: name('Activity log', 'Activity log'),
};

/** The page heading for a screen. */
export function screenTitle(id: ScreenId): string {
  return SCREEN_NAMES[id].title;
}

/**
 * Slice 4 (TSK-528, Dale's approved screen map, decision 1): the 17 menu items in menu order. Each has its own screen; the
 * other ScreenIds are old ids that open one of these (see screen-routes.ts).
 */
export const MENU_SCREENS = [
  'get-started',
  'fleet',
  'workbench',
  'studio',
  'models',
  'subscriptions',
  'systems',
  'skills',
  'credentials',
  'channels',
  'people',
  'security',
  'profile',
  'finops',
  'approvals',
  'triage',
  'ledger',
] as const satisfies readonly ScreenId[];

export type MenuScreenId = (typeof MENU_SCREENS)[number];

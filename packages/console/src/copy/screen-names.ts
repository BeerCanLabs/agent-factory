// The console's names map (shared contract, GAP-426): the menu section, the menu label and the page title of every screen.
// The sidebar and every page heading read from here, so a menu item and its page always say the same thing.
// Slice 4 adds entries for merged screens; an existing ScreenId stays valid (as a redirect once its screen is merged).
import type { ScreenId } from '../components/Sidebar.js';

/** The menu's task sections, in menu order. */
export const SCREEN_SECTIONS = [
  'Get started',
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
  readiness: name('Get started', 'Setup checklist'),
  guide: name('Get started', 'Setup guide'),
  fleet: name('Agents', 'Agents'),
  workbench: name('Agents', 'Talk to an agent'),
  studio: name('Agents', 'Add an agent from code'),
  models: name('Tools and connections', 'AI models'),
  subscriptions: name('Tools and connections', 'AI subscriptions'),
  systems: name('Tools and connections', 'Connected services'),
  skills: name('Tools and connections', 'Skills'),
  credentials: name('Tools and connections', 'Saved logins'),
  channels: name('Tools and connections', 'Chat apps'),
  people: name('People and access', 'People'),
  identities: name('People and access', 'Chat accounts'),
  profile: name('People and access', 'Your profile'),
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

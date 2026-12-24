/**
 * E5-S6 (#1165): the logic of the readiness page. The page lists unmet rows in fix order (the order the
 * route returns them), shows the not-delivered rows as such, and collapses once every delivered row passes.
 * A collapsed page leaves only the Setup sidebar entry, which reopens it.
 */
import type { ReadinessRead } from '../api/client.js';

export type ReadinessLine = { id: string; label: string; status: 'red' | 'amber'; cause: string; fix: string };
export type NotDeliveredLine = { id: string; label: string; text: string };

export type ReadinessPage = {
  /** True when every delivered row passes: the page collapses to the Setup entry. */
  collapsed: boolean;
  unmet: ReadinessLine[];
  notDelivered: NotDeliveredLine[];
};

/**
 * GAP-441: the plain words for each check the factory reports. The route's own labels and fixes are written for
 * operators (model route, egress hosts, front-door certificate, API paths); a person reads these instead. A check the
 * console does not know keeps the factory's text.
 */
const PLAIN_ROWS: Record<string, { label: string; fix?: string }> = {
  sign_in_provider: { label: 'Sign-in provider configured and tested', fix: 'Add a sign-in provider and finish its test sign-in.' },
  default_model: { label: 'Default model set', fix: 'Add a model on AI models and make it the default.' },
  model_route: { label: 'The default model answers a test call', fix: 'Run the test call for the default model in the setup guide.' },
  factory_manager: { label: 'Factory Manager turned on', fix: 'Turn it on with the one-click step in the setup guide.' },
  first_admin: { label: 'The factory has an admin' },
  identity_linked: { label: 'Chat accounts linked', fix: 'Optional for opening setup. Set up a chat channel first, then each person links their chat account on their profile page, or an admin links it for them.' },
  ledger_store: { label: 'Activity log can be read', fix: 'An operator checks the activity log storage and its access.' },
};
const PLAIN_NOT_DELIVERED: Record<string, string> = {
  egress_hosts: 'Allowed outside websites',
  front_door: 'Secure web address and allowed networks',
};
/**
 * GAP-444: the plain label of a check, by id, for every screen that lists checks (this page and Get started's Factory
 * checks). A check the console does not know keeps the factory's label.
 */
export function plainCheckLabel(id: string, factoryLabel: string): string {
  return PLAIN_ROWS[id]?.label ?? PLAIN_NOT_DELIVERED[id] ?? factoryLabel;
}

/** The factory's cause text, with its operator words (probe, admitted, channel id) in plain words. */
export function plainCause(detail: string): string {
  return detail
    .replace(/\bprobe\b/g, 'test call')
    .replace(/\bnot admitted\b/g, 'not turned on')
    .replace(/linked a channel id to their factory id/g, 'linked their chat account to their sign-in')
    .replace(/link a channel id/g, 'link a chat account')
    .replace(/the ledger store/g, 'the activity log');
}

export function readinessPage(read: ReadinessRead): ReadinessPage {
  const unmet = read.rows
    .filter((r) => r.status !== 'green')
    .map((r): ReadinessLine => ({
      id: r.id,
      label: plainCheckLabel(r.id, r.label),
      status: r.status as 'red' | 'amber',
      cause: plainCause(r.detail),
      fix: PLAIN_ROWS[r.id]?.fix ?? r.fix,
    }));
  return {
    collapsed: unmet.length === 0,
    unmet,
    notDelivered: read.notDelivered.map((n) => ({ id: n.id, label: plainCheckLabel(n.id, n.label), text: 'Not delivered yet' })),
  };
}

/**
 * Whether the page shows its rows. A collapsed page stays closed until the Setup entry is clicked (`reopened`);
 * a page with unmet rows is always open.
 */
export function pageIsOpen(page: ReadinessPage, reopened: boolean): boolean {
  return !page.collapsed || reopened;
}

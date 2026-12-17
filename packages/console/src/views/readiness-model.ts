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

export function readinessPage(read: ReadinessRead): ReadinessPage {
  const unmet = read.rows
    .filter((r) => r.status !== 'green')
    .map((r): ReadinessLine => ({ id: r.id, label: r.label, status: r.status as 'red' | 'amber', cause: r.detail, fix: r.fix }));
  return {
    collapsed: unmet.length === 0,
    unmet,
    notDelivered: read.notDelivered.map((n) => ({ id: n.id, label: n.label, text: `Not delivered yet (waits for ${n.waitsFor})` })),
  };
}

/**
 * Whether the page shows its rows. A collapsed page stays closed until the Setup entry is clicked (`reopened`);
 * a page with unmet rows is always open.
 */
export function pageIsOpen(page: ReadinessPage, reopened: boolean): boolean {
  return !page.collapsed || reopened;
}

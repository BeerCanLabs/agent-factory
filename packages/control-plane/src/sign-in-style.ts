// TSK-519 (GAP-424): the factory's sign-in pages share one look with the other BeerCanLabs product sign-in pages.
// The stylesheet is inline and loads nothing (D22: the login page carries its own minimal assets).

// TSK-523 (GAP-428): the stylesheet and its colour and type tokens live in @beercanlabs/factory-contract/portal-style,
// so the console theme and the first-run setup page read the same values. The output is unchanged.
import { SIGN_IN_CSS } from '@beercanlabs/factory-contract/portal-style';

export { PORTAL_COLORS, PORTAL_FONTS, SIGN_IN_CSS } from '@beercanlabs/factory-contract/portal-style';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * A whole sign-in page: the "Agent Factory" wordmark header, a heading, an optional subtitle, then `body` (raw HTML
 * the caller has already escaped). `title` and `heading` are text and are escaped here. `css` adds page-specific rules.
 */
export function signInPage(input: { title: string; heading: string; subtitle?: string; body: string; css?: string }): string {
  const sub = input.subtitle ? `<p class="sub">${esc(input.subtitle)}</p>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(input.title)}</title><style>${SIGN_IN_CSS}${input.css ?? ''}</style></head><body><header class="top"><span class="wordmark">Agent Factory</span></header><main class="wrap"><h1>${esc(input.heading)}</h1>${sub}${input.body}</main></body></html>`;
}

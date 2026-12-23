// TSK-519 (GAP-424): the factory's sign-in pages share one look with the other BeerCanLabs product sign-in pages.
// The stylesheet is inline and loads nothing (D22: the login page carries its own minimal assets).

/** The shared sign-in stylesheet: dark navy, a teal glow, a faint sky-blue grid, a bordered card and teal buttons. */
export const SIGN_IN_CSS = [
  '*{box-sizing:border-box}',
  'html,body{margin:0;min-height:100%}',
  'body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#e8f1f5;background-color:#040c18;background-image:radial-gradient(circle at 92% 14%,rgba(20,184,166,.22),transparent 44%),linear-gradient(rgba(56,189,248,.055) 1px,transparent 1px),linear-gradient(90deg,rgba(56,189,248,.055) 1px,transparent 1px),linear-gradient(180deg,#061322 0%,#040c18 100%);background-size:auto,32px 32px,32px 32px,auto;background-attachment:fixed;min-height:100vh}',
  '.top{display:flex;align-items:center;justify-content:space-between;padding:18px 32px;border-bottom:1px solid rgba(56,189,248,.14)}',
  '.wordmark{font-weight:700;font-size:18px;letter-spacing:.3px;color:#fff;text-decoration:none}',
  '.wrap{max-width:520px;margin:0 auto;padding:48px 32px}',
  'h1{font-size:40px;line-height:1.15;margin:0 0 8px;color:#fff}',
  '.sub{color:#a9cbd6;font-size:18px;margin:0 0 28px}',
  '.card{background:rgba(7,20,36,.86);border:1px solid rgba(56,189,248,.22);border-radius:18px;padding:22px 24px}',
  'h1+.card{margin-top:24px}',
  '.card p{margin:0 0 .75rem}',
  '.card p:last-child{margin-bottom:0}',
  'ul.idps{list-style:none;margin:0;padding:0}',
  'ul.idps li+li{margin-top:.75rem}',
  '.btn,button{display:inline-block;background:#14b8a6;color:#04131c;border:0;border-radius:12px;padding:12px 22px;font:inherit;font-weight:700;text-decoration:none;cursor:pointer}',
  'ul.idps .btn{display:block;text-align:center}',
  '.btn:hover,button:hover{background:#2dd4bf}',
  '.btn:focus-visible,button:focus-visible{outline:2px solid #e8f1f5;outline-offset:2px}',
  'button.secondary{background:transparent;color:#e8f1f5;border:1px solid rgba(56,189,248,.35)}',
  'button.secondary:hover{background:rgba(56,189,248,.08)}',
  '.error{color:#fca5a5}',
  'a{color:#5eead4}',
  'code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.85em;color:#bfe9e3}',
].join('');

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * A whole sign-in page: the "Agent Factory" wordmark header, a heading, an optional subtitle, then `body` (raw HTML
 * the caller has already escaped). `title` and `heading` are text and are escaped here. `css` adds page-specific rules.
 */
export function signInPage(input: { title: string; heading: string; subtitle?: string; body: string; css?: string }): string {
  const sub = input.subtitle ? `<p class="sub">${esc(input.subtitle)}</p>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(input.title)}</title><style>${SIGN_IN_CSS}${input.css ?? ''}</style></head><body><header class="top"><span class="wordmark">Agent Factory</span></header><main class="wrap"><h1>${esc(input.heading)}</h1>${sub}${input.body}</main></body></html>`;
}

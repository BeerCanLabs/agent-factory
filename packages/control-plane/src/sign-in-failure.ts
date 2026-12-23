// TSK-522 (GAP-427, d8): a browser that navigates to a sign-in or authorize route never gets JSON. A failure there
// renders the shared sign-in page (TSK-519) with a plain sentence and a way back; API callers keep their JSON.
import type http from 'node:http';
import { json } from './app.js';
import { signInPage } from './sign-in-style.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * A browser navigation: `Sec-Fetch-Mode: navigate`, or an Accept header that asks for HTML before JSON.
 * A `fetch()` (Accept `*\/*` or `application/json`) and the CLI are not, so they keep the JSON body.
 */
export function wantsHtml(req: http.IncomingMessage): boolean {
  if (req.headers['sec-fetch-mode'] === 'navigate') return true;
  const accept = String(req.headers.accept ?? '').toLowerCase();
  const html = accept.indexOf('text/html');
  if (html < 0) return false;
  const jsonAt = accept.indexOf('application/json');
  return jsonAt < 0 || html < jsonAt;
}

/** A link on a failure page: where to go next. `href` must be a same-site path or an http(s) URL. */
export interface WayBack {
  label: string;
  href: string;
}

/** The styled failure page: a heading, what happened, what to do, and links back. Text is escaped here. */
export function signInFailurePage(input: { heading: string; message: string; nextStep?: string; links?: WayBack[] }): string {
  const links = (input.links ?? []).filter((l) => /^(\/|https?:\/\/)/.test(l.href));
  const linkRow = links.length ? `<p class="way-back">${links.map((l) => `<a class="btn" href="${esc(l.href)}">${esc(l.label)}</a>`).join(' ')}</p>` : '';
  const next = input.nextStep ? `<p>${esc(input.nextStep)}</p>` : '';
  const body = `<div class="card"><p class="error" role="alert">${esc(input.message)}</p>${next}${linkRow}</div>`;
  return signInPage({ title: `Agent Factory: ${input.heading}`, heading: input.heading, body, css: '.way-back{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:1rem}' });
}

export function sendFailurePage(res: http.ServerResponse, status: number, page: Parameters<typeof signInFailurePage>[0]): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' });
  res.end(signInFailurePage(page));
}

/**
 * One failure on a route a browser may navigate to: the styled page for a browser, the unchanged JSON body for
 * anyone else. Returns true so a route handler can `return failOrJson(...)`.
 */
export function failOrJson(req: http.IncomingMessage, res: http.ServerResponse, status: number, body: Record<string, unknown>, page: Parameters<typeof signInFailurePage>[0]): true {
  if (wantsHtml(req)) sendFailurePage(res, status, page);
  else json(res, status, body);
  return true;
}

/** The usual ways back from a sign-in failure. */
export const TRY_AGAIN: WayBack = { label: 'Try again', href: '/login' };

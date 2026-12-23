/**
 * First-run setup page (#941, docs/design/first-run-setup.md). Served by the console at / and /setup while the factory
 * is not locked. Self-contained (no SPA bundle, no third-party assets) so it works before anyone can sign in.
 *
 * Steps: 1. the setup code (owner proof, read with the account's cloud credentials) -> 2. one sign-in provider and the
 * first admin's email -> 3. a test sign-in as that admin (#942), which turns the provider on and locks setup.
 */

import { PORTAL_COLORS as P, PORTAL_FONTS, SIGN_IN_CSS } from '@beercanlabs/factory-contract/portal-style';
import { PROVIDER_GUIDES, NO_EXTRA_REQUIREMENTS, entraConsentRequest } from './provider-guide.js';

// TSK-523 (GAP-428): the sign-in pages' stylesheet (the Product Portal look), then this page's own form rules from the same
// tokens. Each section is a sign-in card.
const CSS = `${SIGN_IN_CSS}
:root{color-scheme:dark}
.wrap{max-width:44rem}
h1{font-size:34px}h2{font-size:1.2rem;margin:0 0 .6rem;color:${P.heading}}
section{background:rgba(7,20,36,.86);border:1px solid rgba(56,189,248,.22);border-radius:18px;padding:22px 24px;margin:1rem 0}
section p{margin:0 0 .75rem}
label{display:block;margin:.8rem 0 .25rem;font-weight:600;color:${P.heading}}
input,select{width:100%;padding:.6rem .7rem;border:1px solid rgba(56,189,248,.35);border-radius:10px;font:inherit;background:${P.navy};color:${P.text}}
input:focus-visible,select:focus-visible{outline:2px solid ${P.teal};outline-offset:1px}
input::placeholder{color:${P.muted};opacity:.7}
button{margin-top:1rem}button[disabled]{opacity:.5;cursor:default}
button.l{background:transparent;color:${P.link};padding:.2rem .5rem;margin:0;border:1px solid rgba(56,189,248,.35);border-radius:8px;font-weight:600;white-space:nowrap;flex:none}
button.l:hover{background:rgba(56,189,248,.08)}
code,.mono{font-family:${PORTAL_FONTS.mono};font-size:.9em}.mono{word-break:break-all;padding:.55rem .7rem;border:1px dashed rgba(56,189,248,.35);border-radius:10px;display:flex;gap:.5rem;align-items:center;justify-content:space-between;color:${P.code}}
.e{color:${P.error}}.ok{color:${P.link}}.muted{color:${P.muted}}.hide{display:none}
.steps{display:flex;flex-wrap:wrap;gap:.5rem 1.2rem;font-size:.9rem;color:${P.muted};margin:0 0 .5rem}
`;

const JS = `
(() => {
  const GUIDES = ${JSON.stringify(PROVIDER_GUIDES).replace(/</g, '\\u003c')};
  const NONE = ${JSON.stringify(NO_EXTRA_REQUIREMENTS)};
  const CONSENT_ID = ${JSON.stringify(entraConsentRequest('CLIENT_ID', 'TENANT_ID').permission)};
  const $ = (id) => document.getElementById(id);
  const show = (id, on) => $(id).classList.toggle('hide', !on);
  const say = (id, text, ok) => { const el = $(id); el.textContent = text || ''; el.className = ok ? 'ok' : 'e'; };
  const LABEL = { google: 'Google', entra: 'Microsoft Entra ID', cloudflare: 'Cloudflare Access', oidc: 'Other OpenID Connect' };
  const HELP = {
    google: 'Google Cloud console > APIs & Services > Credentials > Create credentials > OAuth client ID > Web application.',
    entra: 'Entra admin center > App registrations > New registration (single tenant) > Web redirect URI; then Certificates & secrets.',
    cloudflare: 'Cloudflare Zero Trust > Access > Applications > Add a SaaS application (OIDC).',
    oidc: 'Create a confidential web client at your provider with the authorization code flow and PKCE.',
  };
  let session = null;
  async function api(method, path, body) {
    const r = await fetch(path, { method, credentials: 'same-origin', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    let j = {};
    try { j = await r.json(); } catch {}
    return { status: r.status, body: j };
  }
  function step(n) {
    for (const i of [1, 2, 3]) $('s' + i).style.fontWeight = i === n ? '700' : '400';
    show('code', n === 1 || n === 0); show('claimed', n === 0); show('used', n === -1); show('provider', n === 2); show('test', n === 3);
  }
  function issuerHost(v) { try { const u = new URL(String(v || '').trim()); return u.protocol === 'https:' && u.hostname ? u.hostname.toLowerCase() : ''; } catch { return ''; } }
  function showRequirements(k) {
    const g = GUIDES[k] || { scopes: [], hosts: [], hostFromIssuer: false, extra: [] };
    const hosts = g.hosts.slice();
    const ih = g.hostFromIssuer ? issuerHost($('issuer').value) : '';
    if (ih) hosts.push(ih);
    $('reqScopes').textContent = g.scopes.join(' ');
    $('reqHosts').textContent = hosts.length ? hosts.join(', ') : (g.hostFromIssuer ? 'The issuer host, and any token or userinfo host its discovery document names, once you enter the issuer URL.' : 'none');
    $('reqExtra').textContent = g.extra.length ? g.extra.join(' ') : NONE;
  }
  function showConsent(s) {
    const p = s.pending && s.pending.provider;
    const need = !!(p && p.id === 'entra' && s.lastTest && s.lastTest.cause === 'consent_needed');
    show('consent', need);
    if (need) {
      $('consentPerm').textContent = CONSENT_ID;
      $('consentText').textContent = 'Please grant tenant-wide admin consent for the application ' + (p.clientId || '<application (client) ID>') + ' in the tenant ' + (p.tenant || '<your tenant>') + '. It needs these delegated permissions: ' + CONSENT_ID + '. It reads only the name and email address of the person signing in.';
    }
  }
  function kindChanged() {
    const k = $('kind').value;
    show('issuerRow', k === 'oidc' || k === 'cloudflare');
    show('tenantRow', k === 'entra');
    $('help').textContent = HELP[k] || '';
    showRequirements(k);
    const bases = (session && session.callbackBases && session.callbackBases.length) ? session.callbackBases : (session && session.callbackBase ? [session.callbackBase] : []);
    const uris = bases.map((b) => b + k + '/callback');
    $('redirect').textContent = uris.length ? uris.join('\\n') : '(This factory does not know its web address yet. Ask whoever installed it to set the address, then reload this page.)';
    $('redirectHint').textContent = uris.length > 1 ? 'Register every callback below. Sign-in that starts on the factory host uses the factory-host callback; sign-in that starts on the auth host uses the auth-host callback.' : '';
  }
  function render(s) {
    session = s;
    show('recovery', !!s.recovery);
    if (s.pending) {
      const p = s.pending.provider;
      $('kind').value = p.id; $('clientId').value = p.clientId || ''; $('issuer').value = p.issuer || ''; $('tenant').value = p.tenant || '';
      $('adminEmail').value = s.pending.adminEmail; $('secretHint').textContent = p.clientSecretRef ? 'A client secret is saved; leave blank to keep it.' : '';
      $('who').textContent = s.pending.adminEmail; $('via').textContent = LABEL[p.id] || p.id;
      if (s.lastTest) say('testMsg', s.lastTest.message + (s.lastTest.cause ? ' [' + s.lastTest.cause + ']' : ''));
      kindChanged();
      showConsent(s);
      step(3);
      return;
    }
    kindChanged();
    step(2);
  }
  // The factory does not know its installation name, so a command names the part to fill in, and the page says where it is.
  function plain(c) { return String(c).replace(/<id>/g, 'your-installation-name').replace(/<env>/g, 'your-environment').replace(/<region>/g, 'your-cloud-region'); }
  function fillCmds(c) { if (c) for (const id of ['usedCmd', 'claimedCmd', 'lostCmd']) $(id).textContent = plain(c); }
  async function load() {
    // The console serves this page when the factory did not answer; if it is in fact set up, go to sign-in (once a minute
    // at most, so a console that still cannot see the state never loops).
    const st = await api('GET', '/api/v1/setup/state');
    if (st.status >= 500 || st.status === 0) throw new Error('unreachable');
    const recovering = location.pathname === '/setup' && st.body.recoveryOpen === true;
    if (st.status === 200 && st.body.state === 'locked' && !recovering) {
      // On the setup page itself, show the used state at once; elsewhere send the visitor to sign-in (at most once a minute).
      const last = location.pathname === '/setup' ? Infinity : Number(sessionStorage.getItem('setup-locked-redirect') || 0);
      if (last !== Infinity && Date.now() - last > 60000) { sessionStorage.setItem('setup-locked-redirect', String(Date.now())); location.replace('/'); return; }
      fillCmds(st.body.reissueCommand);
      show('code', false); show('provider', false); show('test', false); show('used', true);
      return;
    }
    fillCmds(st.body.reissueCommand);
    const s = await api('GET', '/api/v1/setup/session');
    if (s.status === 200) return render(s.body);
    // Claimed in another session and not finished: no access from here, only the way to a new code.
    if (st.body.unfinished === true) return step(0);
    step(1);
  }
  $('codeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('codeBtn').disabled = true; say('codeMsg', '');
    const r = await api('POST', '/api/v1/setup/claim', { code: $('codeInput').value });
    $('codeBtn').disabled = false;
    if (r.status === 200) { $('codeInput').value = ''; return render(r.body); }
    say('codeMsg', r.body.message || 'That did not work (' + r.status + ').');
  });
  $('kind').addEventListener('change', kindChanged);
  $('issuer').addEventListener('input', () => showRequirements($('kind').value));
  $('copy').addEventListener('click', () => navigator.clipboard && navigator.clipboard.writeText($('redirect').textContent));
  $('providerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const k = $('kind').value;
    const provider = { id: k, clientId: $('clientId').value.trim() };
    if (k === 'oidc' || k === 'cloudflare') provider.issuer = $('issuer').value.trim();
    if (k === 'entra') provider.tenant = $('tenant').value.trim();
    const body = { provider, adminEmail: $('adminEmail').value.trim() };
    if ($('clientSecret').value) body.clientSecret = $('clientSecret').value;
    $('providerBtn').disabled = true; say('providerMsg', '');
    const r = await api('PUT', '/api/v1/setup/session/provider', body);
    $('providerBtn').disabled = false;
    $('clientSecret').value = '';
    if (r.status === 200) return render(r.body);
    if (r.status === 401) { step(1); return say('codeMsg', 'Your setup session ended. Issue a new setup code and enter it. Saved provider and admin stay.'); }
    say('providerMsg', r.body.message || 'That did not work (' + r.status + ').');
  });
  $('edit').addEventListener('click', () => { step(2); });
  $('testBtn').addEventListener('click', async () => {
    $('testBtn').disabled = true; say('testMsg', '');
    const r = await api('POST', '/api/v1/setup/session/test', {});
    $('testBtn').disabled = false;
    if (r.status === 200 && r.body.startUrl) { location.assign(r.body.startUrl); return; }
    if (r.status === 404 || r.status === 405) return say('testMsg', 'Test sign-in is not available on this factory build yet.');
    if (r.status === 401) { step(1); return say('codeMsg', 'Your setup session ended. Issue a new setup code and enter it. Saved provider and admin stay.'); }
    say('testMsg', r.body.message || 'That did not work (' + r.status + ').');
  });
  load().catch(() => say('codeMsg', 'The factory did not answer. Try again in a minute.'));
})();
`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The page, with the inline script bound to a per-response CSP nonce. */
export function setupPageHtml(nonce: string): string {
  const n = esc(nonce);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Factory: first-run setup</title><style nonce="${n}">${CSS}</style></head><body><header class="top"><span class="wordmark">Agent Factory</span></header><main class="wrap">
<h1>Welcome to your Agent Factory</h1>
<p class="sub">Nobody can sign in yet. Set up one sign-in provider and the first admin; that admin then adds everyone else.</p>
<div class="steps"><span id="s1">1. Setup code</span><span id="s2">2. Sign-in provider</span><span id="s3">3. Test sign-in</span></div>
<p id="recovery" class="hide"><b>Recovery.</b> This adds a sign-in provider and admin. Existing admins and providers keep working.</p>
<section id="code" class="hide"><h2>Prove you own this factory</h2>
<p>The installer stored a one-time setup code in this factory's cloud secret store. Read it with the cloud credentials you installed with:</p>
<p class="mono"><code>factory setup code --deployment your-installation-name</code></p>
<p class="muted" id="deploymentHint">Your installation name is the name you gave when <code>factory install</code> asked for a "Name for this installation" (it suggests <code>prod</code>). Run the command on the computer you installed from.</p>
<p class="muted">Lost or expired? <code id="lostCmd">factory setup reissue --deployment your-installation-name</code> issues a new one (24 hours by default).</p>
<form id="codeForm" autocomplete="off"><label for="codeInput">Setup code</label>
<input id="codeInput" name="code" placeholder="XXXXX-XXXXX-XXXXX-XXXXX" autocapitalize="characters" spellcheck="false" required maxlength="64">
<button id="codeBtn" type="submit">Continue</button> <span id="codeMsg"></span></form></section>
<section id="claimed" class="hide"><h2>This setup was started in another session</h2>
<p>Its code was already claimed and setup is not finished. Continue in the browser that started it, or replace it with a new code. A new code keeps the sign-in provider and first admin already saved:</p>
<p class="mono"><code id="claimedCmd">factory setup reissue --deployment your-installation-name</code></p></section>
<section id="used" class="hide"><h2>Already set up</h2>
<p>This setup code was used and setup finished. <a href="/">Sign in</a>. To recover access, issue a new code with <code id="usedCmd">factory setup reissue --deployment your-installation-name</code>.</p></section>
<section id="provider" class="hide"><h2>Choose how people sign in</h2>
<form id="providerForm" autocomplete="off"><label for="kind">Provider</label>
<select id="kind"><option value="google">Google</option><option value="entra">Microsoft Entra ID</option><option value="cloudflare">Cloudflare Access</option><option value="oidc">Other OpenID Connect</option></select>
<p class="muted" id="help"></p>
<label>Redirect URIs (paste every one into the provider's OAuth client)</label><p class="muted" id="redirectHint"></p><div class="mono"><span id="redirect" style="white-space:pre-wrap"></span><button class="l" type="button" id="copy">Copy</button></div>
<div id="reqs" class="muted"><b>What this provider needs</b>
<div>Scopes: <code id="reqScopes"></code></div><div>Hosts to allow: <code id="reqHosts"></code></div><div id="reqExtra"></div></div>
<label for="clientId">Client ID</label><input id="clientId" required maxlength="512">
<label for="clientSecret">Client secret</label><input id="clientSecret" type="password" autocomplete="new-password" maxlength="4096"><span class="muted" id="secretHint"></span>
<div id="issuerRow" class="hide"><label for="issuer">Issuer URL</label><input id="issuer" placeholder="https://..." maxlength="512"></div>
<div id="tenantRow" class="hide"><label for="tenant">Tenant (directory id or verified domain)</label><input id="tenant" maxlength="255"></div>
<label for="adminEmail">First admin's email</label><input id="adminEmail" type="email" required maxlength="320">
<p class="muted">You will sign in as this person to finish, so it must be an address this provider verifies.</p>
<button id="providerBtn" type="submit">Save and continue</button> <span id="providerMsg"></span></form></section>
<section id="test" class="hide"><h2>Test the sign-in</h2>
<p>Sign in as <b id="who"></b> with <b id="via"></b>. When the provider confirms that verified email, the provider goes live, that person becomes the first admin, and setup locks.</p>
<button id="testBtn" type="button">Test sign-in</button> <button class="l" type="button" id="edit">Change provider</button>
<p id="testMsg"></p>
<div id="consent" class="hide"><b>Entra admin consent needed.</b> Ask your Entra tenant admin to grant: <b id="consentPerm"></b>
<p>Send them this request:</p><p class="mono" id="consentText"></p></div></section>
</main><script nonce="${n}">${JS}</script></body></html>`;
}

/** Headers for the page: no caching, no framing, scripts only with this response's nonce, requests only to this origin. */
export function setupPageHeaders(nonce: string): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  };
}

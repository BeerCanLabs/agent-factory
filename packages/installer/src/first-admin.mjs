// First-admin setup (#865). After apply the installer mints a one-time bootstrap token, gives the deployment only its
// SHA-256 and an expiry (Terraform variables), and presents the token once to the factory's setup endpoint. The token
// lives in this process's memory only: it is never written to the deployment record, a file, the keychain or the output.
// The factory refuses the call once an admin exists, once the token is used, or after it expires; recovery after that
// needs the adopter's cloud credentials (docs/runbooks/lockout-recovery.md), never the installer.
import { createHash, randomBytes } from 'node:crypto';

export const BOOTSTRAP_WINDOW_MINUTES = 60;

export const sha256Hex = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

/** { token, sha256, expiresAt }: 256 bits from the OS random source; the expiry is UTC RFC 3339 with a Z suffix. */
export function mintBootstrapToken({ now = Date.now(), windowMinutes = BOOTSTRAP_WINDOW_MINUTES, rand = randomBytes } = {}) {
  const token = `bt_${rand(32).toString('base64url')}`;
  return { token, sha256: sha256Hex(token), expiresAt: new Date(now + windowMinutes * 60_000).toISOString() };
}

export const firstAdminEmail = (rec) => rec.identity?.admin_emails?.[0];

/** 'done' | 'pending' (a digest the factory may still accept) | 'expired' | 'none'. */
export function firstAdminState(rec, now = Date.now()) {
  const fa = rec.identity?.first_admin;
  if (fa?.state === 'done') return 'done';
  if (fa?.digest_sha256 && fa.expires_at) return Date.parse(fa.expires_at) > now ? 'pending' : 'expired';
  return 'none';
}

/** Whether an apply should mint a new token: no admin recorded yet and the adopter did not opt out. */
export function needsBootstrap(rec, { skip = false, now = Date.now() } = {}) {
  if (skip || !firstAdminEmail(rec)) return false;
  return firstAdminState(rec, now) !== 'done';
}

/**
 * #942: whether an install should issue a first-run setup code. The first admin and the sign-in provider are chosen in
 * the console's setup page now, so no admin email or provider is needed up front; only an unfinished setup.
 */
export function needsSetupCode(rec, { skip = false, now = Date.now() } = {}) {
  if (skip) return false;
  return firstAdminState(rec, now) !== 'done';
}

/** Where the owner finishes setup: the console host, else the auth host. */
export const setupPageUrl = (rec) => `https://${rec.network?.console_hostname || rec.network?.auth_hostname}/`;

/**
 * #931: the bootstrap token can set the sign-in providers only once (while none exist). Spending it with none leaves an
 * admin nobody can sign in as, and nothing out-of-band can add a provider afterwards. So a bootstrap needs at least one
 * `identity.idps` entry, or an explicit `identity.idps_later: true` for an adopter who will bring sign-in another way.
 */
export function idpProblem(rec) {
  if (rec.identity?.idps?.length || rec.identity?.idps_later === true) return undefined;
  return 'identity.idps is empty. The first-admin token can only set the sign-in providers once, so spending it with none would leave an admin nobody can sign in as. Add at least one provider to identity.idps (for example {"id":"google","clientId":"<web client id>","clientSecretRef":"<secret name under factory/<environment>/>"}), or set identity.idps_later to true to knowingly skip it, or pass --skip-first-admin. On a saved deployment: factory config set identity.idps \'<json list>\' --deployment <id>.';
}

/** Records the digest and expiry (never the token) so Terraform can pass them to the control plane. */
export function recordMinted(rec, minted, { via } = {}) {
  rec.identity.first_admin = { email: firstAdminEmail(rec), state: 'pending', digest_sha256: minted.sha256, expires_at: minted.expiresAt, ...(via ? { via } : {}) };
  return rec;
}

export function recordDone(rec, { outcome, now = Date.now() }) {
  rec.identity.first_admin = { email: firstAdminEmail(rec), state: 'done', outcome, at: new Date(now).toISOString() };
  return rec;
}

/** Terraform variables for the record: the digest and expiry only while a token may still be accepted. */
export function bootstrapTfvars(rec, now = Date.now()) {
  const fa = rec.identity?.first_admin;
  if (firstAdminState(rec, now) !== 'pending') return {};
  // #939: a setup code's digest lives in the SETUP_CODE_DIGEST secret, so a reissue needs no redeploy.
  if (fa.via === 'secret') return {};
  return { bootstrap_token_sha256: fa.digest_sha256, bootstrap_token_expires_at: fa.expires_at };
}

const RETRYABLE = new Set([404, 502, 503, 504]);

/**
 * POST the token once. Retries while the control plane is not up yet (network error, 404 before the new task is
 * serving, 502-504). Returns { outcome }: created | admin-exists | token-used. Throws on anything the adopter must act
 * on (expired, wrong token, locked, bad request), with a message that never includes the token.
 */
export async function bootstrapFirstAdmin({ apiUrl, token, email, idps, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), attempts = 30, delayMs = 10_000, say = () => {} }) {
  if (!/^https:\/\//.test(apiUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(apiUrl)) throw new Error('the bootstrap endpoint must be https');
  const url = new URL('/api/v1/setup/bootstrap', apiUrl).toString();
  const body = JSON.stringify({ token, email, ...(idps?.length ? { idps } : {}) });
  let last = 'no response';
  for (let i = 1; i <= attempts; i++) {
    let res;
    try {
      res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'error' });
    } catch (e) {
      last = `network error (${e.cause?.code || e.code || 'fetch failed'})`;
      if (i < attempts) { if (i === 1) say('waiting for the control plane to answer...'); await sleep(delayMs); continue; }
      break;
    }
    let out = {};
    try { out = await res.json(); } catch { /* not JSON */ }
    if (res.status === 200) return { outcome: 'created', adminId: out.adminId, providers: out.providers || [], setupComplete: out.setupComplete === true, idpApplied: out.idpApplied === true };
    if (RETRYABLE.has(res.status)) { last = `HTTP ${res.status}`; if (i < attempts) { if (i === 1) say('waiting for the control plane to answer...'); await sleep(delayMs); continue; } break; }
    if (res.status === 409 && out.error === 'bootstrap_closed') return { outcome: 'admin-exists' };
    if (res.status === 409 && out.error === 'bootstrap_token_used') return { outcome: 'token-used' };
    if (res.status === 410) throw new Error('the bootstrap token expired before it was used; re-run `factory install --deployment <id>` to mint a new one');
    if (res.status === 403) throw new Error('the factory refused the bootstrap token');
    if (res.status === 429) throw new Error('the factory locked the bootstrap route after repeated failures; wait, then re-run `factory install --deployment <id>`');
    throw new Error(`the factory rejected the bootstrap request (HTTP ${res.status}${out.error ? `: ${out.error}` : ''}${out.message ? ` — ${out.message}` : ''})`);
  }
  throw new Error(`the control plane did not answer the bootstrap request (${last}); re-run \`factory install --deployment <id>\` to try again with a new token`);
}

/** Status lines for `factory status`: endpoints, whether they answer, egress mode, and the admin identity. */
export async function statusLines(rec, { fetchImpl = globalThis.fetch, now = Date.now(), timeoutMs = 8000 } = {}) {
  const lines = [];
  const n = rec.network || {};
  const probe = async (name, host, path, accept) => {
    try {
      const r = await fetchImpl(`https://${host}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      lines.push({ name: `${name} https://${host}`, ok: accept.includes(r.status), detail: `HTTP ${r.status}${r.status === 401 ? ' (answers; sign-in required)' : ''}` });
    } catch (e) {
      lines.push({ name: `${name} https://${host}`, ok: false, detail: `no answer (${e.cause?.code || e.name || 'error'})` });
    }
  };
  // The control plane answers an anonymous /healthz with 401: that proves the process is up behind the load balancer.
  await probe('api', n.api_hostname, '/healthz', [200, 401]);
  await probe('auth', n.auth_hostname, '/login', [200, 302, 401]);
  lines.push({ name: 'egress mode', ok: true, detail: n.egress_mode || 'unset' });
  const email = firstAdminEmail(rec);
  const st = firstAdminState(rec, now);
  const fa = rec.identity?.first_admin;
  const console = fa?.via === 'secret';
  const detail = {
    done: `${email || fa?.email || 'admin'} — ${fa?.outcome === 'admin-exists' ? 'an admin already existed' : fa?.outcome === 'console' ? 'set up in the console (setup locked)' : 'created through the one-time bootstrap token'}${fa?.at ? ` (${fa.at})` : ''}`,
    pending: console
      ? `setup code issued, setup not finished; open ${setupPageUrl(rec)} (code expires ${rec.identity?.setup_code?.expires_at ?? fa?.expires_at})`
      : `${email} — token issued, not used yet; expires ${fa?.expires_at}`,
    expired: console
      ? `the setup code expired before setup finished; \`factory setup reissue --deployment ${rec.deployment_id}\``
      : `${email} — the bootstrap token expired unused; re-run \`factory install --deployment ${rec.deployment_id}\``,
    none: `${email || '(none)'} — no bootstrap recorded`,
  }[st];
  lines.push({ name: 'first admin', ok: st === 'done' || st === 'pending', detail });
  return lines;
}

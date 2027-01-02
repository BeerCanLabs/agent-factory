/**
 * E5.1b (#316): install an agent's GitHub App on the orgs an admin picks, and mint short-lived installation keys.
 *
 *   POST /api/v1/keymaster/agents/:agentId/github-app/installations   credentials.agent.set: { orgs, replace? } → install links
 *                                                                        (orgs are added to the chosen list unless replace)
 *   POST /api/v1/gatekeeper-egress/github-app/token                      gatekeeper-egress only: { runId, agentId, org? }
 *                                                                        (no org: the original app's only chosen org, GAP-256;
 *                                                                        owners with their own app never count, #522 B1)
 *
 * The chosen orgs are recorded (not secret) beside the registry. A key is minted only for a chosen org and a live run
 * of that agent, from the app key the manifest flow stored (E5.1a); it is returned to the gatekeeper-egress only
 * and redacted everywhere. Each request mints a new key (#506, GAP-292). The key is not reused. An installation id
 * may be remembered until the app is replaced or GitHub refuses it.
 */
import http from 'node:http';
import { createSign } from 'node:crypto';
import { isTerminal } from '@beercanlabs/factory-property-manager';
import { redactSecrets } from '@beercanlabs/factory-ledger';
import { requirePrivilege, json, readJson, type FactoryState } from './app.js';
import { githubAppSecretNames } from './github-app-names.js';
import { agentPath, readSecret, readSecretCached, registerAppSetupProvider } from './app-setup-providers.js';
import { defaultOwner, legacyOrgs, ownerApp, ownerApps, readAppRecord, writeAppRecord } from './github-app-owners.js';

const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const MAX_ORGS = 50;
/** At most this many pages of 100 repos are read per owner; more is reported as `truncated`. */
const INSTALLED_REPO_PAGES = 10;

const apiBase = (s: FactoryState) => (s.githubApiBase ?? 'https://api.github.com').replace(/\/$/, '');
const webBase = (s: FactoryState) => (s.githubWebBase ?? 'https://github.com').replace(/\/$/, '');
/**
 * The owners (orgs or user accounts) keys may be minted for: the ones an admin chose for the agent's original app plus
 * every owner with its own app (multi-owner apps). Empty when none.
 */
export function chosenOrgs(state: FactoryState, agentId: string): string[] {
  const rec = readAppRecord(state, agentId);
  const out: string[] = [];
  for (const o of [...rec.orgs, ...Object.keys(rec.owners)]) if (!out.some((x) => x.toLowerCase() === o.toLowerCase())) out.push(o);
  return out;
}

/** A GitHub App JWT (RS256), valid ten minutes and backdated one for clock skew. */
export function appJwt(appId: string, pem: string, now = Date.now()): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const iat = Math.floor(now / 1000) - 60;
  const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat, exp: iat + 600, iss: appId })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(pem).toString('base64url')}`;
}

/** GitHub's own error message is kept only when it is shorter than this. */
const MAX_GITHUB_MESSAGE = 200;

/**
 * GAP-434: redact text that came back from GitHub. Every known secret value (S1 backstop) plus the call's own key and
 * JWT become `***`; anything shaped like a PEM block or a JWT is masked too, and control characters are removed so the
 * text stays on one log line.
 */
export function redactGithubText(state: FactoryState, text: string, extra: ReadonlyArray<string | undefined> = []): string {
  const known = [...(state.secretValues ?? []), ...extra.filter((v): v is string => typeof v === 'string')];
  return redactSecrets(text, known)
    .replace(/-----BEGIN[^-]*-----[\s\S]*?(?:-----END[^-]*-----|$)/g, '***')
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g, '***')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
}

/** GAP-434: why GitHub refused a call: its status and, when short, its own redacted `message`. Never a header or key. */
export type GithubCause = { githubStatus: number; githubMessage?: string };
export async function githubCause(state: FactoryState, r: Response, extra: ReadonlyArray<string | undefined> = []): Promise<GithubCause> {
  let message: unknown;
  try {
    message = ((await r.json()) as { message?: unknown } | null)?.message;
  } catch {
    message = undefined;
  }
  const text = typeof message === 'string' && message.length < MAX_GITHUB_MESSAGE ? redactGithubText(state, message, extra) : '';
  return { githubStatus: r.status, ...(text ? { githubMessage: text } : {}) };
}

/** GAP-434: one line for a log: `answered 403: <message>`. */
export const describeCause = (c: GithubCause): string => `answered ${c.githubStatus}${c.githubMessage ? `: ${c.githubMessage}` : ''}`;

/** GAP-434: a thrown error by its class and code only. Its message is never used: it could quote a key or a JWT. */
export function thrownCause(err: unknown): string {
  const safe = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(v) ? v : undefined);
  const e = err as { name?: unknown; code?: unknown; cause?: { name?: unknown; code?: unknown } } | undefined;
  const name = safe(e?.name) ?? (err instanceof Error ? 'Error' : typeof err);
  const code = safe(e?.code) ?? safe(e?.cause?.code);
  const inner = safe(e?.cause?.name);
  return [name, code ?? (inner && inner !== name ? inner : undefined)].filter(Boolean).join(' ');
}

type MintResult = { ok: true; token: string; expiresAt: string } | { ok: false; status: number; error: string; githubStatus?: number };
/** #501: installation ids per agent, org and app id. Stable while the app stays installed; dropped on any refusal. */
const installations = new WeakMap<FactoryState, Map<string, number>>();
/** Each app's name on GitHub now, by the name of its id secret. */
const liveSlugs = new WeakMap<FactoryState, Map<string, { at: number; asking: Promise<void>; slug?: string }>>();
const LIVE_SLUG_MS = 10 * 60_000;
const LIVE_SLUG_RETRY_MS = 60_000;
/** GitHub counts a webhook as failed after 10 seconds, so its delivery waits no longer than this for a name. */
const LIVE_SLUG_WAIT_MS = 2_000;

/**
 * K3, GAP-269 (#504): one generation per agent. An in-flight mint writes its installation id only when this is still
 * the generation it started with. There is no minted-token cache (#506). This is not a second secret-cache counter.
 */
const mintGenerations = new WeakMap<FactoryState, Map<string, number>>();
/** #501: each GitHub call gets its own limit, so a stalled call ends instead of hanging the mint. */
export const GITHUB_CALL_TIMEOUT_MS = 8_000;
/** #501: how long the token route waits for a mint; under the gatekeeper-egress's 10 s call limit. */
export const TOKEN_ROUTE_DEADLINE_MS = 8_000;

function mintGeneration(state: FactoryState, agentId: string): number {
  return mintGenerations.get(state)?.get(agentId) ?? 0;
}

/**
 * K3, GAP-269 (#504), GAP-292 (#506): drop this agent's remembered installation ids and bump the mint generation.
 * There is no shared mint and no stored installation token. A mint already in flight still returns its key to its
 * own caller, and does not write its installation id back. The next request mints from the app that is stored now.
 */
export function invalidateGithubApp(state: FactoryState, agentId: string): void {
  const gens = mintGenerations.get(state) ?? new Map<string, number>();
  mintGenerations.set(state, gens);
  gens.set(agentId, (gens.get(agentId) ?? 0) + 1);
  for (const o of [undefined, ...ownerApps(state, agentId).map((x) => x.owner)]) liveSlugs.get(state)?.delete(githubAppSecretNames(agentId, o).id);
  const prefix = `${agentId}/`;
  const ids = installations.get(state);
  if (!ids) return;
  for (const k of [...ids.keys()]) if (k.startsWith(prefix)) ids.delete(k);
}

const mapOf = <V>(m: WeakMap<FactoryState, Map<string, V>>, s: FactoryState): Map<string, V> => {
  const v = m.get(s) ?? new Map<string, V>();
  m.set(s, v);
  return v;
};

/** Mint an installation key for one request. Nothing is shared and nothing is reused. Errors carry codes only, never key material. */
export async function mintInstallationToken(state: FactoryState, agentId: string, org: string): Promise<MintResult> {
  const lower = org.toLowerCase();
  if (!chosenOrgs(state, agentId).some((o) => o.toLowerCase() === lower)) return { ok: false, status: 403, error: 'org_not_chosen' };
  // The key names which app serves this owner, so a lookup for the original app is not reused once the owner
  // gets its own app. The installation token itself is never stored.
  const key = `${agentId}/${lower}/${ownerApp(state, agentId, org) ? 'owner' : 'legacy'}`;
  return mint(state, agentId, org, key).catch((err): MintResult => {
    console.warn(`[github-app] token ${agentId}/${org}: github_unavailable (${thrownCause(err)})`);
    return { ok: false, status: 502, error: 'github_unavailable' };
  });
}

async function mint(state: FactoryState, agentId: string, org: string, key: string): Promise<MintResult> {
  // Captured before any await. A replacement during this mint skips the installation-id write below.
  const gen = mintGeneration(state, agentId);
  const stillCurrent = () => mintGeneration(state, agentId) === gen;
  const t0 = Date.now();
  const phases: string[] = [];
  const lap = (name: string, since: number) => (phases.push(`${name} ${Date.now() - since} ms`), Date.now());
  const done = (out: MintResult, cause?: string): MintResult => {
    // #501: one line per mint: agent, org, outcome and where the time went. Never a key or key material.
    // GAP-434: a failure says why (GitHub's status and short redacted message, or a thrown error's class and code).
    console.log(`[github-app] token ${agentId}/${org}: ${out.ok ? 'minted' : out.error} in ${Date.now() - t0} ms (${phases.join(', ')})${cause ? `; ${cause}` : ''}`);
    return out;
  };
  // Multi-owner apps: the owner's own app when it has one, else the agent's original app.
  const own = ownerApp(state, agentId, org);
  const read = async (names: ReturnType<typeof githubAppSecretNames>) =>
    // #501: both app secrets at once, through the short-lived secret cache (each uncached read spawns the AWS CLI).
    Promise.all([readSecretCached(state, names.id), readSecretCached(state, names.privateKey)]);
  let [appId, pem] = own ? await read(githubAppSecretNames(agentId, own.owner)) : [undefined, undefined];
  if (own && (!appId || !pem)) {
    // Jury #522 N2: an owner recorded without its app's key is not a normal state; say so (names only, never values).
    console.warn(`[github-app] token ${agentId}/${org}: ${own.owner} is recorded with its own app but ${githubAppSecretNames(agentId, own.owner).id} or its key is missing; using the agent's original app`);
  }
  if (!appId || !pem) [appId, pem] = await read(githubAppSecretNames(agentId));
  let t = lap('secrets', t0);
  if (!appId || !pem) return done({ ok: false, status: 428, error: 'github_app_missing' });
  const instKey = `${key}/${appId}`;
  const known = mapOf(installations, state);
  let jwt: string | undefined;
  try {
    jwt = appJwt(appId, pem);
    const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${jwt}` };
    let id = known.get(instKey);
    if (id === undefined) {
      // An org's installation, or a personal account's (`/users/:login/installation`): the owner's recorded type
      // decides; an owner of the original app has no recorded type, so a 404 for an org is retried as a user.
      const at = (kind: 'orgs' | 'users') => fetch(`${apiBase(state)}/${kind}/${encodeURIComponent(org)}/installation`, { headers, signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS) });
      let inst = await at(own?.type === 'user' ? 'users' : 'orgs');
      if (inst.status === 404 && !own) inst = await at('users');
      t = lap('installation', t);
      if (inst.status === 404) return done({ ok: false, status: 428, error: 'not_installed' });
      if (!inst.ok) {
        const c = await githubCause(state, inst, [pem, jwt]);
        return done({ ok: false, status: 502, error: 'github_unavailable', githubStatus: c.githubStatus }, `installation lookup ${describeCause(c)}`);
      }
      const body = (await inst.json()) as { id?: unknown };
      if (typeof body.id !== 'number') return done({ ok: false, status: 502, error: 'github_unavailable' });
      id = body.id;
    } else t = lap('installation cached', t);
    const tok = await fetch(`${apiBase(state)}/app/installations/${id}/access_tokens`, { method: 'POST', headers, signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS) });
    lap('token', t);
    if (tok.status !== 201) {
      // A failed mint of the current app forgets a stale installation id. A mint of the app just replaced does not
      // touch an id a newer mint may have stored under the same key.
      if (stillCurrent()) known.delete(instKey);
      const c = await githubCause(state, tok, [pem, jwt]);
      return done({ ok: false, status: 502, error: 'github_unavailable', githubStatus: c.githubStatus }, `access token ${describeCause(c)}`);
    }
    const { token, expires_at } = (await tok.json()) as { token?: unknown; expires_at?: unknown };
    if (typeof token !== 'string' || typeof expires_at !== 'string') return done({ ok: false, status: 502, error: 'github_unavailable' });
    state.secretValues.add(token);
    // #506: the token is returned to this caller only. It is not stored for a later request.
    if (stillCurrent()) known.set(instKey, id);
    return done({ ok: true, token, expiresAt: expires_at });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return done({ ok: false, status: timedOut ? 504 : 502, error: timedOut ? 'github_timeout' : 'github_unavailable' }, thrownCause(err));
  }
}

/**
 * #501, #506: a mint bounded by the route deadline. This request gets a 504 when the mint outlasts it.
 * The mint is not cancelled, and its key is not stored for a later request. The next request mints again.
 * A replacement while it runs (#504) still lets this caller finish, and that installation id is not stored.
 */
async function mintWithin(state: FactoryState, agentId: string, org: string, ms: number): Promise<MintResult> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<MintResult>((resolve) => {
    timer = setTimeout(() => {
      console.error(`[github-app] token ${agentId}/${org}: not ready after ${ms} ms; this request stops waiting and the key is not reused`);
      resolve({ ok: false, status: 504, error: 'github_app_token_slow' });
    }, ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([mintInstallationToken(state, agentId, org), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The app as GitHub has it now (GET /app, signed with the app's key). An app can be renamed there, and a link with its old
 * name is a 404. `deleted`: GitHub says that it knows no app of this id any more (GAP-579). Undefined
 * when there is no key or GitHub does not answer.
 */
export async function readGithubApp(state: FactoryState, agentId: string, names: ReturnType<typeof githubAppSecretNames>): Promise<{ slug?: string; deleted?: true; permissions: Record<string, string>; events: string[] } | undefined> {
  const [appId, pem] = await Promise.all([readSecretCached(state, names.id), readSecretCached(state, names.privateKey)]);
  if (!appId || !pem) return undefined;
  let jwt: string | undefined;
  try {
    jwt = appJwt(appId, pem);
    const r = await fetch(`${apiBase(state)}/app`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${jwt}` },
      signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS),
    });
    if (!r.ok) {
      const cause = await githubCause(state, r, [pem, jwt]);
      console.warn(`[keymaster] github-app ${agentId}: GitHub GET /app ${describeCause(cause)}`);
      // Any other 404, such as a proxy's, says nothing about the app.
      return r.status === 404 && /\b(integration|app) not found\b/i.test(cause.githubMessage ?? '') ? { deleted: true, permissions: {}, events: [] } : undefined;
    }
    const body = (await r.json()) as { slug?: unknown; permissions?: unknown; events?: unknown };
    const permissions: Record<string, string> = {};
    if (body.permissions && typeof body.permissions === 'object') {
      for (const [k, v] of Object.entries(body.permissions as Record<string, unknown>)) if (typeof v === 'string') permissions[k] = v;
    }
    const events = Array.isArray(body.events) ? body.events.filter((e): e is string => typeof e === 'string') : [];
    const slug = typeof body.slug === 'string' && /^[a-z0-9][a-z0-9-]{0,99}$/.test(body.slug) ? body.slug : undefined;
    return { ...(slug ? { slug } : {}), permissions, events };
  } catch (err) {
    console.warn(`[keymaster] github-app ${agentId}: GitHub GET /app failed (${thrownCause(err)})`);
    return undefined;
  }
}

/** The app's name for a link: GitHub's answer now, the stored one only when GitHub does not answer. */
export async function appSlugNow(state: FactoryState, agentId: string, names: ReturnType<typeof githubAppSecretNames>, stored: string): Promise<string> {
  return (await readGithubApp(state, agentId, names))?.slug ?? stored;
}

/**
 * Every name an app's own comments and labels can carry: the stored one and the one it has on GitHub now. An app renamed
 * there signs with its new name, and an agent that does not know that name is woken by its own work. Asked at most every
 * 10 minutes, or every minute while GitHub does not answer.
 */
export async function appSlugsKnown(state: FactoryState, agentId: string, names: ReturnType<typeof githubAppSecretNames>, stored: string): Promise<string[]> {
  let cache = liveSlugs.get(state);
  if (!cache) liveSlugs.set(state, (cache = new Map()));
  let hit = cache.get(names.id);
  if (!hit || Date.now() - hit.at > LIVE_SLUG_MS) {
    // The last name known stays until GitHub gives another: a failed read must not make the agent forget itself.
    const fresh: { at: number; asking: Promise<void>; slug?: string } = { at: Date.now(), asking: Promise.resolve(), ...(hit?.slug ? { slug: hit.slug } : {}) };
    fresh.asking = readGithubApp(state, agentId, names).catch(() => undefined).then((app) => {
      if (app?.slug) fresh.slug = app.slug;
      else fresh.at = Date.now() - LIVE_SLUG_MS + LIVE_SLUG_RETRY_MS;
    });
    hit = fresh;
    cache.set(names.id, fresh);
  }
  if (!hit.slug) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([hit.asking, new Promise<void>((done) => { timer = setTimeout(done, LIVE_SLUG_WAIT_MS); })]);
    clearTimeout(timer);
  }
  const live = hit.slug;
  return live && live !== stored ? [stored, live] : [stored];
}

/** The page where an app is installed, or more repos are added to it. */
export const appInstallUrl = (state: FactoryState, slug: string): string => `${webBase(state)}/apps/${encodeURIComponent(slug)}/installations/new`;

/** Handles the install and token routes. Returns false when the path is not one of them. */
export async function handleGitHubAppInstall(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const inst = path.match(/^\/api\/v1\/keymaster\/agents\/([a-z0-9-]+)\/github-app\/installations$/);
  if (inst && req.method === 'GET') {
    // BF-12 (fleet installer / product portal): which repos the agent's App is installed on, per chosen owner. Reads
    // GitHub with a short-lived installation key that never leaves this handler; the answer holds names only.
    const agentId = inst[1];
    const principal = await requirePrivilege(req, res, state, 'credentials.agent.read', { agentId });
    if (!principal) return true;
    if (!state.agents.has(agentId)) return json(res, 404, { error: 'not_found' }), true;
    const legacySlug = await readSecret(state, githubAppSecretNames(agentId).slug);
    const owners = chosenOrgs(state, agentId);
    // The App's own name, permissions and events (GET /app, signed with the app key), once per app; never the key itself.
    const apps = new Map<string, ReturnType<typeof readGithubApp>>();
    const appInfo = (names: ReturnType<typeof githubAppSecretNames>) => {
      if (!apps.has(names.id)) apps.set(names.id, readGithubApp(state, agentId, names));
      return apps.get(names.id)!;
    };
    const out = await Promise.all(owners.map(async (org) => {
      const own = ownerApp(state, agentId, org);
      const stored = (own ? await readSecret(state, githubAppSecretNames(agentId, own.owner).slug) : undefined) ?? legacySlug;
      const app = await appInfo(own ? githubAppSecretNames(agentId, own.owner) : githubAppSecretNames(agentId));
      // GAP-579: an app deleted on GitHub has no page to install it from. Starting a new one replaces it.
      if (app?.deleted) return { org, ...(stored ? { app: stored } : {}), installed: false, deleted: true, error: 'app_deleted' };
      const slug = app?.slug ?? stored;
      const installUrl = slug ? appInstallUrl(state, slug) : undefined;
      const base = { org, ...(slug ? { app: slug, installUrl } : {}), ...(app ? { permissions: app.permissions, events: app.events } : {}) };
      const minted = await mintInstallationToken(state, agentId, org);
      if (!minted.ok) return { ...base, installed: false, error: minted.error, ...(minted.githubStatus ? { githubStatus: minted.githubStatus } : {}) };
      const repos: string[] = [];
      let selection: string | undefined;
      let truncated = false;
      try {
        for (let page = 1; ; page++) {
          const r = await fetch(`${apiBase(state)}/installation/repositories?per_page=100&page=${page}`, {
            headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${minted.token}` },
            signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS),
          });
          if (!r.ok) {
            const c = await githubCause(state, r, [minted.token]);
            console.warn(`[keymaster] github-app installations ${agentId}/${org}: GitHub GET /installation/repositories ${describeCause(c)}`);
            return { ...base, installed: true, error: 'github_unavailable', githubStatus: c.githubStatus };
          }
          const body = (await r.json()) as { total_count?: number; repository_selection?: string; repositories?: Array<{ full_name?: unknown }> };
          selection ??= typeof body.repository_selection === 'string' ? body.repository_selection : undefined;
          const list = Array.isArray(body.repositories) ? body.repositories : [];
          for (const repo of list) if (typeof repo.full_name === 'string') repos.push(repo.full_name);
          if (list.length < 100 || (typeof body.total_count === 'number' && repos.length >= body.total_count)) break;
          if (page >= INSTALLED_REPO_PAGES) { truncated = true; break; }
        }
      } catch (err) {
        console.warn(`[keymaster] github-app installations ${agentId}/${org}: GitHub GET /installation/repositories failed (${thrownCause(err)})`);
        return { ...base, installed: true, error: 'github_unavailable' };
      }
      return { ...base, installed: true, ...(selection ? { repositorySelection: selection } : {}), repositories: repos, ...(truncated ? { truncated: true } : {}) };
    }));
    res.setHeader('Cache-Control', 'no-store');
    json(res, 200, { agentId, configured: Boolean(legacySlug) || ownerApps(state, agentId).length > 0, owners: out });
    return true;
  }
  if (inst && req.method === 'POST') {
    const agentId = inst[1];
    const principal = await requirePrivilege(req, res, state, 'credentials.agent.set', { agentId });
    if (!principal) return true;
    if (!state.agents.has(agentId)) return json(res, 404, { error: 'not_found' }), true;
    const b = await readJson(req);
    const orgs = Array.isArray(b.orgs) ? [...new Set(b.orgs.filter((o): o is string => typeof o === 'string'))] : [];
    if (!orgs.length || orgs.length > MAX_ORGS || !orgs.every((o) => ORG.test(o))) return json(res, 400, { error: 'orgs_invalid', message: `send {"orgs": ["org", ...]}, 1 to ${MAX_ORGS} GitHub org or user names` }), true;
    const legacySlug = await readSecret(state, githubAppSecretNames(agentId).slug);
    const slugFor = async (org: string) => {
      const own = ownerApp(state, agentId, org);
      return (own ? await readSecret(state, githubAppSecretNames(agentId, own.owner).slug) : undefined) ?? legacySlug;
    };
    const slugs = await Promise.all(orgs.map(slugFor));
    if (slugs.some((x) => !x)) return json(res, 428, { error: 'github_app_missing', message: 'create the agent\'s GitHub App first' }), true;
    const rec = readAppRecord(state, agentId);
    // Merged into the chosen list (never replaces it, nor touches owner apps) unless the admin sends replace:true.
    const kept = b.replace === true ? [] : rec.orgs;
    const merged = [...kept];
    for (const o of orgs) if (!merged.some((x) => x.toLowerCase() === o.toLowerCase())) merged.push(o);
    if (merged.length > MAX_ORGS) return json(res, 400, { error: 'orgs_invalid', message: `at most ${MAX_ORGS} orgs` }), true;
    if (!writeAppRecord(state, agentId, { ...rec, orgs: merged, by: principal.actor, at: new Date().toISOString() })) return json(res, 503, { error: 'no_registry_dir' }), true;
    state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'GITHUB_APP_ORGS_CHOSEN', actor: principal.actor, orgs: merged });
    const live = await Promise.all(orgs.map((org, i) => appSlugNow(state, agentId, githubAppSecretNames(agentId, ownerApp(state, agentId, org)?.owner), slugs[i]!)));
    json(res, 200, { agentId, orgs: orgs.map((org, i) => ({ org, installUrl: appInstallUrl(state, live[i]!) })), chosen: merged });
    return true;
  }

  if (path === '/api/v1/gatekeeper-egress/github-app/token' && req.method === 'POST') {
    // Exclusive to the gatekeeper-egress, like connection tokens (K3): an admin token is not enough.
    if (!(await requirePrivilege(req, res, state, 'egress.connections.token'))) return true;
    const b = await readJson(req);
    const runId = typeof b.runId === 'string' ? b.runId : undefined;
    const agentId = typeof b.agentId === 'string' ? b.agentId : undefined;
    // GAP-256: a GraphQL call has no owner in its path. Without an org, the original app's only chosen org is used; with
    // two or more there is no safe guess, so the call keeps the route's own credential. Jury #522 B1: owners with their
    // own app never count here (even when also in the chosen list), so adding them keeps the original default.
    // An agent with no original-app org and exactly one owner app still defaults to that one owner (no ambiguity).
    const legacy = typeof agentId === 'string' ? legacyOrgs(state, agentId) : [];
    // #523 R1: once every original-app org has moved to its own app, the owner recorded as the default (the last one
    // migrated) is the default, so two or more owner apps no longer make a no-org call ambiguous.
    const recordedDefault = typeof agentId === 'string' && !legacy.length ? defaultOwner(state, agentId) : undefined;
    const fallback = legacy.length || typeof agentId !== 'string' ? legacy : recordedDefault ? [recordedDefault] : chosenOrgs(state, agentId);
    const org = b.org === undefined ? (fallback.length === 1 ? fallback[0] : undefined) : typeof b.org === 'string' && ORG.test(b.org) ? b.org : undefined;
    if (!runId || !agentId) return json(res, 400, { error: 'runId, agentId, org required' }), true;
    if (!org) return json(res, b.org === undefined ? 409 : 400, { error: b.org === undefined ? 'org_ambiguous' : 'runId, agentId, org required' }), true;
    const run = state.runs.get(runId);
    // #334: a helper run borrows its parent's app key (the gatekeeper keeps it read-only), only while both runs are live.
    const parentRun = run?.parentAgentId === agentId && run.parentRunId ? state.runs.get(run.parentRunId) : undefined;
    const own = run?.agentId === agentId;
    const borrowed = Boolean(parentRun && !isTerminal(parentRun.state));
    if (!run || (!own && !borrowed) || isTerminal(run.state)) return json(res, 403, { error: 'run_not_live' }), true;
    const out = await mintWithin(state, agentId, org, state.githubAppTokenDeadlineMs ?? TOKEN_ROUTE_DEADLINE_MS);
    if (!out.ok) return json(res, out.status, { error: out.error }), true;
    res.setHeader('Cache-Control', 'no-store');
    json(res, 200, { accessToken: out.token, expiresAt: out.expiresAt, org });
    return true;
  }
  return false;
}

// E5.3: GitHub through the shared setup pattern; its routes above and in github-app-setup.ts are unchanged.
registerAppSetupProvider({
  id: 'github',
  title: 'GitHub App',
  steps: (_s, agentId) => [
    { id: 'create', manual: false, text: 'Create this agent\'s own GitHub App from a prefilled manifest (optionally under an org), then approve it on GitHub. The factory stores its key.', action: { kind: 'browser-post', path: agentPath(agentId, 'github-app/start'), input: 'org', postField: 'manifest' } },
    { id: 'create-owner', manual: false, text: 'Optional: create an additional app for one more owner (an org or your personal account), so its repos get keys from their own app. The agent\'s other apps are kept.', action: { kind: 'browser-post', path: agentPath(agentId, 'github-app/start'), input: 'owner', postField: 'manifest' } },
    { id: 'orgs', manual: false, text: 'Choose the orgs the app is for (comma-separated, added to the ones already chosen). Keys are minted only for these and for owners with their own app.', action: { kind: 'list', path: agentPath(agentId, 'github-app/installations'), input: 'orgs' } },
    { id: 'install', manual: true, text: 'Open the install link and install the app on each chosen org.' },
  ],
  async status(state, agentId) {
    const slug = await readSecret(state, githubAppSecretNames(agentId).slug);
    const links: Array<{ label: string; url: string }> = slug ? [{ label: 'Install the app on an org', url: appInstallUrl(state, await appSlugNow(state, agentId, githubAppSecretNames(agentId), slug)) }] : [];
    // Multi-owner apps: one install link per owner app, for that owner.
    for (const o of ownerApps(state, agentId)) {
      const s = await readSecret(state, githubAppSecretNames(agentId, o.owner).slug);
      if (!s) continue;
      const now = await appSlugNow(state, agentId, githubAppSecretNames(agentId, o.owner), s);
      links.push({ label: `Install ${now} on ${o.owner} (${o.type})`, url: appInstallUrl(state, now) });
    }
    return links.length ? { configured: true, links } : { configured: false };
  },
});

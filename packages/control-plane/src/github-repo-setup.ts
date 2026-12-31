/**
 * GAP-572: a person signs in at GitHub once, and one repo gets the GitHub Apps of the agents that work in it. The repo is
 * created first when that is asked. After this the agents use only their own apps.
 *
 *   GET  /api/v1/keymaster/agents/:agentId/github-app/repo-setup?org=     agents.wake: { ready } or { ready:false, missing }
 *   POST /api/v1/keymaster/agents/:agentId/github-app/repo-setup/start    agents.wake: → { authorizeUrl, state }
 *   POST /api/v1/keymaster/github-app/repo-setup/finish                   agents.wake: { code, state } → what was done
 *
 * The sign-in is the factory's OAuth path (connections.ts) with the approved system `github-sign-in`: its addresses, its
 * client (the agent's own GitHub App), and the one add-on that may use it with that add-on's agents (`forAddon`). GitHub decides what the person may
 * do. The factory runs no agent here.
 */
import http from 'node:http';
import type { Principal } from '@beercanlabs/factory-auth';
import type { OAuthClient, UserOAuthProvider } from '@beercanlabs/factory-keymaster';
import { payloadHash } from '@beercanlabs/factory-ledger';
import { identify, json, readJson, requirePrivilege, type FactoryState } from './app.js';
import { isAddonPage, signedInThrough } from './addons.js';
import { readSecretCached } from './app-setup-providers.js';
import { getConnections, readSignIn, startSignIn, withSignIn } from './connections.js';
import { GITHUB_CALL_TIMEOUT_MS, appJwt, chosenOrgs, thrownCause } from './github-app-install.js';
import { githubAppSecretNames } from './github-app-names.js';
import { OWNER, ownerApp } from './github-app-owners.js';

/** The approved system that describes this sign-in. */
export const GITHUB_SIGN_IN = 'github-sign-in';
/** GitHub takes longer to create a repo than to answer anything else. */
const CREATE_TIMEOUT_MS = 20_000;
/** Repos a finish is working on now. One process writes for the factory at a time (LG1), so memory is enough. */
const working = new Set<string>();

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.+$)[A-Za-z0-9._-]{1,100}$/;
const TOPIC = /^[a-z0-9][a-z0-9-]{0,49}$/;
const CODE = /^[A-Za-z0-9_-]{1,200}$/;

type Create = { visibility: 'private' | 'internal' | 'public'; description: string; template: string | null; topics: string[] };
type Ask = { repo: string; create?: Create; apps: string[] };
type AppResult = { agentId: string; result: 'added' | 'already' | 'not-installed' | 'refused' };
type Outcome = { repo: string; login?: string; createdNow: boolean; madeEarlier: boolean; admin: boolean; apps: AppResult[]; code?: string; ssoUrl?: string };
type Repo = { id: number; topics?: string[]; permissions?: { admin?: boolean } };

/** Why GitHub's side stopped: a code of the contract, never GitHub's text. */
class Refusal extends Error {
  constructor(readonly code: string, readonly ssoUrl?: string) {
    super(code);
  }
}

// ---- GitHub -------------------------------------------------------------------------------------

type Answer = { status: number; body: any; headers: Headers };

/** One call. A redirect is an answer and is not followed: it is how GitHub names a repo that has moved. */
async function github(state: FactoryState, method: string, path: string, authorization: string, body?: unknown, timeoutMs = GITHUB_CALL_TIMEOUT_MS): Promise<Answer> {
  try {
    const r = await fetch(`${(state.githubApiBase ?? 'https://api.github.com').replace(/\/$/, '')}${path}`, {
      method,
      redirect: 'manual',
      headers: { accept: 'application/vnd.github+json', authorization, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: r.status, body: await r.json().catch(() => undefined), headers: r.headers };
  } catch (err) {
    console.warn(`[github-repo-setup] GitHub did not answer a ${method} (${thrownCause(err)})`);
    throw new Refusal('github_unavailable');
  }
}

/** A call as the person. What means the same on every call is thrown: an outage, a rate limit, single sign-on. */
async function asPerson(state: FactoryState, token: string, method: string, path: string, body?: unknown, timeoutMs?: number): Promise<Answer> {
  const r = await github(state, method, path, `Bearer ${token}`, body, timeoutMs);
  const limited = r.status === 429 || (r.status === 403 && (r.headers.has('retry-after') || r.headers.get('x-ratelimit-remaining') === '0'));
  if (r.status >= 500 || r.status === 401 || limited) throw new Refusal('github_unavailable');
  const sso = r.status === 403 ? /^required; *url=(\S+)/i.exec(r.headers.get('x-github-sso') ?? '') : null;
  if (sso) throw new Refusal('sso_required', sso[1]);
  return r;
}

type Installation = { id: number; client_id?: string; permissions?: Record<string, string>; suspended_at?: string | null };

/** An agent's GitHub App on the organization, read with the app's own key. Undefined when it is not there. */
async function installationOf(state: FactoryState, agentId: string, org: string): Promise<{ installation: Installation; auth: string } | undefined> {
  if (!chosenOrgs(state, agentId).some((o) => o.toLowerCase() === org.toLowerCase())) return undefined;
  const names = githubAppSecretNames(agentId, ownerApp(state, agentId, org)?.owner);
  const [appId, pem] = await Promise.all([readSecretCached(state, names.id), readSecretCached(state, names.privateKey)]);
  if (!appId || !pem) return undefined;
  const auth = `Bearer ${appJwt(appId, pem)}`;
  const r = await github(state, 'GET', `/orgs/${encodeURIComponent(org)}/installation`, auth);
  if (r.status === 404) return undefined;
  if (r.status !== 200 || typeof r.body?.id !== 'number') throw new Refusal('github_unavailable');
  return { installation: r.body, auth };
}

/** What the sign-in still lacks for this organization. Empty: ready. */
async function missingFor(state: FactoryState, client: OAuthClient | undefined, agentId: string, org: string): Promise<string[]> {
  const installation = (await installationOf(state, agentId, org))?.installation;
  const missing: string[] = [];
  // The stored client must be the one of the app that serves this organization.
  if (!client || (installation?.client_id && installation.client_id !== client.client_id)) missing.push('client_secret');
  if (!installation || installation.suspended_at) missing.push('org');
  else if (installation.permissions?.installation_repositories !== 'write' || installation.permissions.administration !== 'write') missing.push('permission');
  return missing;
}

// ---- the work, as the person --------------------------------------------------------------------

/** How a repo this step created is known again when its topics could not be set: a hash in the ledger, no more. */
const createdHash = (id: number, create: Create) => payloadHash({ repo: id, topics: [...create.topics].sort() });
const isAdmin = (r: Repo) => r.permissions?.admin === true;

async function setUp(state: FactoryState, token: string, ask: Ask, agentId: string, actor: string): Promise<Outcome> {
  const out: Outcome = { repo: ask.repo, createdNow: false, madeEarlier: false, admin: false, apps: [] };
  const call = (method: string, path: string, body?: unknown, timeoutMs?: number) => asPerson(state, token, method, path, body, timeoutMs);
  const { create } = ask;
  try {
    const login = (await call('GET', '/user')).body?.login;
    if (typeof login === 'string') out.login = login;

    const seen = await call('GET', `/repos/${ask.repo}`);
    let repo: Repo | undefined = seen.status === 200 ? seen.body : undefined;
    if (!repo && !create) throw new Refusal('repo_missing');
    if (repo && create) {
      const ours = create.topics.every((t) => repo!.topics?.includes(t)) || createdBefore(state, createdHash(repo.id, create));
      if (!ours) throw new Refusal('repo_exists');
      out.madeEarlier = true;
    }
    if (repo && !isAdmin(repo)) throw new Refusal('not_repo_admin');
    if (!repo) {
      repo = await createRepo(call, ask.repo, create!).catch(async (err) => {
        // GitHub may have created it and its answer was lost. It was not there a moment ago, so then it is this one.
        const now = err instanceof Refusal && err.code === 'github_unavailable' ? await call('GET', `/repos/${ask.repo}`).catch(() => undefined) : undefined;
        if (now?.status === 200 && isAdmin(now.body)) return now.body as Repo;
        throw err;
      });
      out.createdNow = true;
      state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'GITHUB_REPO_CREATED', actor, payloadSha256: createdHash(repo.id, create!) });
    }
    out.admin = isAdmin(repo);

    // One after the other: GitHub asks for that on calls that change something.
    const apps: AppResult[] = [];
    for (const app of ask.apps) apps.push({ agentId: app, result: await addApp(state, token, app, ask.repo, repo.id) });
    // After the apps, because the person's token reaches the repo only through this agent's own app.
    const topics = [...new Set([...(repo.topics ?? []), ...(create?.topics ?? [])])];
    if (create && topics.length > (repo.topics ?? []).length) {
      const set = await call('PUT', `/repos/${ask.repo}/topics`, { names: topics }).catch(() => undefined);
      if (set?.status !== 200) throw new Refusal('repo_not_marked');
    }
    return { ...out, apps };
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    return { ...out, code: err.code, ...(err.ssoUrl ? { ssoUrl: err.ssoUrl } : {}) };
  }
}

function createdBefore(state: FactoryState, hash: string): boolean {
  for (const row of state.ledger.replay({ actions: ['GITHUB_REPO_CREATED'] })) if (row.payloadSha256 === hash) return true;
  return false;
}

async function createRepo(call: (method: string, path: string, body?: unknown, timeoutMs?: number) => Promise<Answer>, full: string, c: Create): Promise<Repo> {
  const [org, name] = full.split('/') as [string, string];
  const same = { name, description: c.description, private: c.visibility !== 'public' };
  const r = c.template
    ? await call('POST', `/repos/${c.template}/generate`, { ...same, owner: org }, CREATE_TIMEOUT_MS)
    : await call('POST', `/orgs/${org}/repos`, { ...same, visibility: c.visibility, auto_init: true }, CREATE_TIMEOUT_MS);
  if (r.status === 201 && typeof r.body?.id === 'number') return r.body;
  if (r.status === 422 && /already exists/i.test(JSON.stringify(r.body ?? ''))) throw new Refusal('repo_exists');
  throw new Refusal(c.template && r.status !== 403 ? 'template_failed' : 'may_not_create');
}

/** Each app on its own: whatever happens to one is that one's result. */
async function addApp(state: FactoryState, token: string, agentId: string, repo: string, repoId: number): Promise<AppResult['result']> {
  try {
    const app = await installationOf(state, agentId, repo.split('/')[0]!);
    if (!app) return 'not-installed';
    if ((await github(state, 'GET', `/repos/${repo}/installation`, app.auth)).status === 200) return 'already';
    const r = await asPerson(state, token, 'PUT', `/user/installations/${app.installation.id}/repositories/${repoId}`);
    if (r.status === 204) return 'added';
    console.warn(`[github-repo-setup] GitHub answered ${r.status} when the GitHub App of ${agentId} was added to a repo`);
  } catch (err) {
    console.warn(`[github-repo-setup] the GitHub App of ${agentId} was not added to a repo (${err instanceof Refusal ? err.code : thrownCause(err)})`);
  }
  return 'refused';
}

/** Ends the person's token. 404 and 422: GitHub knows no such token any more. */
async function revoke(state: FactoryState, client: OAuthClient, token: string): Promise<boolean> {
  const basic = `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}`;
  const end = () => github(state, 'DELETE', `/applications/${encodeURIComponent(client.client_id)}/token`, basic, { access_token: token }).then((r) => [204, 404, 422].includes(r.status), () => false);
  return (await end()) || end();
}

// ---- the request --------------------------------------------------------------------------------

/** The checked request, or what is wrong with it. */
function parseAsk(state: FactoryState, agents: string[], b: Record<string, unknown>): Ask | string {
  if (typeof b.repo !== 'string' || !REPO.test(b.repo)) return 'repo is <organization>/<name>';
  const apps = Array.isArray(b.apps) ? b.apps : [];
  if (!apps.length || new Set(apps).size !== apps.length || !apps.every((a) => agents.includes(a) && state.agents.has(a))) return 'apps lists agents of this add-on, each once';
  if (b.create === undefined) return { repo: b.repo, apps };
  const c = (b.create ?? {}) as Record<string, unknown>;
  const { visibility, description = '', template = null, topics } = c;
  if (visibility !== 'private' && visibility !== 'internal' && visibility !== 'public') return 'create.visibility is private, internal or public';
  if (typeof description !== 'string' || description.length > 350) return 'create.description is at most 350 characters';
  if (template !== null && (typeof template !== 'string' || !REPO.test(template))) return 'create.template is <owner>/<name>, or null';
  if (template !== null && visibility === 'internal') return 'GitHub creates a repo from a template only as private or public';
  if (!Array.isArray(topics) || !topics.length || topics.length > 20 || !topics.every((t) => typeof t === 'string' && TOPIC.test(t))) return 'create.topics is 1 to 20 topics that tell this repo from any other';
  return { repo: b.repo, apps, create: { visibility, description: description.replace(/[\u0000-\u001f\u007f]+/g, ' '), template, topics: [...new Set(topics as string[])] } };
}

const signInProvider = (state: FactoryState): (UserOAuthProvider & Required<Pick<UserOAuthProvider, 'forAddon'>>) | undefined => {
  const def = state.systems?.getConnectionProvider(GITHUB_SIGN_IN);
  return def?.kind === 'oauth-user' && def.forAddon ? { ...def, forAddon: def.forAddon } : undefined;
};

/** Only a person themselves, signed in through the one add-on: it holds the rules on who may ask for which repo. */
function admitted(state: FactoryState, req: http.IncomingMessage, def: UserOAuthProvider | undefined, principal: Principal): boolean {
  return Boolean(def?.forAddon) && principal.actor.startsWith('user:') && !principal.onBehalfOf && signedInThrough(state, req, def!.forAddon!.name);
}

/** Handles the three routes. Returns false when the path is not one of them. */
export async function handleGitHubRepoSetup(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const on = path.match(/^\/api\/v1\/keymaster\/agents\/([a-z0-9-]+)\/github-app\/repo-setup(\/start)?$/);
  const isReady = Boolean(on && !on[2] && req.method === 'GET');
  const isStart = Boolean(on?.[2] && req.method === 'POST');
  const isFinish = path === '/api/v1/keymaster/github-app/repo-setup/finish' && req.method === 'POST';
  if (!isReady && !isStart && !isFinish) return false;
  res.setHeader('Cache-Control', 'no-store');
  const no = (status: number, error: string, more: object = {}): true => (json(res, status, { error, ...more }), true);
  const def = signInProvider(state);
  const forbidden = () => no(403, 'forbidden', { message: `Only a person signed in through the add-on that the system ${GITHUB_SIGN_IN} names may do this` });
  if (isFinish) return finish(state, req, res, no, def, forbidden);

  const agentId = on![1]!;
  const principal = await requirePrivilege(req, res, state, 'agents.wake', { agentId });
  if (!principal) return true;
  if (!def || !admitted(state, req, def, principal) || !def.forAddon.agents.includes(agentId)) return forbidden();
  if (!state.agents.has(agentId)) return no(404, 'not_found');
  const client = await getConnections(state).oauthClient(def.clientSecret);
  try {
    if (isReady) {
      const org = new URL(req.url ?? '/', 'http://factory.local').searchParams.get('org') ?? '';
      if (!OWNER.test(org)) return no(400, 'bad_input', { message: 'org is a GitHub organization' });
      const missing = await missingFor(state, client, agentId, org);
      return json(res, 200, missing.length ? { ready: false, missing } : { ready: true }), true;
    }
    const body = await readJson(req).catch((): Record<string, unknown> => ({}));
    const ask = parseAsk(state, def.forAddon.agents, body);
    if (typeof ask === 'string') return no(400, 'bad_input', { message: ask });
    if (!isAddonPage(state, def.forAddon.name, body.redirectUri)) return no(400, 'bad_input', { message: 'redirectUri is a page of this add-on' });
    const missing = await missingFor(state, client, agentId, ask.repo.split('/')[0]!);
    const started = client && !missing.length ? startSignIn(state, def, client, { agentId, actor: principal.actor }, { redirectUri: body.redirectUri, request: ask }) : undefined;
    if (!started) return no(503, 'not_ready', { missing });
    state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'GITHUB_REPO_SETUP_STARTED', actor: principal.actor, provider: GITHUB_SIGN_IN });
    return json(res, 200, started), true;
  } catch (err) {
    if (err instanceof Refusal) return no(503, err.code);
    throw err;
  }
}

async function finish(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, no: (status: number, error: string, more?: object) => true, def: ReturnType<typeof signInProvider>, forbidden: () => true): Promise<true> {
  // The agent is named only by the state, so who is asking comes first, then the state, then the privilege on its agent.
  const who = await identify(req, state);
  if (!who.ok) return no(401, 'unauthorized');
  if (!def || !admitted(state, req, def, who.principal)) return forbidden();
  const body = await readJson(req).catch((): Record<string, unknown> => ({}));
  const signIn = readSignIn(state, GITHUB_SIGN_IN, body.state);
  // One answer for a state that is unknown, expired or another person's. Theirs stays usable for them.
  if (!signIn || signIn.actor !== who.principal.actor) return no(400, 'state_invalid');
  const { agentId, actor } = signIn;
  if (!(await requirePrivilege(req, res, state, 'agents.wake', { agentId }))) return true;
  if (typeof body.code !== 'string' || !CODE.test(body.code)) return no(400, 'bad_input', { message: 'code is the one GitHub returned' });

  const ask = signIn.signIn.request as Ask;
  // An admin may have changed the add-on's agents since the start.
  if (![agentId, ...ask.apps].every((a) => def.forAddon.agents.includes(a))) return forbidden();
  const repo = ask.repo.toLowerCase();
  if (working.has(repo)) return no(409, 'busy');
  working.add(repo);
  const done = await withSignIn(state, signIn, body.code, (token) => setUp(state, token, ask, agentId, actor), (client, token) => revoke(state, client, token)).finally(() => working.delete(repo));
  if (!done.ok && done.error === 'state_used') return no(400, 'state_invalid');
  const unanswered = !done.ok && (done.error === 'token_endpoint_unreachable' || /^http_5/.test(done.error));
  const out: Outcome = done.ok ? done.value : { repo: ask.repo, createdNow: false, madeEarlier: false, admin: false, apps: [], code: unanswered ? 'github_unavailable' : 'code_refused' };
  state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: out.code ? 'GITHUB_REPO_SETUP_REFUSED' : 'GITHUB_REPO_SETUP_FINISHED', actor, provider: GITHUB_SIGN_IN, ...(out.code ? { reason: out.code } : {}) });
  json(res, 200, out);
  return true;
}

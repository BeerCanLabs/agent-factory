/**
 * GAP-572, GAP-579: a person signs in at GitHub once, and one repo gets the GitHub Apps of the agents that work in it. The
 * repo is created first when that is asked. After this the agents use only their own apps.
 *
 *   GET  /api/v1/keymaster/agents/:agentId/github-app/repo-setup?org=     agents.wake: { ready } or { ready:false, missing }
 *   GET  /api/v1/keymaster/agents/:agentId/github-app/repo-setup/apps?repo=   agents.wake: { repo, apps: [{ agentId, app, installUrl, installed }] }
 *   POST /api/v1/keymaster/agents/:agentId/github-app/repo-setup/start    agents.wake: → { authorizeUrl, state }
 *   POST /api/v1/keymaster/github-app/repo-setup/finish                   agents.wake: { code, state } → what was done
 *
 * The sign-in is the factory's OAuth path (connections.ts) with the approved system `github-sign-in`: its addresses, its
 * client (the registration app, github-registration-app.ts), and the one add-on that may use it with that add-on's agents
 * (`forAddon`). The agent in a path says only whom the caller must be allowed to wake: nothing of its app is used for the
 * sign-in. GitHub decides what the person may do. The factory runs no agent here.
 */
import http from 'node:http';
import type { Principal } from '@beercanlabs/factory-auth';
import type { OAuthClient, UserOAuthProvider } from '@beercanlabs/factory-keymaster';
import { identify, json, readJson, requirePrivilege, type FactoryState } from './app.js';
import { addonPage, signedInThrough } from './addons.js';
import { readSecretCached } from './app-setup-providers.js';
import { readSignIn, startSignIn, takesSignIns, withSignIn } from './connections.js';
import { GITHUB_CALL_TIMEOUT_MS, appJwt, chosenOrgs, mintInstallationToken, thrownCause, appInstallUrl, appSlugNow } from './github-app-install.js';
import { githubAppSecretNames } from './github-app-names.js';
import { OWNER, ownerApp } from './github-app-owners.js';
import { GITHUB_SIGN_IN, REGISTRATION_PERMISSIONS, RETURN_PAGE, registrationApp, signInProvider } from './github-registration-app.js';
import { MAX_START_BODY, dropFiles, keepFiles, keptFiles, parseFiles, type KeptFiles, type RepoFile } from './github-repo-files.js';
import { RepoRecord } from './github-repo-record.js';

/** The token endpoint's words for a client id or secret it does not know. */
const CLIENT_REFUSED = new Set(['incorrect_client_credentials', 'invalid_client', 'unauthorized_client', 'http_401', 'http_404']);
/** GitHub takes longer to create a repo than to answer anything else. */
const CREATE_TIMEOUT_MS = 20_000;
/** Repos a finish is working on now. One process writes for the factory at a time (LG1), so memory is enough. */
const working = new Set<string>();
/** What was read of one repo is answered again for this long, so that a page may ask every 5 seconds. */
const APPS_CACHE_MS = 4_000;
/** Reads of the apps on a repo that one person may ask for in a minute. */
const APPS_PER_MINUTE = 60; // A page that waits for five repos asks this often.
type AppOnRepo = { agentId: string; app: string | null; installUrl?: string; installed: boolean | null };
const appReads = new WeakMap<FactoryState, { repos: Map<string, { at: number; apps: Promise<AppOnRepo[]> }>; asks: Map<string, number[]> }>();

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.+$)[A-Za-z0-9._-]{1,100}$/;
const TOPIC = /^[a-z0-9][a-z0-9-]{0,49}$/;
const CODE = /^[A-Za-z0-9_-]{1,200}$/;

/** Branch rules for the default branch, built here from checked values: nothing of the request is passed on as it came. */
type Ruleset = { name: string; adminBypass: boolean; rules: Array<{ type: string; parameters?: Record<string, unknown> }> };
type Create = { visibility: 'private' | 'internal' | 'public'; description: string; template: string | null; topics: string[]; ruleset?: Ruleset; filesBy?: string };
/** `files` says where the files of the request are kept: they are too large for the signed state. */
type Ask = { repo: string; create?: Create; apps: string[]; files?: KeptFiles };
type AppResult = { agentId: string; result: 'added' | 'already' | 'not-installed' | 'refused' };
type Outcome = { repo: string; login?: string; createdNow: boolean; madeEarlier: boolean; admin: boolean; apps: AppResult[]; files?: 'added' | 'already' | 'refused'; ruleset?: 'added' | 'already' | 'refused'; code?: string; ssoUrl?: string };
type Repo = { id: number; created_at?: string; topics?: string[]; permissions?: { admin?: boolean } };

/** Why GitHub's side stopped: a code of the contract, never GitHub's text. */
class Refusal extends Error {
  /** `madeNothing`: GitHub answered that it did not do what was asked. Not known for an outage. */
  constructor(readonly code: string, readonly ssoUrl?: string, readonly madeNothing = code !== 'github_unavailable') {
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
  if (r.status >= 500 || r.status === 401 || limited) throw new Refusal('github_unavailable', undefined, r.status < 500);
  const sso = r.status === 403 ? /^required; *url=(\S+)/i.exec(r.headers.get('x-github-sso') ?? '') : null;
  if (sso) throw new Refusal('sso_required', sso[1]);
  return r;
}

type Installation = { id: number; permissions?: Record<string, string>; suspended_at?: string | null };

/** The agent's app signing in as itself for this organization. Undefined when it has no app for it. */
async function appAuth(state: FactoryState, agentId: string, org: string): Promise<string | undefined> {
  if (!chosenOrgs(state, agentId).some((o) => o.toLowerCase() === org.toLowerCase())) return undefined;
  const names = githubAppSecretNames(agentId, ownerApp(state, agentId, org)?.owner);
  const [appId, pem] = await Promise.all([readSecretCached(state, names.id), readSecretCached(state, names.privateKey)]);
  return appId && pem ? `Bearer ${appJwt(appId, pem)}` : undefined;
}

/** An agent's GitHub App on the organization, read with the app's own key. Undefined when it is not there. */
async function installationOf(state: FactoryState, agentId: string, org: string): Promise<{ installation: Installation; auth: string } | undefined> {
  const auth = await appAuth(state, agentId, org);
  if (!auth) return undefined;
  const r = await github(state, 'GET', `/orgs/${encodeURIComponent(org)}/installation`, auth);
  if (r.status === 404) return undefined;
  if (r.status !== 200 || typeof r.body?.id !== 'number') throw new Refusal('github_unavailable');
  return { installation: r.body, auth };
}

/** What the sign-in still lacks for this organization, as far as the factory holds it. GitHub's side is read as the person. */
async function missingFor(state: FactoryState, def: UserOAuthProvider, org: string): Promise<{ client?: OAuthClient; missing: string[] }> {
  const registration = await registrationApp(state, def);
  if (!registration) return { missing: ['registration_app'] };
  // A private app is installed only on the organization that owns it.
  return { client: registration.client, missing: registration.app.org.toLowerCase() === org.toLowerCase() ? [] : ['org'] };
}

// ---- the work, as the person --------------------------------------------------------------------

const isAdmin = (r: Repo) => r.permissions?.admin === true;

/** One request being carried out. `out` is what is answered, also when it stops half way. */
type Work = { state: FactoryState; token: string; ask: Ask; files?: RepoFile[]; /** The repo is the one the factory recorded for this request, not only marked like it. */ made?: boolean; agentId: string; actor: string; out: Outcome };
const as = (w: Work, method: string, path: string, body?: unknown, timeoutMs?: number) => asPerson(w.state, w.token, method, path, body, timeoutMs);
const row = (w: Omit<Work, 'token' | 'out' | 'files' | 'made'>, action: string, more: object = {}) =>
  void w.state.ledger.append({ timestamp: new Date().toISOString(), agentId: w.agentId, type: 'action', action, actor: w.actor, provider: GITHUB_SIGN_IN, repo: w.ask.repo, apps: w.ask.apps, ...more });

async function setUp(w: Work): Promise<void> {
  const { state, ask, out } = w;
  try {
    const login = (await as(w, 'GET', '/user')).body?.login;
    if (typeof login === 'string') out.login = login;
    const installed = await registrationInstalled(w);
    const repo = await findOrCreate(w, installed);
    out.admin = isAdmin(repo);
    // GitHub shows an installation to every admin of a repo it is on, so it is not on this one.
    if (!installed && !out.createdNow) throw new Refusal('registration_app_not_installed');
    // One after the other: GitHub asks for that on calls that change something.
    for (const app of ask.apps) {
      const result = await addApp(state, w.token, app, ask.repo, repo.id);
      // This process is stopping and has ended the token: GitHub refused no app.
      if (result === 'refused' && !takesSignIns(state)) throw new Refusal('github_unavailable');
      out.apps.push({ agentId: app, result });
    }
    const topics = [...new Set([...(repo.topics ?? []), ...(ask.create?.topics ?? [])])];
    if (topics.length > (repo.topics ?? []).length) {
      const set = await as(w, 'PUT', `/repos/${ask.repo}/topics`, { names: topics }).catch(() => undefined);
      if (set?.status !== 200) throw new Refusal('repo_not_marked');
    }
    // Topics are the caller's own words and anyone may have set them, so they open no repo to files or rules.
    if (!w.made && w.files) throw ((out.files = 'refused'), new Refusal('files_refused'));
    if (!w.made && ask.create?.ruleset) throw ((out.ruleset = 'refused'), new Refusal('ruleset_refused'));
    // Before the rules, which refuse a commit straight to the default branch.
    if (w.files && ask.create?.filesBy) await addFiles(w, ask.create.filesBy, w.files);
    // Last, and only for a repo this request made: now or in an earlier try.
    if (ask.create?.ruleset) await addRuleset(w, ask.create.ruleset);
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    out.code = err.code;
    if (err.ssoUrl) out.ssoUrl = err.ssoUrl;
  }
}

/**
 * Whether the registration app is on the organization, as the person's token shows it. False when GitHub does not show it:
 * it is not installed, or this person has no access to anything there. One that cannot do the work is said to be so.
 */
async function registrationInstalled(w: Work): Promise<boolean> {
  const org = w.ask.repo.split('/')[0]!.toLowerCase();
  for (let page = 1; page <= 10; page++) {
    const r = await as(w, 'GET', `/user/installations?per_page=100&page=${page}`);
    const list = r.body?.installations as Array<Installation & { account?: { login?: string }; repository_selection?: string }> | undefined;
    if (r.status !== 200 || !Array.isArray(list)) throw new Refusal('github_unavailable');
    const on = list.find((i) => i.account?.login?.toLowerCase() === org);
    if (on) {
      if (on.suspended_at) throw new Refusal('registration_app_not_installed');
      const may = on.permissions ?? {};
      if (!Object.entries(REGISTRATION_PERMISSIONS).every(([k, v]) => may[k] === 'write' || may[k] === v)) throw new Refusal('registration_app_permission');
      // A new repo, or one nobody chose, would be out of the token's reach.
      if (on.repository_selection !== 'all') throw new Refusal('registration_app_not_all_repos');
      return true;
    }
    if (list.length < 100) return false;
  }
  return false;
}

async function findOrCreate(w: Work, installed: boolean): Promise<Repo> {
  const { state, ask, actor, out } = w;
  const { create } = ask;
  const record = create && new RepoRecord(state, ask.repo, create.topics);
  const ours = (r: Repo) => Boolean(create?.topics.every((t) => r.topics?.includes(t)) || record?.is(r.id));

  const seen = await as(w, 'GET', `/repos/${ask.repo}`);
  if (seen.status === 200) {
    const repo = seen.body as Repo;
    if (create) {
      if (!ours(repo)) {
        if (!(await wasLost(w, record!, repo))) throw new Refusal('repo_exists');
        record!.created(repo.id);
        row(w, 'GITHUB_REPO_TAKEN_UP');
      }
      out.madeEarlier = true;
    }
    if (!isAdmin(repo)) throw new Refusal('not_repo_admin');
    w.made = record?.is(repo.id);
    return repo;
  }
  // GitHub says "not found" for a private repo the person may not see. An agent's app that is on it does see it.
  const hidden = await asAgent(w);
  if (hidden) throw new Refusal(!create || ours(hidden) ? 'not_repo_admin' : 'repo_exists');
  if (!create) throw new Refusal(installed ? 'repo_missing' : 'registration_app_not_installed');

  const attempt = { actor, login: out.login ?? '', at: Date.parse(seen.headers.get('date') ?? '') || Date.now() };
  record!.asking(attempt);
  let repo: Repo;
  try {
    repo = await createRepo(w, create);
    out.createdNow = true;
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    if (err.madeNothing) {
      record!.refused(attempt);
      // To someone who sees nothing in the organization GitHub does not show the app either, so only now it is known.
      if (!installed && (err.code === 'may_not_create' || err.code === 'template_failed')) throw new Refusal('registration_app_not_installed');
      throw err;
    }
    // GitHub may have created it all the same. If it does not show yet, a later try by this person finds it.
    const now = await as(w, 'GET', `/repos/${ask.repo}`).catch(() => undefined);
    if (now?.status !== 200 || !(await wasLost(w, record!, now.body).catch(() => false))) throw err;
    repo = now.body;
    out.createdNow = Date.parse(repo.created_at!) >= attempt.at;
    out.madeEarlier = !out.createdNow;
  }
  record!.created(repo.id);
  w.made = true;
  row(w, out.createdNow ? 'GITHUB_REPO_CREATED' : 'GITHUB_REPO_TAKEN_UP');
  return repo;
}

/**
 * Whether this unmarked repo is the one a lost answer was about: made within minutes of this person's create call, still as GitHub
 * makes it, with this person as its admin and, where GitHub names one, as the author of its only commit.
 */
async function wasLost(w: Work, record: RepoRecord, repo: Repo): Promise<boolean> {
  const { login } = w.out;
  if (!login || !isAdmin(repo) || repo.topics?.length !== 0 || !record.mayBeLost(repo.id, Date.parse(repo.created_at ?? ''), w.actor, login)) return false;
  const commits = await as(w, 'GET', `/repos/${w.ask.repo}/commits?per_page=2`);
  if (commits.status === 409) return true; // It has none yet.
  if (commits.status !== 200 || !Array.isArray(commits.body) || commits.body.length > 1) return false;
  const author = commits.body[0]?.author?.login;
  return !author || author === login;
}

/** The repo as the app of one of the asked agents sees it. Undefined when none of them is on it. */
async function asAgent(w: Work): Promise<Repo | undefined> {
  const { state, ask } = w;
  const org = ask.repo.split('/')[0]!;
  const on = await Promise.all(ask.apps.map(async (agentId) => {
    const auth = await appAuth(state, agentId, org);
    const status = auth ? (await github(state, 'GET', `/repos/${ask.repo}/installation`, auth)).status : 404;
    if (status >= 500 || status === 429) throw new Refusal('github_unavailable');
    return status === 200;
  }));
  const agentId = ask.apps.find((_, i) => on[i]);
  if (!agentId) return undefined;
  const minted = await mintInstallationToken(state, agentId, org);
  const r = minted.ok ? await github(state, 'GET', `/repos/${ask.repo}`, `Bearer ${minted.token}`) : undefined;
  if (r?.status === 200) return r.body;
  // A redirect (301) is a repo that has moved: the name is not its own any more.
  if (r?.status === 301 || r?.status === 404) return undefined;
  // It is there, and what it is was not read.
  throw new Refusal('github_unavailable');
}

async function createRepo(w: Work, c: Create): Promise<Repo> {
  const [org, name] = w.ask.repo.split('/') as [string, string];
  const same = { name, description: c.description, private: c.visibility !== 'public' };
  const r = c.template
    ? await as(w, 'POST', `/repos/${c.template}/generate`, { ...same, owner: org }, CREATE_TIMEOUT_MS)
    : await as(w, 'POST', `/orgs/${org}/repos`, { ...same, visibility: c.visibility, auto_init: true }, CREATE_TIMEOUT_MS);
  if (r.status === 201 && typeof r.body?.id === 'number') return r.body;
  if (r.status < 400) throw new Refusal('github_unavailable');
  if (r.status === 422 && /already exists/i.test(JSON.stringify(r.body ?? ''))) throw new Refusal('repo_exists');
  throw new Refusal(c.template && r.status !== 403 ? 'template_failed' : 'may_not_create');
}

/** Tries of one file in a repo GitHub is still filling, or whose app was added a moment ago. */
const FILE_TRIES = 3;
const FILE_RETRY_MS = 1_000;

/**
 * The first files of a repo this request made, as the GitHub App of one of its agents. A file that is there with the same
 * content is done, which is how a later try goes on. One with other content stays as it is, and then nothing is written.
 */
async function addFiles(w: Work, agentId: string, files: RepoFile[]): Promise<void> {
  const { state, ask, out } = w;
  const refuse = (why: string): never => {
    console.warn(`[github-repo-setup] the files of a repo were not added as the GitHub App of ${agentId}: ${why}`);
    out.files = 'refused';
    throw new Refusal('files_refused');
  };
  const on = out.apps.find((a) => a.agentId === agentId)?.result;
  if (on !== 'added' && on !== 'already') return refuse('the app is not on the repo');
  const minted = await mintInstallationToken(state, agentId, ask.repo.split('/')[0]!);
  if (!minted.ok) {
    if (minted.status >= 500 && !(minted.githubStatus && minted.githubStatus < 500)) throw new Refusal('github_unavailable');
    return refuse(minted.error);
  }
  const call = async (method: string, { path }: RepoFile, body?: unknown) => {
    const r = await github(state, method, `/repos/${ask.repo}/contents/${path}`, `Bearer ${minted.token}`, body);
    if (r.status >= 500 || r.status === 429 || r.headers.has('retry-after') || r.headers.get('x-ratelimit-remaining') === '0') throw new Refusal('github_unavailable');
    return r;
  };
  const isThere = async (file: RepoFile): Promise<boolean> => {
    const r = await call('GET', file);
    if (r.status === 404) return false;
    if (r.status !== 200) return refuse(`GitHub answered ${r.status} when ${file.path} was read`);
    const same = r.body?.type === 'file' && r.body.encoding === 'base64' && typeof r.body.content === 'string' && Buffer.from(r.body.content, 'base64').equals(Buffer.from(file.content));
    return same || refuse(`${file.path} is there with other content`);
  };
  const left: RepoFile[] = [];
  for (const file of files) if (!(await isThere(file))) left.push(file);
  for (const file of left) {
    for (let n = 1; ; n++) {
      // Without the sha of a file that is there, GitHub creates and never replaces.
      const r = await call('PUT', file, { message: `Add ${file.path}`, content: Buffer.from(file.content).toString('base64') });
      if (r.status === 201) {
        row(w, 'GITHUB_REPO_FILES_ADDED', { committedBy: agentId, files: [file.path] });
        break;
      }
      if (n === FILE_TRIES || ![404, 409, 422].includes(r.status)) refuse(`GitHub answered ${r.status} when ${file.path} was added`);
      await new Promise((done) => setTimeout(done, FILE_RETRY_MS));
      if (await isThere(file)) break;
    }
  }
  out.files = left.length ? 'added' : 'already';
}

/** The rules for the default branch. One of that name that is there already came from an earlier try and is left as it is. */
async function addRuleset(w: Work, { name, adminBypass, rules }: Ruleset): Promise<void> {
  const path = `/repos/${w.ask.repo}/rulesets`;
  const there = await as(w, 'GET', `${path}?includes_parents=false&per_page=100`);
  if (there.status === 200 && Array.isArray(there.body) && there.body.some((x) => x?.name === name)) return void (w.out.ruleset = 'already');
  const r = await as(w, 'POST', path, {
    name,
    target: 'branch',
    enforcement: 'active',
    // 5 is GitHub's own role "Repository admin".
    bypass_actors: adminBypass ? [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }] : [],
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
    rules,
  });
  w.out.ruleset = r.status === 201 ? 'added' : 'refused';
  if (r.status !== 201) throw new Refusal(r.status === 403 && /upgrade to github/i.test(String(r.body?.message)) ? 'ruleset_needs_plan' : 'ruleset_refused');
}

/** Each app on its own: whatever happens to one is that one's result. */
async function addApp(state: FactoryState, token: string, agentId: string, repo: string, repoId: number): Promise<AppResult['result']> {
  try {
    const app = await installationOf(state, agentId, repo.split('/')[0]!);
    if (!app) return 'not-installed';
    if ((await github(state, 'GET', `/repos/${repo}/installation`, app.auth)).status === 200) return 'already';
    const r = await asPerson(state, token, 'PUT', `/user/installations/${app.installation.id}/repositories/${repoId}`);
    if (r.status === 204) return 'added';
    if (r.status === 304) return 'already';
    console.warn(`[github-repo-setup] GitHub answered ${r.status} when the GitHub App of ${agentId} was added to a repo`);
  } catch (err) {
    console.warn(`[github-repo-setup] the GitHub App of ${agentId} was not added to a repo (${err instanceof Refusal ? err.code : thrownCause(err)})`);
  }
  return 'refused';
}

/** Ends the person's token. Any answer but 204 counts only when GitHub no longer takes the token. */
async function revoke(state: FactoryState, client: OAuthClient, token: string): Promise<boolean> {
  const basic = `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}`;
  const status = (...call: [string, string, string, unknown?]) => github(state, ...call).then((r) => r.status, () => 0);
  const end = async () =>
    (await status('DELETE', `/applications/${encodeURIComponent(client.client_id)}/token`, basic, { access_token: token })) === 204 || (await status('GET', '/user', `Bearer ${token}`)) === 401;
  return (await end()) || end();
}

// ---- which apps are on one repo -----------------------------------------------------------------

/** Read with the app's own key, about this repo only. Null: GitHub, or the store of the key, did not answer. */
async function appOnRepo(state: FactoryState, agentId: string, repo: string): Promise<AppOnRepo> {
  const org = repo.split('/')[0]!;
  let app: string | null = null;
  const answer = (installed: boolean | null): AppOnRepo => ({ agentId, app, ...(app ? { installUrl: appInstallUrl(state, app) } : {}), installed });
  try {
    const names = githubAppSecretNames(agentId, ownerApp(state, agentId, org)?.owner);
    app = (await readSecretCached(state, names.slug)) || null;
    if (!chosenOrgs(state, agentId).some((o) => o.toLowerCase() === org.toLowerCase())) return answer(false);
    const auth = await appAuth(state, agentId, org);
    // The app is set up for the organization, so a key that was not read says nothing about the repo.
    if (!auth) return answer(null);
    if (app) app = await appSlugNow(state, agentId, names, app);
    const r = await github(state, 'GET', `/repos/${repo}/installation`, auth);
    if (r.status === 404) return answer(false);
    // A redirect (301) is a repo that has moved: nothing is known of this name, which is no longer the repo's.
    return answer(r.status === 200 ? !r.body?.suspended_at : null);
  } catch (err) {
    if (!(err instanceof Refusal)) console.warn(`[github-repo-setup] the GitHub App of ${agentId} was not looked up (${thrownCause(err)})`);
    return answer(null);
  }
}

/** The answer for a repo, or the seconds this person has to wait. Nothing is written. */
function appsOnRepo(state: FactoryState, actor: string, repo: string, agents: string[]): Promise<AppOnRepo[]> | number {
  const now = Date.now();
  const reads = appReads.get(state) ?? { repos: new Map(), asks: new Map<string, number[]>() };
  appReads.set(state, reads);
  for (const [k, v] of reads.repos) if (v.at <= now - APPS_CACHE_MS) reads.repos.delete(k);
  const key = `${repo.toLowerCase()} ${agents.join(',')}`;
  // An answer that is kept costs GitHub nothing, so it does not count against the person.
  const kept = reads.repos.get(key);
  if (kept) return kept.apps;
  const asks = (reads.asks.get(actor) ?? []).filter((at) => at > now - 60_000);
  reads.asks.set(actor, asks);
  if (asks.length >= APPS_PER_MINUTE) return Math.ceil((asks[0]! + 60_000 - now) / 1000);
  asks.push(now);
  const apps = Promise.all(agents.map((a) => appOnRepo(state, a, repo)));
  reads.repos.set(key, { at: now, apps });
  return apps;
}

// ---- the request --------------------------------------------------------------------------------

const only = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const PLAIN_RULES = ['deletion', 'non_fast_forward', 'required_linear_history', 'required_signatures'];
const PULL_REQUEST_FLAGS = ['dismiss_stale_reviews_on_push', 'require_code_owner_review', 'require_last_push_approval', 'required_review_thread_resolution'];
/** The request travels in the signed state, in an address. */
const MAX_RULESET = 2_000;

function parseRule(rule: unknown): Ruleset['rules'][number] | undefined {
  if (!isObject(rule) || !only(rule, ['type', 'parameters'])) return undefined;
  const { type, parameters: p } = rule;
  if (typeof type === 'string' && PLAIN_RULES.includes(type)) return p === undefined ? { type } : undefined;
  if (!isObject(p)) return undefined;
  if (type === 'pull_request') {
    const { required_approving_review_count: count, allowed_merge_methods: methods } = p;
    if (!only(p, [...PULL_REQUEST_FLAGS, 'required_approving_review_count', 'allowed_merge_methods'])) return undefined;
    if (!PULL_REQUEST_FLAGS.every((f) => typeof p[f] === 'boolean') || !Number.isInteger(count) || (count as number) < 0 || (count as number) > 10) return undefined;
    if (methods !== undefined && (!Array.isArray(methods) || !methods.length || new Set(methods).size !== methods.length || !methods.every((m) => ['merge', 'squash', 'rebase'].includes(m)))) return undefined;
    return { type, parameters: p };
  }
  if (type === 'required_status_checks') {
    const { strict_required_status_checks_policy: strict, do_not_enforce_on_create: onCreate, required_status_checks: checks } = p;
    if (!only(p, ['strict_required_status_checks_policy', 'do_not_enforce_on_create', 'required_status_checks'])) return undefined;
    if (typeof strict !== 'boolean' || (onCreate !== undefined && typeof onCreate !== 'boolean') || !Array.isArray(checks) || !checks.length || checks.length > 20) return undefined;
    const fine = checks.every((c) => isObject(c) && only(c, ['context', 'integration_id']) && typeof c.context === 'string' && /^[^\u0000-\u001f\u007f]{1,100}$/.test(c.context) && (c.integration_id === undefined || (Number.isSafeInteger(c.integration_id) && (c.integration_id as number) > 0)));
    return fine ? { type, parameters: p } : undefined;
  }
  return undefined;
}

/** The checked rules, or what is wrong with them. A kind of rule or a field that is not known here is refused, not dropped. */
function parseRuleset(v: unknown): Ruleset | string {
  if (!isObject(v) || !only(v, ['name', 'adminBypass', 'rules'])) return 'create.ruleset is { name, rules, adminBypass? }';
  const { name, adminBypass = false, rules } = v;
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/.test(name)) return 'create.ruleset.name is 1 to 100 letters, digits, spaces and . _ -';
  if (typeof adminBypass !== 'boolean') return 'create.ruleset.adminBypass is true or false';
  const checked = Array.isArray(rules) ? rules.map(parseRule) : [];
  if (!checked.length || checked.some((x) => !x) || new Set(checked.map((x) => x!.type)).size !== checked.length) return `create.ruleset.rules lists each kind once, with exactly GitHub's fields: ${[...PLAIN_RULES, 'pull_request', 'required_status_checks'].join(', ')}`;
  const out = { name, adminBypass, rules: checked as Ruleset['rules'] };
  return JSON.stringify(out).length > MAX_RULESET ? `create.ruleset is at most ${MAX_RULESET} characters` : out;
}

/** The checked request, or what is wrong with it. */
function parseAsk(state: FactoryState, agents: string[], b: Record<string, unknown>): (Ask & { sent?: RepoFile[] }) | string {
  if (typeof b.repo !== 'string' || !REPO.test(b.repo)) return 'repo is <organization>/<name>';
  const apps = Array.isArray(b.apps) ? b.apps : [];
  if (!apps.length || new Set(apps).size !== apps.length || !apps.every((a) => agents.includes(a) && state.agents.has(a))) return 'apps lists agents of this add-on, each once';
  if (b.create === undefined) return { repo: b.repo, apps };
  const c = (b.create ?? {}) as Record<string, unknown>;
  const { visibility, description = '', template = null, topics } = c;
  if (visibility !== 'private' && visibility !== 'internal' && visibility !== 'public') return 'create.visibility is private, internal or public';
  if (typeof description !== 'string' || description.length > 350) return 'create.description is at most 350 characters';
  if (template !== null && (typeof template !== 'string' || !REPO.test(template))) return 'create.template is <owner>/<name>, or null';
  if (!Array.isArray(topics) || !topics.length || topics.length > 20 || !topics.every((t) => typeof t === 'string' && TOPIC.test(t))) return 'create.topics is 1 to 20 topics that tell this repo from any other';
  const ruleset = c.ruleset === undefined ? undefined : parseRuleset(c.ruleset);
  if (typeof ruleset === 'string') return ruleset;
  const sent = c.files === undefined ? undefined : parseFiles(c.files);
  if (typeof sent === 'string') return sent;
  if (sent ? !apps.includes(c.filesBy) : c.filesBy !== undefined) return 'create.filesBy is one of apps, and is sent with create.files only';
  return { repo: b.repo, apps, ...(sent ? { sent } : {}), create: { ...(ruleset ? { ruleset } : {}), ...(sent ? { filesBy: c.filesBy as string } : {}), visibility, description: description.replace(/[\u0000-\u001f\u007f]+/g, ' '), template, topics: [...new Set(topics as string[])] } };
}

/** Only a person themselves, signed in through the one add-on: it holds the rules on who may ask for which repo. */
function admitted(state: FactoryState, req: http.IncomingMessage, def: UserOAuthProvider | undefined, principal: Principal): boolean {
  return Boolean(def?.forAddon) && principal.actor.startsWith('user:') && !principal.onBehalfOf && signedInThrough(state, req, def!.forAddon!.name);
}

/** Handles the four routes. Returns false when the path is not one of them. */
export async function handleGitHubRepoSetup(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const on = path.match(/^\/api\/v1\/keymaster\/agents\/([a-z0-9-]+)\/github-app\/repo-setup(\/start)?$/);
  const onApps = path.match(/^\/api\/v1\/keymaster\/agents\/([a-z0-9-]+)\/github-app\/repo-setup\/apps$/);
  const isReady = Boolean(on && !on[2] && req.method === 'GET');
  const isStart = Boolean(on?.[2] && req.method === 'POST');
  const isApps = Boolean(onApps && req.method === 'GET');
  const isFinish = path === '/api/v1/keymaster/github-app/repo-setup/finish' && req.method === 'POST';
  if (!isReady && !isStart && !isApps && !isFinish) return false;
  res.setHeader('Cache-Control', 'no-store');
  const no = (status: number, error: string, more: object = {}): true => (json(res, status, { error, ...more }), true);
  const def = signInProvider(state);
  const forbidden = () => no(403, 'forbidden', { message: `Only a person signed in through the add-on that the system ${GITHUB_SIGN_IN} names may do this` });
  if (isFinish) return finish(state, req, res, no, def, forbidden);

  const agentId = (on ?? onApps)![1]!;
  const principal = await requirePrivilege(req, res, state, 'agents.wake', { agentId });
  if (!principal) return true;
  if (!def || !admitted(state, req, def, principal) || !def.forAddon.agents.includes(agentId)) return forbidden();
  if (!state.agents.has(agentId)) return no(404, 'not_found');
  try {
    if (isReady) {
      const org = new URL(req.url ?? '/', 'http://factory.local').searchParams.get('org') ?? '';
      if (!OWNER.test(org)) return no(400, 'bad_input', { message: 'org is a GitHub organization' });
      const { missing } = await missingFor(state, def, org);
      return json(res, 200, missing.length ? { ready: false, missing } : { ready: true }), true;
    }
    if (isApps) {
      const agents = def.forAddon.agents.filter((a) => state.agents.has(a));
      const asked = parseAsk(state, def.forAddon.agents, { repo: new URL(req.url ?? '/', 'http://factory.local').searchParams.get('repo'), apps: agents });
      if (typeof asked === 'string') return no(400, 'bad_input', { message: asked });
      const apps = appsOnRepo(state, principal.actor, asked.repo, asked.apps);
      if (typeof apps === 'number') {
        res.setHeader('Retry-After', String(apps));
        return no(429, 'rate_limited', { retryAfterSeconds: apps });
      }
      return json(res, 200, { repo: asked.repo, apps: await apps }), true;
    }
    const body = await readJson(req, MAX_START_BODY).catch((): Record<string, unknown> => ({}));
    const parsed = parseAsk(state, def.forAddon.agents, body);
    if (typeof parsed === 'string') return no(400, 'bad_input', { message: parsed });
    const { sent, ...ask }: Ask & { sent?: RepoFile[] } = parsed;
    // Its app acts for the person, so they must be allowed to wake it as well.
    if (ask.create?.filesBy && !(await requirePrivilege(req, res, state, 'agents.wake', { agentId: ask.create.filesBy }))) return true;
    if (ask.create?.template && ask.create.visibility === 'internal') return no(400, 'bad_input', { reason: 'template_internal', message: 'GitHub makes a repo from a template only as private or public' });
    if (typeof body.redirectUri !== 'string' || body.redirectUri !== addonPage(state, def.forAddon.name, RETURN_PAGE)) return no(400, 'bad_input', { message: `redirectUri is ${RETURN_PAGE} of this add-on` });
    const { client, missing } = await missingFor(state, def, ask.repo.split('/')[0]!);
    if (client && !missing.length && sent) {
      const files = keepFiles(state, principal.actor, sent);
      if (!files) return no(503, 'repo_record_not_written');
      ask.files = files;
    }
    const started = client && !missing.length ? startSignIn(state, def, client, { agentId, actor: principal.actor }, { redirectUri: body.redirectUri, request: ask }) : undefined;
    if (!started) return no(503, 'not_ready', { missing });
    row({ state, ask, agentId, actor: principal.actor }, 'GITHUB_REPO_SETUP_STARTED');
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
  if (ask.create?.filesBy && !(await requirePrivilege(req, res, state, 'agents.wake', { agentId: ask.create.filesBy }))) return true;
  // An admin may have changed the add-on's agents since the start.
  if (![agentId, ...ask.apps].every((a) => def.forAddon.agents.includes(a))) return forbidden();
  if (!takesSignIns(state)) return no(503, 'not_ready');
  // So may the registration app.
  const { missing } = await missingFor(state, def, ask.repo.split('/')[0]!);
  if (missing.length) return no(503, 'not_ready', { missing });
  // Gone when they were kept too long, or when the same person started many others since. Nothing was used up at GitHub.
  const files = ask.files && keptFiles(state, ask.files);
  if (ask.files && !files) return no(400, 'state_invalid');
  const repo = ask.repo.toLowerCase();
  if (working.has(repo)) return no(409, 'busy');
  working.add(repo);
  const out: Outcome = { repo: ask.repo, createdNow: false, madeEarlier: false, admin: false, apps: [] };
  const work = { state, ask, agentId, actor };
  const done = await withSignIn(state, signIn, body.code, (token) => setUp({ ...work, ...(files ? { files } : {}), token, out }), (client, token) => revoke(state, client, token)).finally(() => {
    working.delete(repo);
    // The state is used up, so nobody can ask for them again.
    if (ask.files) dropFiles(state, ask.files);
  });
  if (!done.ok) {
    if (done.error === 'state_used') return no(400, 'state_invalid');
    if (CLIENT_REFUSED.has(done.error)) {
      out.code = 'client_secret_refused';
      console.error(`[github-repo-setup] GitHub refused the client id or secret stored for ${GITHUB_SIGN_IN}: an admin stores a new secret of the registration app, or creates the app again`);
    } else out.code = done.error === 'stopping' || done.error === 'token_endpoint_unreachable' || /^http_(5|429)/.test(done.error) ? 'github_unavailable' : 'code_refused';
  }
  row(work, out.code ? 'GITHUB_REPO_SETUP_REFUSED' : 'GITHUB_REPO_SETUP_FINISHED', { ...(out.code ? { reason: out.code } : {}), ...(out.apps.length ? { apps: out.apps.map((a) => `${a.agentId}:${a.result}`) } : {}) });
  json(res, 200, out);
  return true;
}

// GAP-572, GAP-579: a person signs in at GitHub once, through one add-on and the registration app, and one repo is created as them or opened to the agents'
// GitHub Apps. Real control plane over HTTP, the factory's own OAuth path, a real sign-in token of the add-on's client, and
// a stand-in GitHub that keeps repos, apps, codes and tokens, and checks PKCE, the client secret and who may do what.
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, createHmac, createVerify, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, generateEphemeralAsKey } from '@beercanlabs/factory-auth';
import { ApiKeyStore, ApprovalStore, GrantStore, PrincipalStore } from '@beercanlabs/factory-bouncer';
import { ConnectionKeymaster } from '@beercanlabs/factory-keymaster';
import { MemoryRunStore, noopRuntime, RunTokens } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { endSignIns, signConsentState } from './connections.js';
import { githubAppSecretNames } from './github-app-names.js';
import { SessionStore } from './login.js';
import { McpOAuthStore } from './mcp-oauth.js';
import { SystemsStore } from './systems.js';

const ISS = 'https://auth.example.test';
const FACTORY = 'https://factory.example';
const CALLBACK = `${FACTORY}/fleet/ui/setup/github-repo/callback`;
const FLEET = ['flo', 'archie', 'cody'];
const SIGNING = 'github-repo-setup-signing-key-0123456789'; // secret-scan:allow (test fixture)
const KEY = createHmac('sha256', SIGNING).update('factory:keymaster:connection-state:v1').digest();
const CLIENT_SECRET = 'cs-0123456789-reg-client-secret'; // secret-scan:allow (test fixture)
const CLIENT_NAME = 'shared/github-sign-in/oauth-client';
/** The approved system, as an admin defines it. */
const SYSTEM = {
  id: 'github-sign-in', name: 'GitHub sign-in of a person', kind: 'http', upstream: 'https://github.com',
  oauth: { kind: 'oauth-user', authUrl: 'https://github.com/login/oauth/authorize', tokenUrl: 'https://github.com/login/oauth/access_token', forAddon: { name: 'fleet', agents: FLEET } },
};
const { privateKey: PEM, publicKey: PUB } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const CREATE = { visibility: 'private', description: 'A widget shop', template: null as string | null, topics: ['fleet-created', 'fleet-made-m1'] };

type FakeRepo = { id: number; full_name: string; private: boolean; topics: string[]; admins: string[]; apps: Set<number>; created_at: string; authors: Array<string | null>; hiddenFrom?: string[]; rulesets: any[]; files: Map<string, string>; committed: string[] };
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
type Call = { method: string; path: string; auth: string; body: any };

const REGISTRATION = { appId: 77, slug: 'registration-app', org: 'acme', clientId: 'Iv1.reg', at: '2027-01-01T00:00:00Z', by: 'user:boss' };
const registered = () => ({ id: 177, account: { login: 'Acme' }, repository_selection: 'all', suspended_at: null as string | null, permissions: { administration: 'write', contents: 'read', metadata: 'read', installation_repositories: 'write' } as Record<string, string> });

class FakeGitHub {
  server!: http.Server;
  base = '';
  repos = new Map<string, FakeRepo>();
  /** App id to its installation. */
  apps = new Map<string, { installation: number; permissions: Record<string, string> }>();
  codes = new Map<string, { login: string; challenge: string }>();
  tokens = new Map<string, string>();
  revoked: string[] = [];
  /** App id to the name the app has on GitHub now. Without one, GET /app is not answered. */
  slugs = new Map<string, string>();
  secrets: string[] = [];
  calls: Call[] = [];
  nextId = 9000;
  /** The registration app's installation on the organization. Undefined: it is not there. */
  registration: ReturnType<typeof registered> | undefined = registered();
  /** Whether flo's app is on all repos, so that a new one is in it at once. */
  newRepoInApp = true;
  /** Answers a call instead of the fake; 'drop' closes the connection after the fake did its work. */
  on: (c: Call) => Reply | 'drop' | undefined | Promise<Reply | 'drop' | undefined> = () => undefined;

  reset() {
    this.repos.clear();
    this.apps.clear();
    this.slugs.clear();
    FLEET.forEach((_, i) => this.apps.set(String(i + 1), { installation: 101 + i, permissions: { contents: 'write' } }));
    Object.assign(this, { codes: new Map(), tokens: new Map(), revoked: [], calls: [], newRepoInApp: true, registration: registered(), on: () => undefined });
  }

  add(full_name: string, over: Partial<FakeRepo> = {}): FakeRepo {
    const r: FakeRepo = { id: this.nextId++, full_name, private: true, topics: [], admins: ['pat-example'], apps: new Set([101]), created_at: `${new Date().toISOString().slice(0, 19)}Z`, authors: ['pat-example'], rulesets: [], files: new Map(), committed: [], ...over };
    this.repos.set(full_name.toLowerCase(), r);
    return r;
  }

  /** The person says yes at GitHub: a code for the authorize address they were sent to. */
  approve(authorizeUrl: string, login = 'pat-example'): string {
    const code = `code${randomBytes(8).toString('hex')}`;
    this.codes.set(code, { login, challenge: new URL(authorizeUrl).searchParams.get('code_challenge')! });
    this.secrets.push(code);
    return code;
  }

  private show(r: FakeRepo, login?: string) {
    return { id: r.id, full_name: r.full_name, private: r.private, topics: r.topics, created_at: r.created_at, ...(login ? { permissions: { admin: r.admins.includes(login), pull: true } } : {}) };
  }

  private answer(c: Call): Reply {
    const no: Reply = { status: 404, body: { message: 'Not Found' } };
    const path = c.path.split('?')[0]!;
    if (c.method === 'POST' && path === '/login/oauth/access_token') {
      const g = this.codes.get(c.body.code);
      this.codes.delete(c.body.code);
      this.secrets.push(c.body.code_verifier);
      if (c.body.client_secret !== CLIENT_SECRET || c.body.client_id !== 'Iv1.reg') return { status: 200, body: { error: 'incorrect_client_credentials' } };
      if (!g || c.body.redirect_uri !== CALLBACK || createHash('sha256').update(c.body.code_verifier).digest('base64url') !== g.challenge) return { status: 200, body: { error: 'bad_verification_code', error_description: `code ${c.body.code} is wrong` } };
      const token = `ghu_${randomBytes(12).toString('hex')}`;
      const refresh = `ghr_${randomBytes(12).toString('hex')}`;
      this.tokens.set(token, g.login);
      this.secrets.push(token, refresh);
      return { status: 200, body: { access_token: token, refresh_token: refresh, expires_in: 28800, token_type: 'bearer', scope: '' } };
    }
    if (c.method === 'DELETE' && path === '/applications/Iv1.reg/token') {
      if (c.auth !== `Basic ${Buffer.from(`Iv1.reg:${CLIENT_SECRET}`).toString('base64')}`) return { status: 401 };
      if (!this.tokens.delete(c.body.access_token)) return { status: 422 };
      this.revoked.push(c.body.access_token);
      return { status: 204 };
    }
    const bearer = c.auth.replace(/^Bearer /, '');
    const repoPath = path.match(/^\/repos\/([^/]+\/[^/]+)(\/.*)?$/);
    const repo = repoPath ? this.repos.get(repoPath[1]!.toLowerCase()) : undefined;
    if (bearer.split('.').length === 3) {
      const [h, p, sig] = bearer.split('.');
      if (!createVerify('RSA-SHA256').update(`${h}.${p}`).verify(PUB, Buffer.from(sig!, 'base64url'))) return { status: 401 };
      const iss = JSON.parse(Buffer.from(p!, 'base64url').toString()).iss as string;
      const app = this.apps.get(iss);
      if (!app) return no;
      const shown = { id: app.installation, client_id: `Iv1.app${iss}`, permissions: app.permissions, repository_selection: 'selected' };
      if (c.method === 'POST' && path === '/app/installations/101/access_tokens') return { status: 201, body: { token: 'ghs_flo', expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
      if (c.method === 'POST' && path === '/app/installations/103/access_tokens') return { status: 201, body: { token: 'ghs_cody', expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
      if (path === '/app') return this.slugs.has(iss) ? { status: 200, body: { slug: this.slugs.get(iss), permissions: app.permissions, events: [] } } : no;
      if (path === '/orgs/acme/installation') return { status: 200, body: shown };
      if (repoPath?.[2] === '/installation') return repo?.apps.has(app.installation) ? { status: 200, body: shown } : no;
      return no;
    }
    // The app of cody writes files, as GitHub lets it: nothing is replaced without its sha, and rules are kept.
    const file = repoPath?.[2]?.match(/^\/contents\/(.+)$/)?.[1];
    if (bearer === 'ghs_cody' && repo && file) {
      if (!repo.apps.has(103)) return no;
      const there = repo.files.get(file);
      if (c.method === 'GET') return there === undefined ? no : { status: 200, body: { type: 'file', encoding: 'base64', content: Buffer.from(there).toString('base64').replace(/(.{60})/g, '$1\n') } };
      if (repo.rulesets.length) return { status: 409, body: { message: 'Repository rule violations found' } };
      if (there !== undefined) return { status: 422, body: { message: '"sha" wasn\'t supplied.' } };
      repo.files.set(file, Buffer.from(c.body.content, 'base64').toString());
      repo.committed.push(file);
      return { status: 201, body: {} };
    }
    // An agent's own app reads what it is on, and has no say in who is an admin.
    if (bearer === 'ghs_flo') return repo?.apps.has(101) ? { status: 200, body: this.show(repo) } : no;
    const login = this.tokens.get(bearer);
    if (!login) return { status: 401, body: { message: 'Bad credentials' } };
    if (path === '/user') return { status: 200, body: { login } };
    if (path === '/user/installations') return { status: 200, body: { total_count: 1, installations: [{ ...registered(), id: 5, account: { login: 'elsewhere' } }, ...(this.registration ? [this.registration] : [])] } };
    const put = path.match(/^\/user\/installations\/(\d+)\/repositories\/(\d+)$/);
    if (c.method === 'PUT' && put) {
      const r = [...this.repos.values()].find((x) => x.id === Number(put[2]));
      if (!r || !r.admins.includes(login)) return no;
      if (r.apps.has(Number(put[1]))) return { status: 304 };
      r.apps.add(Number(put[1]));
      return { status: 204 };
    }
    if (c.method === 'POST' && (path === '/orgs/acme/repos' || repoPath?.[2] === '/generate')) {
      const name = `acme/${c.body.name}`;
      if (!this.registration) return { status: 403, body: { message: 'Resource not accessible by integration' } };
      if (this.repos.has(name.toLowerCase())) return { status: 422, body: { message: 'Repository creation failed.', errors: [{ message: 'name already exists on this account' }] } };
      const r = this.add(name, { private: c.body.private, admins: [login], authors: [login], apps: new Set(this.newRepoInApp ? [101] : []) });
      return { status: 201, body: this.show(r, login) };
    }
    // A user token reaches only what the registration app is on, and what is public.
    if (!repo || (repo.private && !this.registration)) return no;
    if (c.method === 'PUT' && repoPath?.[2] === '/topics') return repo.admins.includes(login) ? ((repo.topics = c.body.names), { status: 200, body: { names: repo.topics } }) : { status: 403 };
    if (repoPath?.[2] === '/rulesets' && repo.admins.includes(login)) return c.method === 'POST' ? (repo.rulesets.push(c.body), { status: 201, body: { id: 1, ...c.body } }) : { status: 200, body: repo.rulesets };
    if (repo.private && repo.hiddenFrom?.includes(login)) return no;
    if (repoPath?.[2] === '/commits') return repo.authors.length ? { status: 200, body: repo.authors.slice(0, 2).map((a) => ({ author: a && { login: a } })) } : { status: 409, body: { message: 'Git Repository is empty.' } };
    return repoPath && !repoPath[2] ? { status: 200, body: this.show(repo, login) } : no;
  }

  async listen() {
    this.server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const x of req) chunks.push(x as Buffer);
      const raw = Buffer.concat(chunks).toString();
      const c: Call = { method: req.method!, path: req.url!, auth: String(req.headers.authorization ?? ''), body: !raw ? undefined : String(req.headers['content-type']).includes('json') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw)) };
      this.calls.push(c);
      const forced = await this.on(c);
      const r = forced && forced !== 'drop' ? forced : this.answer(c);
      if (forced === 'drop') return void req.socket.destroy();
      res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers });
      res.end(r.body === undefined ? undefined : JSON.stringify(r.body));
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.base = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }

  /** Calls as a person that change something. */
  writes(): string[] {
    return this.calls.filter((c) => c.auth.startsWith('Bearer ghu_') && c.method !== 'GET').map((c) => `${c.method} ${c.path}`);
  }
}

describe('a repo set up with one sign-in of a person at GitHub (GAP-572)', { concurrency: false }, () => {
  const gh = new FakeGitHub();
  let cp: http.Server;
  let port = 0;
  let dir = '';
  let state: FactoryState;
  const stored = new Map<string, string>();
  const tokens: Record<string, string> = {};
  const logged: string[] = [];
  const answers: string[] = [];
  let from = 0;
  const console0 = { log: console.log, warn: console.warn, error: console.error, info: console.info };

  before(async () => {
    for (const k of Object.keys(console0) as Array<keyof typeof console0>) console[k] = (...a: unknown[]) => void logged.push(a.map((x) => (x instanceof Error ? String(x.stack) : typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
    dir = mkdtempSync(join(tmpdir(), 'gh-repo-setup-'));
    await gh.listen();
    const principals = await PrincipalStore.open();
    const grants = await GrantStore.open(undefined, { principals });
    for (const id of ['pat', 'sam', 'vic', 'boss']) await principals.create({ id: `user:${id}`, displayName: id, emails: [`${id}@example.com`], by: 'user:admin' });
    for (const id of ['pat', 'sam']) for (const agent of ['flo', 'cody']) await grants.grant({ subject: `user:${id}`, scope: { kind: 'agent', id: agent }, role: 'member', by: 'user:admin', granterIsAdmin: true });
    await grants.grant({ subject: 'user:boss', scope: { kind: 'fleet' }, role: 'admin', by: 'user:admin', granterIsAdmin: true });
    const secretValues = new Set<string>();
    const ledger = new FileLedger(join(dir, 'ledger.jsonl'), { secrets: () => secretValues });
    const providers = [{ name: 'mem', get: async (n: string) => stored.get(n), put: async (n: string, v: string) => void stored.set(n, v), delete: async (n: string) => void stored.delete(n) }];
    state = {
      registryDir: join(dir, 'registry'),
      githubReposDir: join(dir, 'github-repos'),
      agents: new Map([...FLEET, 'donna'].map((id) => [id, { id, name: id, state: 'IDLE', roles: [], requires: [] } as never])),
      ledger,
      auth: bearerAuth([{ name: 'admin', token: 'admin-token', roles: ['admin'] }]),
      principals,
      grants,
      version: 'test',
      providers,
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('repo-setup-run-token-secret-0123456789'), // secret-scan:allow (test fixture)
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues,
      idleMs: 0,
      idleTimers: new Map(),
      callbacks: { signingKey: SIGNING, allowInsecure: true, attempts: 1, backoffMs: 0 },
      publicBaseUrl: FACTORY,
      consoleBaseUrl: FACTORY,
      githubApiBase: gh.base,
      asIssuer: ISS,
      asKeys: { current: await generateEphemeralAsKey('repo-setup'), ephemeral: false },
      keys: await ApiKeyStore.open(),
      mcpOAuthStore: await McpOAuthStore.open(),
      sessions: new SessionStore(),
      systems: await SystemsStore.open(join(dir, 'systems'), ledger),
    } as unknown as FactoryState;
    await state.systems!.importRoutes([SYSTEM], 'migration:test');
    state.connections = new ConnectionKeymaster({
      providers, ledger, secretValues, getProvider: (name) => state.systems?.getConnectionProvider(name),
      // The approved addresses are GitHub's; the stand-in answers for them.
      fetch: ((url: string, init?: RequestInit) => fetch(String(url).replace('https://github.com', gh.base), init)) as typeof fetch,
    });
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
    for (const n of ['fleet', 'other']) await state.mcpOAuthStore!.upsertAdminClient({ clientId: `addon-${n}`, clientName: `Add-on ${n}`, redirectUris: [`${FACTORY}/${n}/auth/callback`], firstParty: true });
    for (const who of ['pat', 'sam', 'vic', 'boss']) tokens[who] = await signIn(who, 'addon-fleet');
    tokens.other = await signIn('pat', 'addon-other');
    tokens.cli = await signIn('pat', 'mcpc_0123');
    tokens.admin = 'admin-token';
  });

  after(() => {
    Object.assign(console, console0);
    cp.close();
    gh.server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    gh.reset();
    rmSync(join(dir, 'github-repos'), { recursive: true, force: true });
    stored.clear();
    state.secretCache?.clear();
    from = state.ledger.query({}).length;
    state.addons = new Map(['fleet', 'other'].map((name) => [name, { name, path: `/${name}` } as never]));
    [...FLEET, 'donna'].forEach((id, i) => {
      const n = githubAppSecretNames(id);
      stored.set(n.id, String(i + 1)).set(n.slug, `${id}-app`).set(n.privateKey, PEM);
      mkdirSync(join(dir, 'registry', 'github-apps'), { recursive: true });
      writeFileSync(join(dir, 'registry', 'github-apps', `${id}.json`), JSON.stringify({ orgs: ['acme'] }));
    });
    stored.set(CLIENT_NAME, JSON.stringify({ client_id: 'Iv1.reg', client_secret: CLIENT_SECRET }));
    writeFileSync(join(dir, 'registry', 'github-apps', '_registration.json'), JSON.stringify(REGISTRATION));
  });

  async function signIn(who: string, clientId: string): Promise<string> {
    const verifier = `verifier_${randomBytes(24).toString('hex')}`;
    const redirectUri = 'http://127.0.0.1:9/callback';
    const code = state.mcpOAuthStore!.storeAuthCode({ clientId, principalId: `user:${who}`, redirectUri, codeChallenge: createHash('sha256').update(verifier).digest('base64url'), codeChallengeMethod: 'S256', scope: 'mcp:full', resource: `${ISS}/api`, amr: ['oidc'] });
    const res = await fetch(`http://127.0.0.1:${port}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier, resource: `${ISS}/api` }).toString(),
    });
    const body = (await res.json()) as { access_token?: string };
    assert.equal(res.status, 200, JSON.stringify(body));
    return body.access_token!;
  }

  async function api(method: string, path: string, body?: unknown, who = 'pat', headers: Record<string, string> = {}) {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/${path}`, {
      method, redirect: 'manual', headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[who]}`, ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    answers.push(text);
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed, headers: res.headers };
  }
  const ready = (org = 'acme', who = 'pat', agent = 'flo') => api('GET', `keymaster/agents/${agent}/github-app/repo-setup?org=${org}`, undefined, who);
  const start = (over: Record<string, unknown> = {}, who = 'pat', agent = 'flo') =>
    api('POST', `keymaster/agents/${agent}/github-app/repo-setup/start`, { repo: 'acme/widget-shop', create: CREATE, apps: FLEET, redirectUri: CALLBACK, ...over }, who);
  const finish = (code: string, st: string, who = 'pat') => api('POST', 'keymaster/github-app/repo-setup/finish', { code, state: st }, who);
  /** The whole way: start, yes at GitHub, finish. The token is over whatever came of it. */
  async function go(over: Record<string, unknown> = {}, login = 'pat-example') {
    const s = await start(over);
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const r = await finish(gh.approve(s.body.authorizeUrl, login), s.body.state);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(gh.tokens.size, 0, 'the token was revoked');
    return r.body;
  }
  const existing = { create: undefined };
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const results = (b: any) => b.apps.map((a: any) => a.result);
  /** This test's ledger rows of one action. */
  const rows = (action: string) => state.ledger.query({}).slice(from).filter((e) => e.action === action);
  const failing = (method: string, end: string, reply: Reply | 'drop') => { gh.on = (c) => (c.method === method && c.path.endsWith(end) ? reply : undefined); };

  it('is ready, or says what is missing', async () => {
    const r = await ready();
    assert.deepEqual([r.status, r.body, r.headers.get('cache-control')], [200, { ready: true }, 'no-store']);
    assert.equal(gh.calls.length, 0, 'there is no key to ask GitHub with');
    assert.deepEqual((await ready('ACME')).body, { ready: true });
    assert.deepEqual((await ready('elsewhere')).body, { ready: false, missing: ['org'] }, 'the app is of one organization');
    stored.set(CLIENT_NAME, JSON.stringify({ client_id: 'Iv1.app1', client_secret: CLIENT_SECRET }));
    assert.deepEqual((await ready()).body, { ready: false, missing: ['registration_app'] }, 'the client of an agent\'s app is not this one');
    const s = await start();
    assert.deepEqual([s.status, s.body], [503, { error: 'not_ready', missing: ['registration_app'] }]);
    stored.delete(CLIENT_NAME);
    assert.deepEqual((await ready()).body, { ready: false, missing: ['registration_app'] });
    stored.set(CLIENT_NAME, JSON.stringify({ client_id: 'Iv1.reg', client_secret: 'rotated-secret-0123' }));
    assert.deepEqual((await ready()).body, { ready: true }, 'a new secret of the same app');
    rmSync(join(dir, 'registry', 'github-apps', '_registration.json'));
    assert.deepEqual((await ready()).body, { ready: false, missing: ['registration_app'] });
  });

  it('a registration app that was replaced after the start is asked for again, and the state stays usable', async () => {
    const s = (await start()).body;
    const code = gh.approve(s.authorizeUrl);
    const was = stored.get(CLIENT_NAME)!;
    stored.set(CLIENT_NAME, JSON.stringify({ client_id: 'Iv1.other', client_secret: CLIENT_SECRET }));
    const no = await finish(code, s.state);
    assert.deepEqual([no.status, no.body, gh.codes.has(code)], [503, { error: 'not_ready', missing: ['registration_app'] }, true]);
    stored.set(CLIENT_NAME, was);
    assert.equal((await finish(code, s.state)).body.createdNow, true);
  });

  it('no agent needs an app of its own for the sign-in, and no app\'s key is used for it', async () => {
    gh.newRepoInApp = false;
    for (const v of Object.values(githubAppSecretNames('flo'))) stored.delete(v);
    gh.apps.delete('1');
    assert.deepEqual((await ready()).body, { ready: true });
    const b = await go();
    assert.deepEqual([b.createdNow, results(b), 'code' in b], [true, ['not-installed', 'added', 'added'], false]);
  });

  it('a repo that is there and has no agent yet gets them all with the one sign-in', async () => {
    const repo = gh.add('acme/widget-shop', { apps: new Set() });
    const b = await go(existing);
    assert.deepEqual([b.admin, results(b), [...repo.apps].sort(), 'code' in b], [true, ['added', 'added', 'added'], [101, 102, 103], false]);
  });

  it('says what is wrong with the registration app at GitHub, read with the person\'s token, before anything is changed', async () => {
    const cases: Array<[string, () => unknown]> = [
      ['registration_app_not_installed', () => (gh.registration!.suspended_at = '2027-01-01T00:00:00Z')],
      ['registration_app_not_all_repos', () => (gh.registration!.repository_selection = 'selected')],
      ['registration_app_permission', () => delete gh.registration!.permissions.installation_repositories],
      ['registration_app_permission', () => (gh.registration!.permissions.administration = 'read')],
    ];
    for (const [code, change] of cases) {
      gh.reset();
      gh.add('acme/old-shop');
      change();
      for (const b of [await go(), await go({ repo: 'acme/old-shop', ...existing })]) assert.deepEqual([b.code, b.createdNow, b.apps], [code, false, []]);
      assert.deepEqual(gh.writes(), []);
    }
    // Not there at all. GitHub shows the same to someone who sees nothing in the organization, so a create call is tried.
    gh.reset();
    gh.registration = undefined;
    assert.equal((await go({ repo: 'acme/old-shop', ...existing })).code, 'registration_app_not_installed');
    gh.add('acme/open-shop', { private: false });
    assert.equal((await go({ repo: 'acme/open-shop', ...existing })).code, 'registration_app_not_installed');
    assert.deepEqual(gh.writes(), []);
    assert.equal((await go()).code, 'registration_app_not_installed');
    failing('GET', '/user/installations?per_page=100&page=1', { status: 404 });
    assert.equal((await go()).code, 'github_unavailable');
    gh.reset();
    gh.on = (c) => (c.path.startsWith('/user/installations?') ? { status: 200, body: { installations: [] } } : undefined);
    assert.equal((await go()).createdNow, true, 'the first repo of someone GitHub shows no installation to');
  });

  const RULES = {
    name: 'fleet-default-branch', adminBypass: true,
    rules: [
      { type: 'deletion' }, { type: 'non_fast_forward' },
      { type: 'pull_request', parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true, require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: false } },
      { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: 'ci / test' }] } },
    ],
  };
  const ruled = { create: { ...CREATE, ruleset: RULES } };

  it('protects the default branch of a repo it created with the rules that were asked for, once', async () => {
    const b = await go(ruled);
    assert.deepEqual([b.createdNow, b.ruleset, 'code' in b], [true, 'added', false]);
    const repo = gh.repos.get('acme/widget-shop')!;
    assert.deepEqual(repo.rulesets, [{
      name: RULES.name, target: 'branch', enforcement: 'active', bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }],
      conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, rules: RULES.rules,
    }]);
    assert.deepEqual(gh.writes().slice(-2), ['PUT /repos/acme/widget-shop/topics', 'POST /repos/acme/widget-shop/rulesets'], 'after everything else');
    const again = await go(ruled);
    assert.deepEqual([again.madeEarlier, again.ruleset, repo.rulesets.length], [true, 'already', 1]);
    repo.rulesets = [];
    assert.equal('ruleset' in (await go()), false, 'only when asked');
    assert.equal(repo.rulesets.length, 0);
    fresh();
    await go({ create: { ...CREATE, ruleset: { ...RULES, adminBypass: undefined } } });
    assert.deepEqual(gh.repos.get('acme/widget-shop')!.rulesets[0].bypass_actors, [], 'nobody goes around them unless asked');
  });

  it('never calls a repo protected when GitHub refused the rules, and adds them in a later try', async () => {
    for (const [reply, code] of [
      [{ status: 403, body: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' } }, 'ruleset_needs_plan'],
      [{ status: 422, body: { message: 'Validation Failed' } }, 'ruleset_refused'],
    ] as const) {
      fresh();
      gh.on = (c) => (c.method === 'POST' && c.path.endsWith('/rulesets') ? reply : undefined);
      const b = await go(ruled);
      assert.deepEqual([b.code, b.ruleset, b.createdNow, results(b)], [code, 'refused', true, ['already', 'added', 'added']]);
      gh.on = () => undefined;
      assert.deepEqual([(await go(ruled)).ruleset, gh.repos.get('acme/widget-shop')!.rulesets.length], ['added', 1]);
    }
  });

  const FILES = [{ path: 'sdlc.yaml', content: 'name: widget-shop\n# é\n' }, { path: '.github/workflows/ci.yml', content: `on: push\n${'#'.repeat(5000)}\n` }];
  const filed = { create: { ...CREATE, ruleset: RULES, files: FILES, filesBy: 'cody' } };
  const shop = () => gh.repos.get('acme/widget-shop')!;
  const waiting = () => readdirSync(join(dir, 'github-repos', 'files'));

  it('commits the first files as the named agent\'s app, after the apps and before the rules', async () => {
    const b = await go(filed);
    assert.deepEqual([b.createdNow, b.files, b.ruleset, 'code' in b], [true, 'added', 'added', false]);
    assert.deepEqual([...shop().files], FILES.map((f) => [f.path, f.content]));
    const order = gh.calls.filter((c) => c.method !== 'GET').map((c) => c.path.replace(/^\/repos\/acme\/widget-shop/, ''));
    assert.deepEqual(order.slice(-4), ['/contents/sdlc.yaml', '/contents/.github/workflows/ci.yml', '/rulesets', '/applications/Iv1.reg/token']);
    assert.ok(order.findIndex((x) => x.startsWith('/user/installations/103/')) < order.indexOf('/contents/sdlc.yaml'));
    assert.deepEqual(gh.calls.filter((c) => c.path.includes('/contents/')).every((c) => c.auth === 'Bearer ghs_cody'), true, 'never with the person\'s token');
    assert.equal(rows('GITHUB_REPO_FILES_ADDED').length, 2, 'one for each file');
    assert.deepEqual(waiting(), [], 'nothing of them stays in the factory');
    const again = await go(filed);
    assert.deepEqual([again.madeEarlier, again.files, again.ruleset, shop().committed.length], [true, 'already', 'already', 2]);
    assert.equal('files' in (await go()), false, 'only when asked');
  });

  it('never overwrites a file, writes none of the others then, and adds no rules', async () => {
    gh.on = (c) => (c.path === '/orgs/acme/repos' ? undefined : c.method === 'PUT' && c.path.endsWith('/topics') && !shop().files.size ? (shop().files.set('sdlc.yaml', 'theirs'), undefined) : undefined);
    const b = await go(filed);
    assert.deepEqual([b.code, b.files, 'ruleset' in b, results(b)], ['files_refused', 'refused', false, ['already', 'added', 'added']]);
    assert.deepEqual([[...shop().files], shop().rulesets], [[['sdlc.yaml', 'theirs']], []]);
    gh.on = () => undefined;
    shop().files.clear();
    const later = await go(filed);
    assert.deepEqual([later.madeEarlier, later.files, later.ruleset, 'code' in later], [true, 'added', 'added', false]);
  });

  it('goes on after files that were half done, refused, or not answered', async () => {
    let written = 0;
    for (const [reply, code, files] of [[{ status: 403, body: { message: 'Resource not accessible by integration' } }, 'files_refused', 'refused'], [{ status: 502 }, 'github_unavailable', undefined], [{ status: 403, headers: { 'retry-after': '60' } }, 'github_unavailable', undefined]] as const) {
      fresh();
      gh.on = (c) => (c.method === 'PUT' && c.path.endsWith('/ci.yml') ? reply : undefined);
      const b = await go(filed);
      assert.deepEqual([b.code, b.files, 'ruleset' in b, shop().committed], [code, files, false, ['sdlc.yaml']]);
      assert.equal(rows('GITHUB_REPO_FILES_ADDED').length, ++written, 'the one that was committed is on record');
      gh.on = () => undefined;
      assert.deepEqual([(await go(filed)).files, shop().committed, shop().rulesets.length], ['added', ['sdlc.yaml', '.github/workflows/ci.yml'], 1]);
      written++;
    }
    // GitHub is still filling the repo: one that appears meanwhile with the same content is done.
    fresh();
    let n = 0;
    gh.on = (c) => (c.method === 'PUT' && c.path.endsWith('/sdlc.yaml') && n++ === 0 ? (shop().files.set('sdlc.yaml', FILES[0]!.content), { status: 409 }) : undefined);
    assert.deepEqual([(await go(filed)).files, shop().committed], ['added', ['.github/workflows/ci.yml']]);
    fresh();
    gh.apps.delete('3');
    gh.on = () => undefined;
    assert.deepEqual([(await go(filed)).code, shop().rulesets], ['files_refused', []], 'the app is not on the organization');
  });

  it('writes no file to a repo it did not make', async () => {
    gh.add('acme/widget-shop', { topics: ['theirs'] });
    assert.equal((await go(filed)).code, 'repo_exists');
    assert.equal(gh.calls.some((c) => c.path.includes('/contents/')), false);
  });

  it('writes no file and no rules to a repo that only carries the topics of the request', async () => {
    for (const files of [{}, { files: FILES, filesBy: 'cody' }]) {
      fresh();
      const repo = gh.add('acme/widget-shop', { topics: [...CREATE.topics] });
      const b = await go({ create: { ...CREATE, ruleset: RULES, ...files } });
      assert.deepEqual([b.code, b.files, b.ruleset], 'files' in files ? ['files_refused', 'refused', undefined] : ['ruleset_refused', undefined, 'refused']);
      assert.deepEqual([repo.files.size, repo.rulesets], [0, []]);
      assert.equal(gh.calls.some((c) => c.path.includes('/contents/') || c.path.includes('/rulesets')), false);
      assert.equal('code' in (await go()), false, 'its apps are added as before');
    }
    // The factory made one of that name, and this is another.
    fresh();
    await go(filed);
    gh.repos.clear();
    gh.add('acme/widget-shop', { topics: [...CREATE.topics] });
    assert.equal((await go(filed)).code, 'files_refused');
  });

  it('commits as an agent only for someone who may wake it, asked again at the finish', async () => {
    const as = (filesBy: string) => ({ create: { ...CREATE, files: FILES, filesBy } });
    const no = await start(as('archie'));
    assert.deepEqual([no.status, no.body.error], [403, 'forbidden']);
    const s = (await start(as('cody'))).body;
    const code = gh.approve(s.authorizeUrl);
    const body = JSON.parse(Buffer.from(s.state.split('.')[0], 'base64url').toString());
    body.signIn.request.create.filesBy = 'archie';
    assert.equal((await finish(code, signConsentState(KEY, body))).status, 403);
    assert.equal(gh.codes.has(code), true);
  });

  it('refuses any other file', async () => {
    const big = 'x'.repeat(64 * 1024);
    const many = Array.from({ length: 10 }, (_, i) => ({ path: `.github/workflows/w${i}.yml`, content: big }));
    assert.equal((await start({ create: { ...CREATE, files: many, filesBy: 'cody' } })).status, 200, 'ten full files');
    for (const over of [
      ...['README.md', '/sdlc.yaml', './sdlc.yaml', 'x/sdlc.yaml', 'sdlc.yaml\n', '.github/workflows/../x.yml', '.github/workflows/a/b.yml', '.github/workflows/.yml', '.github/workflows/a.yaml', '.github/workflows/a b.yml', '.github/workflows/a?ref=x.yml', 5].map((path) => ({ files: [{ path, content: 'x' }] })),
      ...['', 5, 'a\u0000', '\ud800', `${big}x`, 'é'.repeat(40_000)].map((content) => ({ files: [{ path: 'sdlc.yaml', content }] })),
      { files: [] }, { files: 'sdlc.yaml' }, { files: [null] }, { files: [{ ...FILES[0], sha: 'x' }] }, { files: [FILES[0], FILES[0]] }, { files: [...many, FILES[0]] },
      { files: [{ path: '.github/workflows/A.yml', content: 'x' }, { path: '.github/workflows/a.yml', content: 'x' }] },
      { filesBy: undefined }, { filesBy: 'donna' }, { filesBy: 'nobody' }, { files: undefined },
    ]) {
      const bad = await start({ create: { ...CREATE, files: FILES, filesBy: 'cody', ...over } });
      assert.deepEqual([bad.status, bad.body.error], [400, 'bad_input'], JSON.stringify(over).slice(0, 200));
    }
    assert.equal((await start({ apps: ['flo'], create: { ...CREATE, files: FILES, filesBy: 'cody' } })).status, 400, 'not one of the apps asked for');
  });

  it('files that were changed or are gone are not used, and a person keeps twenty starts at most', async () => {
    const s = (await start(filed)).body;
    const code = gh.approve(s.authorizeUrl);
    assert.ok(s.authorizeUrl.length < 4000, 'they are not in the address');
    const file = join(dir, 'github-repos', 'files', waiting()[0]!);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const was = readFileSync(file, 'utf8');
    for (const change of [() => writeFileSync(file, was.replace('widget', 'other')), () => rmSync(file)]) {
      change();
      assert.deepEqual([(await finish(code, s.state)).body, gh.codes.has(code)], [{ error: 'state_invalid' }, true]);
    }
    for (let i = 0; i < 22; i++) await start(filed);
    assert.equal(waiting().length, 20);
    const old = (Date.now() - 12 * 60_000) / 1000;
    for (const f of waiting()) utimesSync(join(dir, 'github-repos', 'files', f), old, old);
    await start(filed, 'sam');
    assert.equal(waiting().length, 1, 'old ones are removed');
  });

  it('refuses rules it does not know exactly', async () => {
    const [, , pr, checks] = RULES.rules as any[];
    const param = (rule: any, over: object) => [{ ...rule, parameters: { ...rule.parameters, ...over } }];
    for (const over of [
      { name: '' }, { name: '../x' }, { adminBypass: 'yes' }, { bypass_actors: [] }, { enforcement: 'disabled' }, { rules: [] }, { rules: 'deletion' }, { rules: [null] },
      { rules: [{ type: 'deletion' }, { type: 'deletion' }] }, { rules: [{ type: 'deletion', parameters: {} }] }, { rules: [{ type: 'workflows', parameters: {} }] }, { rules: [{ type: 'deletion', x: 1 }] }, { rules: [{ type: 'pull_request' }] },
      { rules: param(pr, { required_approving_review_count: 11 }) }, { rules: param(pr, { required_approving_review_count: '1' }) }, { rules: param(pr, { require_code_owner_review: undefined }) }, { rules: param(pr, { required_reviewers: [] }) }, { rules: param(pr, { allowed_merge_methods: ['push'] }) },
      { rules: param(checks, { required_status_checks: [] }) }, { rules: param(checks, { required_status_checks: [{ context: 'a\nb' }] }) }, { rules: param(checks, { required_status_checks: [{ context: 'a', integration_id: -1 }] }) }, { rules: param(checks, { required_status_checks: [{ context: 'a', app: 1 }] }) },
      { rules: param(checks, { required_status_checks: Array.from({ length: 20 }, (_, i) => ({ context: `${i}`.padEnd(100, 'x') })) }) },
    ]) {
      const bad = await start({ create: { ...CREATE, ruleset: { ...RULES, ...over } } });
      assert.deepEqual([bad.status, bad.body.error], [400, 'bad_input'], JSON.stringify(over));
    }
    assert.equal((await start({ create: { ...CREATE, ruleset: null } })).status, 400);
  });

  it('only for a person themselves, through the one add-on, with the privilege to wake the agent', async () => {
    tokens.run = await state.runTokens!.mint({ runId: state.runs.create({ agentId: 'flo', state: 'WORKING', actor: 'user:pat', trigger: 'test' }).runId, agentId: 'flo' });
    for (const [who, status] of [['other', 403], ['cli', 403], ['admin', 403], ['vic', 403], ['run', 401], ['nobody', 401]] as const) {
      for (const r of [await ready('acme', who), await start({}, who)]) assert.equal(r.status, status, who);
      const s = (await start()).body;
      const f = await finish(gh.approve(s.authorizeUrl), s.state, who);
      assert.equal(f.status, who === 'vic' ? 400 : status, who);
    }
    const s = (await start()).body;
    const state0 = JSON.parse(Buffer.from(s.state.split('.')[0], 'base64url').toString());
    const other = signConsentState(KEY, { ...state0, agentId: 'archie' });
    assert.equal((await finish(gh.approve(s.authorizeUrl), other)).status, 403, 'the privilege is asked again, for the agent in the state');
    const asPat = await api('GET', 'keymaster/agents/flo/github-app/repo-setup?org=acme', undefined, 'boss', { 'x-factory-act-as': 'user:pat' });
    assert.equal(asPat.status, 403, 'an admin who acts as someone is not that person');
    assert.equal((await ready('acme', 'pat', 'archie')).status, 403, 'another agent needs its own privilege');
    assert.equal(gh.calls.some((c) => c.path.startsWith('/login') || c.method !== 'GET'), false, 'no code was used and nothing was changed');
    state.addons!.delete('fleet');
    assert.equal((await ready()).status, 403, 'an add-on that was removed');
  });

  const apps = (repo = 'acme/widget-shop', who = 'pat', agent = 'flo') => api('GET', `keymaster/agents/${agent}/github-app/repo-setup/apps?repo=${encodeURIComponent(repo)}`, undefined, who);
  const flags = (b: any) => b.apps.map((a: any) => a.installed);

  it('says which apps are on one repo, to who may start, and nothing of another repo', async () => {
    gh.add('acme/apps-one');
    gh.add('acme/secret-other', { apps: new Set([101, 102, 103]) });
    const before = rows('GITHUB_REPO_SETUP_STARTED').length + state.ledger.query({}).length;
    const r = await apps('acme/apps-one');
    assert.deepEqual([r.status, r.headers.get('cache-control')], [200, 'no-store']);
    assert.deepEqual(r.body, { repo: 'acme/apps-one', apps: FLEET.map((id, i) => ({ agentId: id, app: `${id}-app`, installUrl: `https://github.com/apps/${id}-app/installations/new`, installed: i === 0 })) });
    const onRepo = () => gh.calls.filter((c) => c.path !== '/app');
    assert.equal(gh.calls.every((c) => c.method === 'GET'), true);
    assert.equal(onRepo().every((c) => c.path === '/repos/acme/apps-one/installation'), true);
    assert.equal(state.ledger.query({}).length, before, 'nothing is written');
    gh.repos.get('acme/apps-one')!.apps.add(102);
    assert.deepEqual(flags((await apps('acme/apps-one')).body), [true, false, false], 'kept for a few seconds');
    assert.equal(onRepo().length, 3);
    assert.deepEqual(flags((await apps('acme/not-there')).body), [false, false, false]);
    assert.deepEqual(flags((await apps('elsewhere/x')).body), [false, false, false], 'an organization the apps are not chosen for');
    gh.on = (c) => (c.path === '/repos/acme/apps-down/installation' ? { status: 502 } : undefined);
    assert.deepEqual(flags((await apps('acme/apps-down')).body), [null, null, null]);
    gh.on = () => 'drop';
    assert.deepEqual(flags((await apps('acme/apps-gone')).body), [null, null, null]);
  });

  it('knows nothing of a repo that has moved, or when the key of an app cannot be read', async () => {
    gh.on = (c) => (c.path === '/repos/acme/old-name/installation' ? { status: 301, headers: { location: `${gh.base}/repositories/1` } } : undefined);
    assert.deepEqual(flags((await apps('acme/old-name')).body), [null, null, null]);
    const name = githubAppSecretNames('flo').privateKey;
    const real = state.providers;
    state.providers = real.map((p) => ({ ...p, get: (n: string) => (n === name ? Promise.reject(new Error('store is down')) : p.get(n)) }));
    state.secretCache?.delete(name);
    try {
      assert.deepEqual(flags((await apps('acme/no-key')).body), [null, false, false]);
    } finally {
      state.providers = real;
    }
  });

  it('links a renamed app by the name it has on GitHub now', async () => {
    gh.slugs.set('1', 'flo-renamed');
    const [flo, archie] = (await apps('acme/renamed-app')).body.apps;
    assert.deepEqual([flo.app, flo.installUrl], ['flo-renamed', 'https://github.com/apps/flo-renamed/installations/new']);
    assert.equal(archie.installUrl, 'https://github.com/apps/archie-app/installations/new', 'the stored name when GitHub does not answer');
  });

  it('the apps on a repo are refused as start is, for a bad repo name, and when asked too often', async () => {
    tokens.run = await state.runTokens!.mint({ runId: state.runs.create({ agentId: 'flo', state: 'WORKING', actor: 'user:pat', trigger: 'test' }).runId, agentId: 'flo' });
    for (const [who, agent] of [['other', 'flo'], ['cli', 'flo'], ['admin', 'flo'], ['vic', 'flo'], ['run', 'flo'], ['nobody', 'flo'], ['pat', 'archie']] as const) {
      const [a, s] = [await apps('acme/widget-shop', who, agent), await start({}, who, agent)];
      assert.deepEqual([a.status, a.body], [s.status, s.body], `${who} ${agent}`);
      assert.ok(a.status === 401 || a.status === 403);
    }
    for (const repo of ['', 'acme', 'acme/a/b', 'acme/..', 'acme/x?y']) {
      const bad = await apps(repo);
      assert.deepEqual([bad.status, bad.body.error], [400, 'bad_input'], repo);
    }
    assert.equal(gh.calls.length, 0);
    for (let i = 0; i < 60; i++) assert.equal((await apps(`acme/often-${i}`, 'sam')).status, 200);
    assert.equal((await apps('acme/often-59', 'sam')).status, 200, 'a kept answer does not count');
    const over = await apps('acme/often-60', 'sam');
    assert.deepEqual([over.status, over.body.error], [429, 'rate_limited']);
    assert.ok(Number(over.headers.get('retry-after')) > 0);
    assert.equal((await apps('acme/often')).status, 200, 'another person is not held up');
  });

  it('is off until an admin has approved the system, and serves the add-on it names', async () => {
    const systems = state.systems!;
    const real = systems.getConnectionProvider.bind(systems);
    try {
      systems.getConnectionProvider = () => undefined;
      assert.equal((await ready()).status, 403);
      systems.getConnectionProvider = (id) => ({ ...real(id)!, forAddon: { name: 'other', agents: FLEET } }) as never;
      assert.equal((await ready()).status, 403);
    } finally {
      systems.getConnectionProvider = real;
    }
  });

  it('is no connection of an agent: that consent, import and callback refuse it, and neither state passes for the other', async () => {
    assert.equal((await api('GET', 'connections/flo/github-sign-in/start?scopes=x', undefined, 'admin')).status, 404);
    assert.equal((await api('POST', 'connections/flo/github-sign-in/import', { secretRef: 'X' }, 'admin')).status, 404);
    const s = (await start()).body;
    const code = gh.approve(s.authorizeUrl);
    assert.equal((await api('GET', `connections/github-sign-in/callback?code=${code}&state=${encodeURIComponent(s.state)}`)).status, 404);
    const forAgent = signConsentState(KEY, { agentId: 'flo', provider: 'github-sign-in', scopes: [], actor: 'user:pat', nonce: 'n', exp: Date.now() + 60_000 });
    assert.deepEqual((await finish(code, forAgent)).body, { error: 'state_invalid' });
    assert.equal((await finish(code, s.state)).body.createdNow, true, 'the code was not touched');
  });

  it('start answers GitHub\'s address with exactly the five parameters, and refuses a bad request', async () => {
    const r = await start();
    const u = new URL(r.body.authorizeUrl);
    assert.equal(u.origin + u.pathname, 'https://github.com/login/oauth/authorize');
    assert.deepEqual([...u.searchParams.keys()].sort(), ['client_id', 'code_challenge', 'code_challenge_method', 'redirect_uri', 'state']);
    assert.deepEqual([u.searchParams.get('client_id'), u.searchParams.get('redirect_uri'), u.searchParams.get('state')], ['Iv1.reg', CALLBACK, r.body.state]);
    for (const over of [
      { redirectUri: `${FACTORY}/other/x` }, { redirectUri: `${FACTORY}/fleet/ui/other` }, { redirectUri: 'https://evil.example/fleet/x' }, { redirectUri: `${CALLBACK}?x=1` }, { redirectUri: `${FACTORY}/fleet/../other/x` }, { redirectUri: `${FACTORY}/fleet/%2e%2e/other` }, { redirectUri: undefined },
      { apps: ['flo', 'nobody'] }, { apps: ['flo', 'donna'] }, { apps: [] }, { apps: ['flo', 'flo'] }, { apps: 'flo' }, { apps: [['flo']] },
      { repo: 'acme' }, { repo: 'acme/a/b' }, { repo: 'acme/..' }, { repo: 'acme/x?y' },
      { create: null }, { create: { ...CREATE, visibility: 'secret' } }, { create: { ...CREATE, topics: [] } }, { create: { ...CREATE, topics: ['A b'] } },
      { create: { ...CREATE, template: '../x' } }, { create: { ...CREATE, template: 'acme/tpl', visibility: 'internal' } }, { create: { ...CREATE, description: 'x'.repeat(351) } },
    ]) {
      const bad = await start(over);
      assert.deepEqual([bad.status, bad.body.error], [400, 'bad_input'], JSON.stringify(over));
    }
  });

  it('a new repo is created as the person, the apps are added, it is marked, and the token is revoked, in this order', async () => {
    const b = await go();
    assert.deepEqual(b, {
      repo: 'acme/widget-shop', login: 'pat-example', createdNow: true, madeEarlier: false, admin: true,
      apps: [{ agentId: 'flo', result: 'already' }, { agentId: 'archie', result: 'added' }, { agentId: 'cody', result: 'added' }],
    });
    const repo = gh.repos.get('acme/widget-shop')!;
    assert.deepEqual([repo.topics, [...repo.apps].sort()], [CREATE.topics, [101, 102, 103]]);
    const changes = gh.calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/app/')).map((c) => `${c.method} ${c.path}`);
    assert.deepEqual(changes, [
      'POST /login/oauth/access_token', 'POST /orgs/acme/repos', `PUT /user/installations/102/repositories/${repo.id}`, `PUT /user/installations/103/repositories/${repo.id}`,
      'PUT /repos/acme/widget-shop/topics', 'DELETE /applications/Iv1.reg/token',
    ]);
    assert.deepEqual(gh.calls.find((c) => c.path === '/orgs/acme/repos')!.body, { name: 'widget-shop', description: 'A widget shop', private: true, visibility: 'private', auto_init: true });
    assert.deepEqual(rows('GITHUB_REPO_CREATED').map((e) => [e.agentId, e.actor, e.repo, e.apps]), [['flo', 'user:pat', 'acme/widget-shop', FLEET]]);
    assert.deepEqual(rows('GITHUB_REPO_SETUP_FINISHED').map((e) => [e.repo, e.apps]), [['acme/widget-shop', ['flo:already', 'archie:added', 'cody:added']]]);
    const token = ['SIGN_IN_TOKEN_ISSUED', 'SIGN_IN_TOKEN_REVOKED', 'SIGN_IN_TOKEN_NOT_REVOKED'].map(rows);
    assert.deepEqual(token.map((t) => t.length), [1, 1, 0]);
    assert.equal(token[0]![0]!.requestId, token[1]![0]!.requestId);
    assert.ok(token[0]![0]!.seq < rows('GITHUB_REPO_CREATED')[0]!.seq, 'recorded before it is used');
  });

  it('from a template, and with an app that does not get new repos by itself', async () => {
    gh.newRepoInApp = false;
    const b = await go({ create: { ...CREATE, template: 'acme/tpl' } });
    assert.deepEqual([b.createdNow, results(b), 'code' in b], [true, ['added', 'added', 'added'], false]);
    assert.deepEqual(gh.calls.find((c) => c.path === '/repos/acme/tpl/generate')!.body, { owner: 'acme', name: 'widget-shop', description: 'A widget shop', private: true });
  });

  it('in a repo that is there only the apps are added, and only for its admin', async () => {
    const repo = gh.add('acme/widget-shop', { topics: ['theirs'] });
    const b = await go(existing);
    assert.deepEqual([b.createdNow, b.madeEarlier, b.admin, results(b), repo.topics], [false, false, true, ['already', 'added', 'added'], ['theirs']]);
    repo.admins = [];
    gh.calls = [];
    for (const over of [existing, {}]) {
      repo.topics = over === existing ? ['theirs'] : CREATE.topics;
      const no = await go(over);
      assert.deepEqual([no.code, no.login, no.admin, no.apps], ['not_repo_admin', 'pat-example', false, []]);
    }
    assert.deepEqual(gh.writes(), []);
  });

  it('a repo it cannot use is left alone: missing, someone else\'s, or moved to another name', async () => {
    assert.equal((await go(existing)).code, 'repo_missing');
    gh.add('acme/widget-shop', { topics: ['fleet-made-m2'] });
    assert.equal((await go()).code, 'repo_exists');
    failing('GET', '/repos/acme/widget-shop', { status: 301, headers: { location: `${gh.base}/repositories/1` } });
    assert.equal((await go(existing)).code, 'repo_missing');
    assert.deepEqual(gh.writes(), []);
    gh.on = () => undefined;
    Object.assign(gh.repos.get('acme/widget-shop')!, { apps: new Set(), hiddenFrom: ['pat-example'] });
    assert.equal((await go()).code, 'repo_exists', 'GitHub says so when neither the person nor an app sees it');
    assert.equal(rows('GITHUB_REPO_CREATED').length, 0, 'no row for a repo that was not created');
  });

  it('says why GitHub refused, in every case after the token was revoked', async () => {
    const denied = { status: 403, body: { message: 'You need admin access to the organization before adding a repository to it.' } };
    failing('POST', '/orgs/acme/repos', denied);
    assert.deepEqual(await go(), { repo: 'acme/widget-shop', login: 'pat-example', createdNow: false, madeEarlier: false, admin: false, apps: [], code: 'may_not_create' });
    failing('POST', '/orgs/acme/repos', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
    assert.equal((await go()).code, 'github_unavailable');
    failing('POST', '/generate', { status: 404 });
    assert.equal((await go({ create: { ...CREATE, template: 'acme/tpl' } })).code, 'template_failed');
    failing('GET', '/repos/acme/widget-shop', { status: 403, headers: { 'x-github-sso': 'required; url=https://github.com/orgs/acme/sso?authorization_request=abc' } });
    const sso = await go();
    assert.deepEqual([sso.code, sso.ssoUrl], ['sso_required', 'https://github.com/orgs/acme/sso?authorization_request=abc']);
    failing('GET', '/user', { status: 500 });
    assert.equal((await go()).code, 'github_unavailable');
    for (const status of [500, 429]) {
      failing('POST', '/login/oauth/access_token', { status });
      assert.equal((await go()).code, 'github_unavailable');
    }
    stored.set(CLIENT_NAME, JSON.stringify({ client_id: 'Iv1.reg', client_secret: 'cs-of-last-year' }));
    gh.on = () => undefined;
    assert.equal((await go()).code, 'client_secret_refused');
    assert.ok(logged.some((l) => l.includes('GitHub refused the client id or secret')));
    assert.equal(gh.repos.size, 0);
  });

  it('one app\'s refusal is that app\'s result and does not stop the others', async () => {
    gh.apps.delete('2');
    gh.on = (c) => (c.path.startsWith('/user/installations/103/') ? { status: 403 } : undefined);
    assert.deepEqual(results(await go()), ['already', 'not-installed', 'refused']);
    gh.on = (c) => (c.path.startsWith('/user/installations/103/') ? 'drop' : undefined);
    const again = await go();
    gh.on = (c) => (c.path.startsWith('/user/installations/103/') ? { status: 304 } : undefined);
    assert.deepEqual(results(await go()), ['already', 'not-installed', 'already']);
    assert.deepEqual([again.madeEarlier, results(again), 'code' in again], [true, ['already', 'not-installed', 'refused'], false]);
  });

  /** Nothing is known of an earlier test's repos. */
  const fresh = () => { gh.repos.clear(); rmSync(join(dir, 'github-repos'), { recursive: true, force: true }); };

  /** GitHub does what the call asks, its answer is lost, and the repo does not show at once. */
  async function lose(over: Record<string, unknown> = {}, login?: string) {
    let made = false;
    gh.on = (c) => {
      if (c.method === 'POST' && /\/(orgs\/acme\/repos|repos\/acme\/tpl\/generate)$/.test(c.path)) return (made = true), 'drop';
      return made && c.path === '/repos/acme/widget-shop' ? { status: 404 } : undefined;
    };
    const b = await go(over, login);
    gh.on = () => undefined;
    return b;
  }

  it('a create call whose answer was lost: the same person takes the repo up later', async () => {
    for (const [over, authors] of [[{}, ['pat-example']], [{}, [null]], [{ create: { ...CREATE, template: 'acme/tpl' } }, []]] as const) {
      fresh();
      const lost = await lose(over);
      assert.deepEqual([lost.code, lost.createdNow], ['github_unavailable', false]);
      gh.repos.get('acme/widget-shop')!.authors = [...authors];
      const b = await go(over);
      assert.deepEqual(['code' in b, b.createdNow, b.madeEarlier, results(b)], [false, false, true, ['already', 'added', 'added']]);
      assert.deepEqual(gh.repos.get('acme/widget-shop')!.topics, CREATE.topics);
    }
    assert.equal(rows('GITHUB_REPO_TAKEN_UP').length, 3);
  });

  it('it takes up nothing else: older, of another person, changed, marked, or asked for twice', async () => {
    const shop = () => gh.repos.get('acme/widget-shop')!;
    const cases: Array<[string, () => unknown, string?]> = [
      ['made before the call', () => (shop().created_at = '2026-01-01T00:00:00Z')],
      ['made by someone else', () => (shop().authors = ['sam-example'])],
      ['has more commits', () => (shop().authors = ['pat-example', 'pat-example'])],
      ['has another mark', () => (shop().topics = ['fleet-made-m2'])],
      ['not its admin', () => (shop().admins = [])],
      ['another GitHub account of the person', () => (shop().admins = ['pat-example', 'pat-too'], shop().authors = [null]), 'pat-too'],
    ];
    for (const [what, change, login] of cases) {
      fresh();
      await lose();
      change();
      gh.calls = [];
      const b = await go({}, login);
      assert.deepEqual([b.code, b.createdNow, gh.writes()], ['repo_exists', false, []], what);
    }
    // Two products asked for this name and neither got an answer: it could be either's.
    fresh();
    await lose();
    gh.repos.clear();
    await lose({ create: { ...CREATE, topics: ['fleet-made-m2'] } });
    assert.equal((await go()).code, 'repo_exists');
    // Another person of the factory with the same GitHub account.
    fresh();
    await lose();
    const s = (await start({}, 'sam')).body;
    assert.equal((await finish(gh.approve(s.authorizeUrl), s.state, 'sam')).body.code, 'repo_exists');
  });

  it('takes up nothing made long after the call, empty or not', async () => {
    for (const authors of [[], [null], ['pat-example']]) {
      fresh();
      failing('POST', '/orgs/acme/repos', { status: 502 });
      assert.equal((await go()).code, 'github_unavailable');
      gh.on = () => undefined;
      gh.calls = [];
      const theirs = gh.add('acme/widget-shop', { authors, created_at: new Date(Date.now() + 40 * 86_400_000).toISOString() });
      assert.deepEqual([(await go()).code, gh.writes(), theirs.topics], ['repo_exists', [], []]);
    }
  });

  it('a create call GitHub turned away made nothing, so nothing is taken up for it', async () => {
    for (const reply of [{ status: 429 }, { status: 401 }, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }, { status: 403, headers: { 'retry-after': '60' } }]) {
      fresh();
      failing('POST', '/orgs/acme/repos', reply);
      assert.equal((await go()).code, 'github_unavailable');
      gh.on = () => undefined;
      gh.add('acme/widget-shop', { authors: [] });
      assert.equal((await go()).code, 'repo_exists', JSON.stringify(reply));
    }
  });

  it('a damaged record stops it before anything is changed; one that cannot be written after the create does not', async () => {
    const files = join(dir, 'github-repos');
    for (const bad of ['{"asked":[{"id":1}]}', '{"asked":[null]}', '{"asked":[{"topics":["a"],"attempts":[{}]}]}', '[]', '{']) {
      fresh();
      await lose();
      gh.repos.clear();
      const [name] = readdirSync(files).filter((f) => f.endsWith('.json'));
      writeFileSync(join(files, name!), bad);
      gh.calls = [];
      const s = (await start()).body;
      const r = await finish(gh.approve(s.authorizeUrl), s.state);
      assert.deepEqual([r.status, r.body.error, gh.writes(), gh.tokens.size], [503, 'state_file_damaged', [], 0], bad);
    }
    // Its directory cannot be made: nothing is asked of GitHub.
    fresh();
    writeFileSync(files, '');
    gh.calls = [];
    const s = (await start()).body;
    const r = await finish(gh.approve(s.authorizeUrl), s.state);
    assert.deepEqual([r.status, r.body.error, gh.writes()], [503, 'repo_record_not_written', []]);
    // It breaks after GitHub made the repo: that is done, so it goes on and says so.
    fresh();
    gh.on = (c) => {
      if (c.method === 'POST' && c.path === '/orgs/acme/repos') { rmSync(files, { recursive: true }); writeFileSync(files, ''); }
      return undefined;
    };
    const b = await go();
    assert.deepEqual([b.createdNow, 'code' in b, results(b), gh.repos.get('acme/widget-shop')!.topics], [true, false, ['already', 'added', 'added'], CREATE.topics]);
    fresh();
  });

  it('a repo that appeared while the create call failed is not taken for its result', async () => {
    fresh();
    gh.on = (c) => {
      if (c.method !== 'POST' || c.path !== '/orgs/acme/repos') return undefined;
      gh.add('acme/widget-shop', { authors: ['sam-example'], admins: ['sam-example', 'pat-example'] });
      return { status: 502 };
    };
    const b = await go();
    assert.deepEqual([b.code, b.createdNow, gh.repos.get('acme/widget-shop')!.topics, b.apps], ['github_unavailable', false, [], []]);
    // GitHub's clear no leaves nothing to take up later.
    fresh();
    failing('POST', '/orgs/acme/repos', { status: 403 });
    assert.equal((await go()).code, 'may_not_create');
    gh.on = () => undefined;
    gh.add('acme/widget-shop');
    assert.equal((await go()).code, 'repo_exists');
  });

  it('a private repo the person may not see is not "missing" when the agent\'s app sees it', async () => {
    const repo = gh.add('acme/widget-shop', { admins: [], hiddenFrom: ['pat-example'] });
    const b = await go(existing);
    assert.deepEqual([b.code, b.login], ['not_repo_admin', 'pat-example']);
    assert.equal((await go()).code, 'repo_exists');
    repo.topics = CREATE.topics;
    assert.equal((await go()).code, 'not_repo_admin');
    failing('GET', '/repos/acme/widget-shop/installation', { status: 502 });
    assert.equal((await go(existing)).code, 'github_unavailable', 'not known, so not said to be missing');
    failing('POST', '/access_tokens', { status: 500 });
    assert.equal((await go()).code, 'github_unavailable', 'not known, so not said to be missing');
    assert.deepEqual(gh.writes(), []);
  });

  it('goes on after a half-done try: not marked yet, or GitHub\'s answer to the create call was lost', async () => {
    failing('PUT', '/topics', { status: 500 });
    const part = await go();
    assert.deepEqual([part.code, part.createdNow, part.admin, results(part)], ['repo_not_marked', true, true, ['already', 'added', 'added']]);
    gh.on = () => undefined;
    const b = await go();
    assert.deepEqual([b.createdNow, b.madeEarlier, results(b)], [false, true, ['already', 'already', 'already']]);
    assert.deepEqual(gh.repos.get('acme/widget-shop')!.topics, CREATE.topics);

    // The same name again, but another repo: the id counts.
    failing('PUT', '/topics', { status: 500 });
    gh.repos.clear();
    await go();
    gh.on = () => undefined;
    gh.add('acme/widget-shop');
    assert.equal((await go()).code, 'repo_exists');

    fresh();
    failing('POST', '/orgs/acme/repos', 'drop');
    const lost = await go();
    assert.deepEqual([lost.createdNow, 'code' in lost, gh.repos.get('acme/widget-shop')!.topics], [true, false, CREATE.topics]);
  });

  it('the state works once, for the person who started, for ten minutes', async () => {
    const s = (await start()).body;
    const code = gh.approve(s.authorizeUrl);
    const invalid = { error: 'state_invalid' };
    const [body, sig] = s.state.split('.');
    const changed = `${Buffer.from(Buffer.from(body, 'base64url').toString().replace('widget-shop', 'other-shop')).toString('base64url')}.${sig}`;
    for (const [st, who] of [[s.state, 'sam'], [changed, 'pat'], ['nonsense', 'pat'], ['', 'pat']]) {
      const r = await finish(code, st!, who);
      assert.deepEqual([r.status, r.body], [400, invalid]);
    }
    assert.deepEqual([(await finish('no code', s.state)).body.error, gh.calls.some((c) => c.path.startsWith('/login'))], ['bad_input', false], 'nothing was used up');
    const both = await Promise.all([finish(code, s.state), finish(code, s.state)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], 'two at once: one of them');
    assert.deepEqual((await finish(code, s.state)).body, invalid, 'replayed');

    const late = (await start()).body;
    const lateCode = gh.approve(late.authorizeUrl);
    // The sign-in token itself lasts ten minutes, so the clock moves only once the request is let in.
    const store = state.mcpOAuthStore!;
    const real = store.getClient.bind(store);
    const now = Date.now;
    store.getClient = (id) => ((Date.now = () => now() + 10 * 60_000 + 1000), real(id));
    const r = await finish(lateCode, late.state).finally(() => { Date.now = now; store.getClient = real; });
    assert.deepEqual([r.status, r.body], [400, invalid]);
  });

  it('two finishes for one repo at once: the second is busy and keeps its state; another repo is not held up', async () => {
    const [a, b, c] = [(await start()).body, (await start({ repo: 'acme/Widget-Shop' }, 'sam')).body, (await start({ repo: 'acme/other-shop' })).body];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => {
      gh.on = async (x) => (x.path === '/orgs/acme/repos' && x.body.name === 'widget-shop' ? (r(), await held, undefined) : undefined);
    });
    const first = finish(gh.approve(a.authorizeUrl), a.state);
    await reached;
    const code = gh.approve(b.authorizeUrl);
    try {
      const second = await finish(code, b.state, 'sam');
      assert.deepEqual([second.status, second.body], [409, { error: 'busy' }]);
      assert.equal(gh.codes.has(code), true, 'its code was not used');
      assert.equal((await finish(gh.approve(c.authorizeUrl), c.state)).body.createdNow, true);
    } finally {
      release();
    }
    assert.equal((await first).body.createdNow, true);
    const later = await finish(code, b.state, 'sam');
    assert.deepEqual([later.status, later.body.madeEarlier], [200, true]);
    // A finish that failed holds nothing.
    failing('POST', '/login/oauth/access_token', { status: 500 });
    assert.equal((await go()).code, 'github_unavailable');
    gh.on = () => undefined;
    assert.equal((await go()).madeEarlier, true);
  });

  it('serves only the add-on\'s own agents, asked again at the finish', async () => {
    const no = await start({ apps: ['donna'] });
    assert.deepEqual([no.status, no.body.error], [400, 'bad_input'], 'donna is an agent of this factory, but not of this add-on');
    assert.equal((await ready('acme', 'boss', 'donna')).status, 403);
    assert.equal((await start({}, 'boss', 'donna')).status, 403);
    const s = (await start()).body;
    const systems = state.systems!;
    const real = systems.getConnectionProvider.bind(systems);
    systems.getConnectionProvider = (id) => ({ ...real(id)!, forAddon: { name: 'fleet', agents: ['flo', 'archie'] } }) as never;
    try {
      assert.equal((await finish(gh.approve(s.authorizeUrl), s.state)).status, 403);
    } finally {
      systems.getConnectionProvider = real;
    }
    assert.deepEqual(gh.writes(), []);
  });

  it('a code GitHub does not take, or one from another authorization, is code_refused', async () => {
    const one = (await start()).body;
    const r = await finish('madeup123', one.state);
    assert.deepEqual([r.status, r.body.code, 'login' in r.body], [200, 'code_refused', false]);
    const two = (await start()).body;
    assert.equal((await finish(gh.approve((await start()).body.authorizeUrl), two.state)).body.code, 'code_refused', 'PKCE');
  });

  it('an answer that says nothing about the token does not count as ended', async () => {
    let n = 0;
    gh.on = (c) => (c.method === 'DELETE' && n++ === 0 ? { status: 422 } : undefined);
    await go();
    assert.deepEqual([n, rows('SIGN_IN_TOKEN_REVOKED').length], [2, 1], 'the token still worked, so it was ended again');
    // It is gone already: GitHub does not take it any more.
    gh.on = (c) => (c.method === 'DELETE' ? (gh.tokens.delete(c.body.access_token), { status: 422 }) : undefined);
    await go();
    assert.deepEqual([rows('SIGN_IN_TOKEN_REVOKED').length, rows('SIGN_IN_TOKEN_NOT_REVOKED').length], [2, 0]);
  });

  it('a token GitHub did not end is recorded, and stays redacted', async () => {
    failing('DELETE', '/token', { status: 500 });
    const s = (await start()).body;
    assert.equal((await finish(gh.approve(s.authorizeUrl), s.state)).body.createdNow, true);
    assert.equal(gh.calls.filter((c) => c.method === 'DELETE').length, 2);
    assert.equal(rows('SIGN_IN_TOKEN_NOT_REVOKED').length, 1);
    assert.equal(state.secretValues.has([...gh.tokens.keys()][0]!), true);
    gh.secrets.push(...[...gh.tokens.keys()]);
  });

  it('nothing of a person\'s sign-in is stored, logged, answered or kept in memory', async () => {
    const before = [...stored.keys()].sort();
    const seen = gh.secrets.length;
    await go();
    const secrets = gh.secrets.slice(seen);
    assert.equal(secrets.length, 4, 'the code, the verifier, the token and the refresh token');
    assert.deepEqual([...stored.keys()].sort(), before);
    for (const v of secrets) assert.equal(state.secretValues.has(v), false);
    const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
    const all = [...files(dir).map((f) => readFileSync(f, 'utf8')), ...logged, ...answers, ...stored.values()].join('\n');
    for (const v of gh.secrets) assert.equal(all.includes(v), false);
    assert.equal([...logged, ...answers].join('\n').includes(CLIENT_SECRET), false);
  });

  // Last: from here this factory takes no more sign-ins.
  it('a factory that stops ends the tokens in use, records what it cannot end, and takes no more', async () => {
    fresh();
    gh.add('acme/fourth');
    const [a, b, c, d] = [(await start()).body, (await start({ repo: 'acme/second' })).body, (await start({ repo: 'acme/third' })).body, (await start({ repo: 'acme/fourth', ...existing })).body];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let creating = 0;
    let stuck = '';
    gh.on = async (x) => {
      if (x.path === '/orgs/acme/repos') {
        creating++;
        if (x.body.name === 'second') stuck = x.auth.slice('Bearer '.length);
        await held;
      }
      // The fourth is in the middle of its apps.
      if (x.path.startsWith('/user/installations/102/')) { creating++; await held; }
      // GitHub does not answer for the second one's token.
      if (x.method === 'DELETE' && x.body.access_token === stuck) await held;
      return undefined;
    };
    const running = [finish(gh.approve(a.authorizeUrl), a.state), finish(gh.approve(b.authorizeUrl), b.state), finish(gh.approve(d.authorizeUrl), d.state)];
    while (creating < 3) await pause(10);
    assert.equal(rows('SIGN_IN_TOKEN_ISSUED').length, 3, 'on record before they were used');
    const began = Date.now();
    await endSignIns(state, 400);
    assert.ok(Date.now() - began < 2000);
    assert.deepEqual([gh.tokens.size, gh.tokens.has(stuck)], [1, true]);
    const ids = (action: string) => rows(action).map((e) => e.requestId);
    assert.deepEqual([ids('SIGN_IN_TOKEN_REVOKED').length, ids('SIGN_IN_TOKEN_NOT_REVOKED').length], [2, 1]);
    assert.deepEqual([...ids('SIGN_IN_TOKEN_REVOKED'), ...ids('SIGN_IN_TOKEN_NOT_REVOKED')].sort(), ids('SIGN_IN_TOKEN_ISSUED').sort());
    const code = gh.approve(c.authorizeUrl);
    const no = await finish(code, c.state);
    assert.deepEqual([no.status, no.body, gh.codes.has(code)], [503, { error: 'not_ready' }, true]);
    release();
    const [, , fourth] = await Promise.all(running);
    assert.deepEqual([fourth!.status, fourth!.body.code, fourth!.body.apps], [200, 'github_unavailable', [{ agentId: 'flo', result: 'already' }]], 'no app was refused');
    assert.equal(rows('SIGN_IN_TOKEN_NOT_REVOKED').length, 1, 'one row for each');
  });
});

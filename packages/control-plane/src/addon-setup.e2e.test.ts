// DESIGN_AUTHORITY.md §6.20 AS7, GAP-571, TSK-746: an admin approves once what an add-on may set up; people signed in
// through it then add products without an admin. Real control plane over HTTP, real tokens from /token, a stand-in for GitHub.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bearerAuth, canonicalAccessResource, generateEphemeralAsKey, RunTokens } from '@beercanlabs/factory-auth';
import { ApiKeyStore, ApprovalStore, GrantStore, PrincipalStore } from '@beercanlabs/factory-bouncer';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { memoryAddonHost, MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { TeamStore } from '@beercanlabs/factory-registrar';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { createFactoryServer, type FactoryState } from './app.js';
import { githubAppSecretNames } from './github-app-names.js';
import { SessionStore } from './login.js';
import { McpOAuthStore } from './mcp-oauth.js';

const ADMIN = 'admin-addon-setup';
const ISS = 'https://factory.example';
const API = canonicalAccessResource(ISS, 'api');
const IMAGE = `ghcr.io/example/portal@sha256:${'a'.repeat(64)}`;
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const APPROVAL = {
  teamPrefix: 'fleet-',
  maxTeams: 3,
  agents: [
    { agent: 'cody', serveTeams: true, workflows: [] },
    { agent: 'tessa', serveTeams: true, workflows: ['fleet-tessa.yml'] },
    { agent: 'thanos', serveTeams: false, workflows: ['fleet-thanos.yml'] },
  ],
};
const POLICY = { routes: ['github'], models: ['m1'], budgetUsd: { perDay: 5 }, tokensPerMinute: 100 };
const SHOP = { name: 'Shop', members: ['user:ann', 'user:bob'], repositories: ['acme/shop'] };
type Reply = { status: number; body: any };

describe('AS7 an add-on sets up products inside one approval', { concurrency: false }, () => {
  let dir: string;
  let state: FactoryState;
  let ledger: MemoryLedger;
  let cp: http.Server;
  let gh: http.Server;
  let port = 0;
  /** repository → default branch. The app is installed on these alone; `acme/open` is public and not installed. */
  let repos: Record<string, string>;
  let githubDown = false;
  /** Runs once, while GitHub is being asked. */
  let meanwhile: (() => unknown) | undefined;

  const call = async (who: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${who}` } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  /** What an add-on gets for a person who signs in to it: the code exchange at /token. */
  const signIn = async (person: string, clientId = 'addon-fleet', scope = 'admin'): Promise<string> => {
    const verifier = `verifier_${randomBytes(24).toString('hex')}`;
    const redirectUri = `${ISS}/${clientId.replace('addon-', '')}/auth/callback`;
    const code = state.mcpOAuthStore!.storeAuthCode({ clientId, principalId: `user:${person}`, redirectUri, codeChallenge: createHash('sha256').update(verifier).digest('base64url'), codeChallengeMethod: 'S256', scope, resource: API, amr: ['oidc'] });
    const res = await fetch(`http://127.0.0.1:${port}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier, resource: API }).toString(),
    });
    const body = (await res.json()) as { access_token: string };
    assert.equal(res.status, 200, JSON.stringify(body));
    return body.access_token;
  };
  const approve = (over: Record<string, unknown> = {}) => call(ADMIN, 'PUT', '/addons/fleet/setup-approval', { ...APPROVAL, ...over });
  const put = (who: string, id: string, body: unknown = SHOP) => call(who, 'PUT', `/addons/fleet/teams/${id}`, body);
  const policy = (id: string) => state.policies.get(id);
  const all = () => JSON.stringify(['cody', 'tessa', 'thanos', 'other'].map(policy)) + JSON.stringify(state.teams!.list());
  const actions = (action: string) => ledger.query().filter((e) => e.action === action);
  const start = async () => {
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as AddressInfo).port;
  };

  beforeEach(async () => {
    repos = { 'acme/shop': 'main', 'acme/till': 'trunk', 'acme/desk': 'main' };
    githubDown = false;
    meanwhile = undefined;
    gh = http.createServer(async (req, res) => {
      const say = (status: number, body: unknown) => res.writeHead(status).end(JSON.stringify(body));
      const url = decodeURIComponent(req.url ?? '');
      const asApp = !String(req.headers.authorization).startsWith('Bearer ghs_');
      if (githubDown) return say(503, {});
      if (url === '/orgs/acme/installation') return say(200, { id: 7 });
      if (url === '/app/installations/7/access_tokens') return say(201, { token: 'ghs_fake_key', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      const m = url.match(/^\/repos\/([^/]+\/[^/]+?)(\/installation)?$/);
      if (!m) return say(404, {});
      const go = meanwhile;
      meanwhile = undefined;
      await go?.();
      if (m[1].toLowerCase() === 'acme/old') return m[2] ? say(200, { id: 7 }) : say(200, { full_name: 'acme/new', default_branch: 'main' });
      if (m[1] === 'acme/open' && !m[2]) return say(200, { full_name: 'acme/open', default_branch: 'main' });
      const branch = repos[m[1].toLowerCase()];
      if (!branch || Boolean(m[2]) !== asApp) return say(404, {});
      return say(200, m[2] ? { id: 7 } : { full_name: m[1].toLowerCase(), default_branch: branch });
    });
    await new Promise<void>((r) => gh.listen(0, '127.0.0.1', r));

    dir = mkdtempSync(join(tmpdir(), 'cp-addon-setup-'));
    ledger = new MemoryLedger();
    const principals = await PrincipalStore.open();
    const grants = await GrantStore.open(undefined, { principals });
    for (const p of ['ann', 'bob', 'eve', 'root']) await principals.create({ id: `user:${p}`, displayName: p, emails: [`${p}@example.com`], by: 'user:setup' });
    await grants.grant({ subject: 'user:root', scope: { kind: 'fleet' }, role: 'admin', by: 'user:setup', granterIsAdmin: true });
    await grants.grant({ subject: 'user:ann', scope: { kind: 'fleet' }, role: 'viewer', by: 'user:setup', granterIsAdmin: true });
    const secrets: Record<string, string> = {};
    for (const a of ['tessa', 'thanos', 'cody']) {
      const n = githubAppSecretNames(a);
      Object.assign(secrets, { [n.id]: '42', [n.privateKey]: PEM, [n.slug]: `${a}-app` });
    }
    state = {
      agents: new Map(['cody', 'tessa', 'thanos', 'other', 'bare'].map((id) => [id, { id, name: id, state: 'IDLE', requires: [], owners: [] } as never])),
      registryDir: join(dir, 'registry'), addonsDir: join(dir, 'addons'), ledger, principals, grants,
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: 'test', providers: [envProvider(secrets)], runtime: noopRuntime(), runs: new MemoryRunStore(),
      runTokens: new RunTokens('addon-setup-run-token-key-0123456789'),
      approvals: new ApprovalStore(), policies: new PolicyStore(join(dir, 'policies')), spend: new SpendTracker(), secretValues: new Set(), idleMs: 0, idleTimers: new Map(),
      publicUrl: 'http://control-plane:8088', consoleBaseUrl: ISS, asIssuer: ISS, asKeys: { current: await generateEphemeralAsKey('setup'), ephemeral: false },
      keys: await ApiKeyStore.open(), mcpOAuthStore: await McpOAuthStore.open(), sessions: new SessionStore(), teams: new TeamStore(join(dir, 'teams')),
      addonHost: memoryAddonHost(), addonFetch: (async () => new Response('ok')) as typeof fetch,
      githubApiBase: `http://127.0.0.1:${(gh.address() as AddressInfo).port}`,
    } as unknown as FactoryState;
    for (const id of ['cody', 'tessa', 'thanos', 'other']) state.policies.set(id, structuredClone(POLICY));
    await start();
    for (const a of ['tessa', 'thanos']) assert.equal((await call(ADMIN, 'POST', `/keymaster/agents/${a}/github-app/installations`, { orgs: ['acme'] })).status, 200);
    for (const a of ['fleet', 'desk']) assert.equal((await call(ADMIN, 'PUT', `/addons/${a}`, { image: IMAGE })).status, 201);
  });

  afterEach(async () => {
    await new Promise((r) => cp.close(r));
    await new Promise((r) => gh.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it('AS7 one approval, then a person with no admin role adds a product in one request', async () => {
    const given = await approve();
    assert.equal(given.status, 200, JSON.stringify(given.body));
    assert.deepEqual({ ...given.body.approval, approvedAt: undefined }, { ...APPROVAL, approvedBy: 'token:admin', approvedAt: undefined });
    assert.equal(actions('ADDON_SETUP_APPROVED')[0].actor, 'token:admin');

    const ann = await signIn('ann');
    assert.equal((await call(ann, 'POST', '/teams', { id: 'fleet-x', name: 'x' })).status, 403, 'she is no admin');
    assert.equal((await call(ann, 'PUT', '/agents/tessa/policy', POLICY)).status, 403);
    const made = await put(ann, 'fleet-shop');
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual({ ...made.body.team, createdAt: undefined }, {
      id: 'fleet-shop', name: 'Shop', members: ['user:ann', 'user:bob'], agents: ['cody', 'tessa'], repositories: ['acme/shop'], createdBy: 'user:ann', createdAt: undefined,
      ciJobs: [{ agent: 'tessa', repository: 'acme/shop', workflow: 'fleet-tessa.yml', ref: 'main' }, { agent: 'thanos', repository: 'acme/shop', workflow: 'fleet-thanos.yml', ref: 'main' }],
    });
    assert.deepEqual(policy('cody'), { ...POLICY, teams: ['fleet-shop'] });
    assert.deepEqual(policy('tessa'), { ...POLICY, teams: ['fleet-shop'], ciJobs: [{ repository: 'acme/shop', workflow: 'fleet-tessa.yml', ref: 'main' }] });
    assert.deepEqual(policy('thanos'), { ...POLICY, ciJobs: [{ repository: 'acme/shop', workflow: 'fleet-thanos.yml', ref: 'main' }] });
    assert.deepEqual(policy('other'), POLICY);
    assert.equal(actions('TEAM_CREATED')[0].actor, 'user:ann');
    assert.equal(actions('ADDON_TEAM_SET')[0].teamId, 'fleet-shop');

    const before = all();
    assert.equal((await put(ann, 'fleet-shop')).status, 200, 'sent again');
    assert.equal(all().replace(/"updatedAt":"[^"]*"/g, ''), before.replace(/"updatedAt":"[^"]*"/g, ''));
  });

  it('AS7 the CI job is on the default branch GitHub names, and follows it when it changes', async () => {
    await approve();
    const ann = await signIn('ann');
    assert.equal((await put(ann, 'fleet-till', { ...SHOP, repositories: ['acme/till'] })).body.team.ciJobs[0].ref, 'trunk');
    repos['acme/till'] = 'main';
    assert.equal((await put(ann, 'fleet-till', { repositories: ['acme/till'] })).status, 200);
    assert.deepEqual(policy('tessa').ciJobs, [{ repository: 'acme/till', workflow: 'fleet-tessa.yml', ref: 'main' }]);
  });

  it('AS7 without an approval, or after it is withdrawn, nothing is added; what was added stays and can be removed', async () => {
    const ann = await signIn('ann');
    assert.equal((await put(ann, 'fleet-shop')).body.error, 'setup_not_approved');
    await approve();
    assert.equal((await put(ann, 'fleet-shop')).status, 201);
    const kept = all();
    const gone = await call(ADMIN, 'DELETE', '/addons/fleet/setup-approval');
    assert.equal(gone.status, 200);
    assert.equal(gone.body.approval, null);
    assert.equal(gone.body.teamsUsed, 1);
    assert.equal(actions('ADDON_SETUP_WITHDRAWN')[0].actor, 'token:admin');
    for (const [id, body] of [['fleet-desk', SHOP], ['fleet-shop', { members: ['user:eve'] }]] as const) assert.equal((await put(ann, id, body)).body.error, 'setup_not_approved');
    assert.equal(all(), kept);
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-shop')).status, 200);
    assert.deepEqual(policy('tessa').ciJobs, []);
  });

  it('AS7 a withdrawal while GitHub is being asked stops the request', async () => {
    await approve();
    const ann = await signIn('ann');
    const before = all();
    meanwhile = () => call(ADMIN, 'DELETE', '/addons/fleet/setup-approval');
    assert.equal((await put(ann, 'fleet-shop')).body.error, 'setup_not_approved');
    assert.equal(all(), before);
  });

  it('AS7 only an admin approves or withdraws, and only for agents and values that exist', async () => {
    const ann = await signIn('ann');
    assert.equal((await call(ann, 'PUT', '/addons/fleet/setup-approval', APPROVAL)).status, 403, 'the add-on cannot approve itself through a person who is no admin');
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/setup-approval')).status, 403);
    assert.equal((await call('', 'PUT', '/addons/fleet/setup-approval', APPROVAL)).status, 401);
    assert.equal((await approve({ agents: [{ agent: 'nobody', serveTeams: true, workflows: [] }] })).status, 422);
    assert.equal((await approve({ agents: [{ agent: '*', serveTeams: true, workflows: [] }] })).status, 400);
    assert.equal((await approve({ maxTeams: 100000 })).status, 400);
    assert.equal((await call(ADMIN, 'PUT', '/addons/absent/setup-approval', APPROVAL)).status, 404);
    assert.equal((await call(ann, 'GET', '/addons/fleet/teams')).body.approval, null);
    const root = await signIn('root');
    assert.equal((await call(root, 'PUT', '/addons/fleet/setup-approval', APPROVAL)).body.approval.approvedBy, 'user:root', 'an admin may give it from the add-on\'s own page');
  });

  it('AS7 a run token, another add-on, an API key, a narrowed sign-in and an admin\'s token are refused', async () => {
    await approve();
    const before = all();
    const run = state.runs.create({ agentId: 'tessa', state: 'WORKING', actor: 'user:ann', trigger: 'conversation' } as never);
    const runToken = await state.runTokens!.mint({ runId: run.runId, agentId: 'tessa' });
    const key = (await state.keys!.create({ owner: 'user:ann', deviceFamily: 'laptop', by: 'user:ann' })).plaintext;
    await state.mcpOAuthStore!.upsertAdminClient({ clientId: 'console-like', clientName: 'x', redirectUris: ['https://factory.example/console-like/auth/callback'], firstParty: true });
    const cases: Array<[string, string, number, string]> = [
      ['an agent\'s run token', runToken, 401, 'unauthorized'],
      ['another add-on', await signIn('ann', 'addon-desk'), 403, 'addon_sign_in_required'],
      ['another first-party client', await signIn('ann', 'console-like'), 403, 'addon_sign_in_required'],
      ['an API key', key, 403, 'addon_sign_in_required'],
      ['an admin\'s own token', ADMIN, 403, 'addon_sign_in_required'],
      ['a sign-in for reading only', await signIn('ann', 'addon-fleet', 'agents:read'), 403, 'insufficient_scope'],
      ['nobody', '', 401, 'unauthorized'],
    ];
    for (const [what, who, status, error] of cases) {
      for (const method of ['PUT', 'DELETE']) {
        const r = await call(who, method, '/addons/fleet/teams/fleet-shop', method === 'PUT' ? SHOP : undefined, { 'x-mcp-client-id': 'addon-fleet' });
        assert.deepEqual([r.status, r.body.error], [status, error], `${what} ${method}`);
      }
    }
    assert.equal((await call(await signIn('ann'), 'PUT', '/addons/desk/teams/fleet-shop', SHOP)).body.error, 'addon_sign_in_required', 'nor is it good for the other add-on');
    assert.equal(all(), before);
    assert.ok(actions('ADDON_SETUP_REFUSED').some((e) => e.actor === 'user:ann' && e.reason === 'addon_sign_in_required'));

    await state.mcpOAuthStore!.upsertAdminClient({ clientId: 'addon-fleet', firstParty: false } as never);
    assert.equal((await put(await signIn('ann'), 'fleet-shop')).body.error, 'addon_sign_in_required', 'a client that is not first-party is not the add-on');
  });

  it('AS7 it reaches nothing outside the approval, and nothing else of a policy', async () => {
    await approve();
    assert.equal((await call(ADMIN, 'POST', '/teams', { id: 'fleet-admins', name: 'made by an admin', members: ['user:root'] })).status, 201);
    assert.equal((await call(ADMIN, 'POST', '/teams', { id: 'finance', name: 'Finance', members: ['user:root'] })).status, 201);
    const ann = await signIn('ann');
    const before = all();
    for (const [id, body, status, error] of [
      ['finance', SHOP, 403, 'team_outside_approval'],
      ['shop', SHOP, 403, 'team_outside_approval'],
      ['fleet-', SHOP, 403, 'team_outside_approval'],
      ['fleet-admins', SHOP, 409, 'team_exists'],
      ['fleet-shop', { ...SHOP, agents: ['other'] }, 400, 'unknown_field'],
      ['fleet-shop', { ...SHOP, workflows: ['deploy.yml'] }, 400, 'unknown_field'],
      ['fleet-shop', { ...SHOP, ref: 'dev' }, 400, 'unknown_field'],
      ['fleet-shop', { ...SHOP, ciJobs: [{ repository: 'acme/shop', workflow: 'deploy.yml', ref: 'dev' }] }, 400, 'unknown_field'],
      ['fleet-shop', { ...SHOP, channels: ['discord:1'] }, 400, 'unknown_field'],
      ['fleet-shop', { ...SHOP, budgetUsd: { perDay: 999 } }, 400, 'unknown_field'],
      ['fleet-shop', { ...SHOP, routes: ['*'] }, 400, 'unknown_field'],
      ['fleet-shop', { ...SHOP, repositories: ['acme/*'] }, 400, 'invalid_repositories'],
      ['fleet-shop', { ...SHOP, repositories: ['*'] }, 400, 'invalid_repositories'],
      ['fleet-shop', { ...SHOP, repositories: ['acme/shop', 'Acme/Shop'] }, 400, 'invalid_repositories'],
      ['fleet-shop', { ...SHOP, repositories: ['acme/secret'] }, 422, 'repository_not_reachable'],
      ['fleet-shop', { ...SHOP, repositories: ['acme/open'] }, 422, 'repository_not_reachable'],
      ['fleet-shop', { ...SHOP, repositories: ['acme/old'] }, 422, 'repository_not_reachable'],
      ['fleet-shop', { ...SHOP, repositories: ['elsewhere/shop'] }, 422, 'repository_not_reachable'],
      ['fleet-shop', { ...SHOP, members: ['everyone'] }, 400, 'invalid_team'],
      ['fleet-shop', { members: [] }, 400, 'invalid_team'],
    ] as const) {
      const r = await put(ann, id, body);
      assert.deepEqual([r.status, r.body.error], [status, error], `${id} ${JSON.stringify(body)}`);
    }
    githubDown = true;
    assert.deepEqual([(await put(ann, 'fleet-shop')).status], [502], 'GitHub does not answer: nothing is guessed');
    assert.equal(all(), before);
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-admins')).status, 404, 'a team an admin made is not its to remove');
  });

  it('AS7 a person changes only a team they added or belong to; an admin any of them', async () => {
    await approve();
    const [ann, bob, eve] = [await signIn('ann'), await signIn('bob'), await signIn('eve')];
    assert.equal((await put(ann, 'fleet-shop', { name: 'Shop', members: ['user:bob'] })).status, 201);
    const before = all();
    assert.equal((await put(eve, 'fleet-shop', { members: ['user:eve'] })).body.error, 'not_your_team', 'or anyone could join a team and read its memory');
    assert.equal((await call(eve, 'DELETE', '/addons/fleet/teams/fleet-shop')).body.error, 'not_your_team');
    assert.equal(all(), before);
    assert.deepEqual((await call(eve, 'GET', '/addons/fleet/teams')).body.teams, []);
    assert.equal((await call(eve, 'GET', '/addons/fleet/setup-approval')).status, 403, 'every team is for an admin to read');
    assert.equal((await call(ADMIN, 'GET', '/addons/fleet/teams')).body.error, 'addon_sign_in_required');
    assert.equal((await call(bob, 'GET', '/addons/fleet/teams')).body.teams[0].id, 'fleet-shop');
    assert.equal((await put(bob, 'fleet-shop', { members: ['user:bob', 'user:eve'] })).status, 200);
    assert.equal((await put(await signIn('root'), 'fleet-shop', { members: ['user:bob'] })).status, 200);
    assert.equal((await put(ann, 'fleet-shop', { name: 'Shop 2' })).body.team.members.join(), 'user:bob', 'a list left out is kept');
  });

  it('AS7 requests at the same time keep each other\'s entries, and never pass the maximum', async () => {
    await approve({ maxTeams: 12 });
    const people = [await signIn('ann'), await signIn('bob'), await signIn('eve')];
    for (let i = 0; i < 16; i++) repos[`acme/p${i}`] = 'main';
    const other = call(ADMIN, 'PUT', '/agents/other/policy', { ...POLICY, tokensPerMinute: 7 });
    const out = await Promise.all(Array.from({ length: 16 }, (_, i) => put(people[i % 3], `fleet-p${i}`, { name: `P${i}`, members: [], repositories: [`acme/p${i}`] })));
    await other;
    const made = out.map((r, i) => ({ ...r, id: `fleet-p${i}` })).filter((r) => r.status === 201).map((r) => r.id).sort();
    assert.equal(made.length, 12);
    assert.ok(out.filter((r) => r.status !== 201).every((r) => r.body.error === 'team_limit_reached'));
    assert.deepEqual([...policy('tessa').teams!].sort(), made);
    assert.deepEqual([...policy('cody').teams!].sort(), made);
    for (const a of ['tessa', 'thanos']) assert.deepEqual(policy(a).ciJobs!.map((j) => j.repository.replace('acme/', 'fleet-')).sort(), made, a);
    assert.deepEqual(state.teams!.list().map((t) => t.id).sort(), made);
    const { teams: _t, ciJobs: _c, ...rest } = policy('tessa');
    assert.deepEqual(rest, POLICY);
  });

  it('AS7 an admin\'s policy change while GitHub is asked is kept; an older revision is refused afterwards', async () => {
    await approve();
    const ann = await signIn('ann');
    const { revision, ...read } = (await call(ADMIN, 'GET', '/agents/tessa/policy?include=revision')).body;
    meanwhile = async () => assert.equal((await call(ADMIN, 'PUT', '/agents/tessa/policy', { ...read, revision, budgetUsd: { perDay: 9 } })).status, 200);
    assert.equal((await put(ann, 'fleet-shop')).status, 201);
    assert.equal(policy('tessa').budgetUsd!.perDay, 9);
    assert.deepEqual(policy('tessa').teams, ['fleet-shop']);
    assert.equal((await call(ADMIN, 'PUT', '/agents/tessa/policy', { ...read, revision })).body.error, 'policy_revision_conflict');
  });

  it('AS7 two people who add the same team at once: one adds it, the other is refused', async () => {
    await approve();
    const [a, b] = await Promise.all([put(await signIn('ann'), 'fleet-shop', { name: 'A', members: [] }), put(await signIn('eve'), 'fleet-shop', { name: 'B', members: [] })]);
    assert.deepEqual([a.status, b.status].sort(), [201, 403]);
  });

  it('AS7 removal takes only what the add-on added', async () => {
    await approve();
    // An admin's own entries: one the add-on would also add, and one of the admin's alone.
    const own = [{ repository: 'acme/shop', workflow: 'fleet-tessa.yml', ref: 'main' }, { repository: 'acme/shop', workflow: 'deploy.yml', ref: 'main' }];
    assert.equal((await call(ADMIN, 'POST', '/teams', { id: 'finance', name: 'Finance' })).status, 201);
    assert.equal((await call(ADMIN, 'PUT', '/agents/tessa/policy', { ...POLICY, teams: ['finance'], ciJobs: own })).status, 200);
    const asLeft = policy('tessa');
    const ann = await signIn('ann');
    assert.equal((await put(ann, 'fleet-shop', { ...SHOP, repositories: ['acme/shop', 'acme/till'] })).status, 201);
    assert.equal(policy('tessa').ciJobs!.length, 3);
    // Two products share a repository: the entry stays until the last of them is gone.
    assert.equal((await put(ann, 'fleet-desk', { ...SHOP, repositories: ['acme/till'] })).status, 201);
    assert.equal((await put(ann, 'fleet-shop', { repositories: ['acme/shop'] })).status, 200);
    assert.ok(policy('tessa').ciJobs!.some((j) => j.repository === 'acme/till'), 'fleet-desk still has it');
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-desk')).status, 200);
    assert.deepEqual(policy('tessa').ciJobs, own);
    assert.deepEqual(policy('tessa').teams, ['finance', 'fleet-shop']);

    assert.equal((await call(ADMIN, 'PUT', '/agents/other/policy', { ...POLICY, teams: ['fleet-shop'] })).status, 200);
    const busy = await call(ann, 'DELETE', '/addons/fleet/teams/fleet-shop');
    assert.deepEqual([busy.status, busy.body.error, busy.body.agents], [409, 'team_in_use', ['other']]);
    assert.deepEqual(policy('tessa').teams, ['finance', 'fleet-shop'], 'a refused removal changes nothing');
    assert.equal((await call(ADMIN, 'PUT', '/agents/other/policy', POLICY)).status, 200);

    assert.deepEqual((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-shop')).body, { deleted: true, id: 'fleet-shop' });
    assert.deepEqual(policy('tessa'), asLeft);
    assert.deepEqual(policy('thanos'), { ...POLICY, ciJobs: [] });
    assert.equal(state.teams!.has('finance'), true);
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-shop')).status, 404);
    assert.equal((await put(ann, 'fleet-shop')).body.error, 'team_id_used', 'its id names a memory that is kept');
    assert.equal((await call(ann, 'GET', '/addons/fleet/teams')).body.teamsUsed, 0, 'a refused team takes no place');
  });

  it('AS7 a narrower approval stops new entries and leaves the old ones, which removal still takes', async () => {
    await approve();
    const ann = await signIn('ann');
    assert.equal((await put(ann, 'fleet-shop')).status, 201);
    assert.equal((await approve({ maxTeams: 1, agents: [APPROVAL.agents[0]] })).body.teamsUsed, 1);
    assert.equal((await put(ann, 'fleet-desk')).body.error, 'team_limit_reached');
    assert.equal((await put(ann, 'fleet-shop')).status, 200);
    assert.equal(policy('thanos').ciJobs!.length, 1);
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-shop')).status, 200);
    assert.deepEqual([policy('tessa').ciJobs, policy('tessa').teams, policy('thanos').ciJobs], [[], [], []]);
  });

  it('AS7 an approved agent with no policy of its own, or gone, stops the request before anything is written', async () => {
    await approve({ agents: [...APPROVAL.agents, { agent: 'bare', serveTeams: true, workflows: [] }] });
    const ann = await signIn('ann');
    const before = all();
    const r = await put(ann, 'fleet-shop');
    assert.deepEqual([r.status, r.body.error, r.body.agent], [409, 'agent_unavailable', 'bare']);
    assert.equal(state.policies.has('bare'), false, 'the factory-wide default is never turned into a policy');
    assert.equal(all(), before);
  });

  it('AS7 500 products fit, and the 501st is refused with nothing changed', async () => {
    await approve({ maxTeams: 500 });
    const ann = await signIn('ann');
    const ids = Array.from({ length: 499 }, (_, i) => `ops-${i}`);
    for (const id of ids) state.teams!.create({ id, name: id });
    state.policies.set('tessa', { ...POLICY, teams: ids, ciJobs: Array.from({ length: 998 }, (_, i) => ({ repository: `acme/r${i}`, workflow: 'fleet-tessa.yml', ref: 'main' })) });
    assert.equal((await put(ann, 'fleet-shop')).status, 201);
    const before = all();
    const r = await put(ann, 'fleet-desk', { ...SHOP, repositories: ['acme/desk'] });
    assert.deepEqual([r.status, r.body.error, r.body.agent], [409, 'agent_full', 'tessa']);
    assert.equal(all(), before);
    const { revision, ...full } = (await call(ADMIN, 'GET', '/agents/tessa/policy?include=revision')).body;
    assert.equal((await call(ADMIN, 'PUT', '/agents/tessa/policy', { ...full, revision })).status, 200, 'an admin can still save a policy this long');
  });

  it('AS7 the record survives a restart; a damaged one refuses changes', async () => {
    await approve();
    const ann = await signIn('ann');
    assert.equal((await put(ann, 'fleet-shop')).status, 201);
    const again = async () => {
      await new Promise((r) => cp.close(r));
      state = { ...state, addons: undefined, policies: new PolicyStore(join(dir, 'policies')), teams: new TeamStore(join(dir, 'teams')) } as FactoryState;
      await start();
    };
    await again();
    const read = (await call(ADMIN, 'GET', '/addons/fleet/setup-approval')).body;
    assert.equal(read.approval.approvedBy, 'token:admin');
    assert.equal(read.teams[0].createdBy, 'user:ann');
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-shop')).status, 200);
    const file = join(dir, 'addons', 'setup', 'fleet.json');
    assert.equal(readFileSync(file, 'utf8').includes('ghs_'), false);
    writeFileSync(file, '{ broken');
    await again();
    const before = all();
    assert.equal((await put(ann, 'fleet-desk')).status, 503);
    assert.equal(all(), before);
  });

  it('AS7 removing the add-on ends its approval, and the next product of that name starts with none', async () => {
    await approve();
    assert.equal((await put(await signIn('ann'), 'fleet-shop')).status, 201);
    assert.equal((await call(ADMIN, 'PUT', '/addons/fleet', { image: IMAGE.replace(/a{64}/, 'b'.repeat(64)) })).status, 200);
    assert.equal((await call(ADMIN, 'GET', '/addons/fleet/setup-approval')).body.teamsUsed, 1, 'an upgrade keeps it');
    assert.equal((await call(ADMIN, 'DELETE', '/addons/fleet')).status, 200);
    assert.deepEqual(policy('cody').teams, ['fleet-shop'], 'teams in use keep working');
    assert.equal((await call(ADMIN, 'PUT', '/addons/fleet', { image: IMAGE })).status, 201);
    const fresh = (await call(ADMIN, 'GET', '/addons/fleet/setup-approval')).body;
    assert.deepEqual([fresh.approval, fresh.teamsUsed], [null, 0]);
    await approve();
    const ann = await signIn('ann');
    assert.equal((await put(ann, 'fleet-shop')).body.error, 'team_exists');
  });

  it('AS7 the six operations are in the OpenAPI description', async () => {
    const doc = (await call(ADMIN, 'GET', '/openapi.json')).body;
    const approval = doc.paths['/api/v1/addons/{name}/setup-approval'];
    const team = doc.paths['/api/v1/addons/{name}/teams/{teamId}'];
    assert.deepEqual(Object.keys(doc.paths['/api/v1/addons/{name}/teams']), ['get']);
    assert.deepEqual([Object.keys(approval).sort(), Object.keys(team).sort()], [['delete', 'get', 'put'], ['delete', 'put']]);
    assert.deepEqual(approval.put.requestBody.content['application/json'].schema.required, ['teamPrefix', 'maxTeams', 'agents']);
    assert.deepEqual(Object.keys(team.put.requestBody.content['application/json'].schema.properties), ['name', 'members', 'repositories']);
  });
});

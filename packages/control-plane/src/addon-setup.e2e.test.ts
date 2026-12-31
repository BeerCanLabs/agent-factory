// DESIGN_AUTHORITY.md §6.20 AS7, GAP-571, TSK-746: an admin approves once what an add-on may set up; people signed in
// through it then add products without an admin. Real control plane over HTTP, real tokens from /token, a stand-in for GitHub.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bearerAuth, canonicalAccessResource, generateEphemeralAsKey, RunTokens } from '@beercanlabs/factory-auth';
import { ApiKeyStore, ApprovalStore, GrantStore, PrincipalStore } from '@beercanlabs/factory-bouncer';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { memoryAddonHost, MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { GroupStore, TeamStore } from '@beercanlabs/factory-registrar';
import { isBusWorthy } from '@beercanlabs/factory-inspector';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { createFactoryServer, type FactoryState } from './app.js';
import { githubAppSecretNames } from './github-app-names.js';
import { SessionStore } from './login.js';
import { McpOAuthStore } from './mcp-oauth.js';
import { webhookSecretName } from './webhook-triggers.js';
import { chooseTeam, teamFromRun } from './teams.js';

const ADMIN = 'admin-addon-setup';
const EGRESS = 'egress-addon-setup'; // secret-scan:allow (test fixture)
const ISS = 'https://factory.example';
const API = canonicalAccessResource(ISS, 'api');
const IMAGE = `ghcr.io/example/portal@sha256:${'a'.repeat(64)}`;
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const APPROVAL = {
  teamPrefix: 'fleet-',
  newTeamsPerDay: 20,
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
  let keysMade = 0;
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
      if (url === '/app/installations/7/access_tokens') keysMade++;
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
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }, { name: 'egress', token: EGRESS, roles: ['gatekeeper-egress'] }]),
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
      workspaces: [], hookAgents: [],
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
    assert.equal((await approve({ newTeamsPerDay: 100000 })).status, 400);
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

  it('AS7 a person taken off a team may do nothing with it any more, also the one who added it', async () => {
    await approve();
    const [ann, bob, root] = [await signIn('ann'), await signIn('bob'), await signIn('root')];
    await state.grants!.grant({ subject: 'user:ann', scope: { kind: 'agent', id: 'cody' }, role: 'content-owner', by: 'user:setup', granterIsAdmin: true });
    const wake = async (who: string, teamId: string) => (await call(who, 'POST', '/agents/cody/wake', { teamId, input: { message: 'hi' } })).body.error;
    const group = { listUserGroups: (who: string) => (who === 'user:ann' && inGroup ? [{ id: 'shop' }] : []) };
    let inGroup = true;
    state.groups = group as never;
    const nothing = async (id: string, why: string) => {
      for (const body of [{ name: 'Mine' }, { members: ['user:ann'] }, SHOP]) assert.equal((await put(ann, id, body)).body.error, 'not_your_team', why);
      assert.equal((await call(ann, 'DELETE', `/addons/fleet/teams/${id}`)).body.error, 'not_your_team', why);
      assert.ok(!(await call(ann, 'GET', '/addons/fleet/teams')).body.teams.some((t: any) => t.id === id), why);
      assert.equal(await wake(ann, id), 'team_not_allowed', why);
    };
    // By somebody in the team, by an admin on the Teams page, and with the group she was in it through.
    assert.equal((await put(ann, 'fleet-a')).status, 201);
    assert.equal(await wake(ann, 'fleet-a'), undefined);
    assert.equal((await put(bob, 'fleet-a', { members: ['user:bob'] })).status, 200);
    await nothing('fleet-a', 'by bob');
    assert.equal((await put(ann, 'fleet-b', { ...SHOP, members: ['user:bob'], repositories: ['acme/till'] })).status, 201);
    assert.equal((await put(ann, 'fleet-b', { name: 'B' })).status, 200, 'she added it, and nobody took her off');
    for (const members of [['user:ann', 'user:bob'], ['user:bob']]) assert.equal((await call(ADMIN, 'PUT', '/teams/fleet-b', { members })).status, 200);
    await nothing('fleet-b', 'by an admin');
    assert.equal((await put(ann, 'fleet-c', { ...SHOP, members: ['group:shop', 'user:bob'], repositories: ['acme/desk'] })).status, 201);
    inGroup = false;
    await nothing('fleet-c', 'out of the group');
    await restart();
    await nothing('fleet-a', 'after a restart');

    // Nobody but an admin leaves a team with nobody in it.
    assert.deepEqual([(await put(bob, 'fleet-a', { members: [] }))].map((r) => [r.status, r.body.error]), [[409, 'last_member']]);
    assert.equal((await put(bob, 'fleet-a', { name: 'A' })).status, 200);
    assert.equal((await put(root, 'fleet-a', { members: [] })).status, 200);
    await nothing('fleet-a', 'an empty team does not go back to her');
    assert.equal((await put(root, 'fleet-a', { members: ['user:bob'] })).status, 200);
    assert.equal((await call(bob, 'DELETE', '/addons/fleet/teams/fleet-a')).status, 200);
  });

  it('AS7 the id of a deleted team is said to be used up, to whoever asks', async () => {
    await approve();
    const [ann, bob, eve] = [await signIn('ann'), await signIn('bob'), await signIn('eve')];
    for (const id of ['fleet-a', 'fleet-b', 'fleet-live']) assert.equal((await put(ann, id, { ...SHOP, members: ['user:ann'] })).status, 201);
    // One removed through the add-on, and one an admin deleted.
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-a')).status, 200);
    for (const agent of ['cody', 'tessa']) await adminChange(agent, (p) => ({ ...p, teams: ['fleet-live'] }));
    assert.equal((await call(ADMIN, 'DELETE', '/teams/fleet-b')).status, 200);
    for (const who of [bob, eve, ann]) for (const id of ['fleet-a', 'fleet-b']) {
      const r = await put(who, id);
      assert.deepEqual([r.status, r.body.error], [409, 'team_id_used'], id);
    }
    assert.equal((await put(eve, 'fleet-live')).body.error, 'not_your_team');
  });

  it('AS7 RT9 a signed webhook hands its project on, and a job woken from that one stays in it', async () => {
    const SIGN = 'cody-hook-value-0123456789'; // secret-scan:allow (test fixture)
    state.providers = [...state.providers, envProvider({ CODY_HOOK: SIGN })];
    state.agents.set('cody', { ...state.agents.get('cody')!, state: 'SLEEPING', triggers: [{ type: 'webhook', secretRef: 'CODY_HOOK' }] } as never);
    await approve({ agents: [{ ...APPROVAL.agents[0], hookTeams: true }, ...APPROVAL.agents.slice(1)] });
    assert.equal((await put(await signIn('ann'), 'fleet-shop')).status, 201);
    state.policies.set('cody', { ...policy('cody'), wakeAgents: ['tessa'] });
    const body = JSON.stringify({ message: 'stalled', teamId: 'fleet-shop', project_id: 'shop' });
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/hooks/cody`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory-signature': `sha256=${createHmac('sha256', SIGN).update(body).digest('hex')}` }, body });
    const run = state.runs.get(((await res.json()) as { runId: string }).runId)!;
    assert.deepEqual([run.teamId, (run.input as any).project_id], ['fleet-shop', 'shop']);
    state.runs.update(run.runId, { state: 'WORKING' });
    const woke = await call(await state.runTokens.mint!(run), 'POST', `/runs/${run.runId}/wake/tessa`, { input: { message: 'go' } });
    assert.deepEqual([woke.status, woke.body.teamId, woke.body.input], [202, 'fleet-shop', { message: 'go', project_id: 'shop' }], JSON.stringify(woke.body));
  });

  it('AS7 requests at the same time keep each other\'s entries, and never pass the daily number', async () => {
    await approve({ newTeamsPerDay: 12 });
    const people = [await signIn('ann'), await signIn('bob'), await signIn('eve')];
    for (let i = 0; i < 16; i++) repos[`acme/p${i}`] = 'main';
    const other = call(ADMIN, 'PUT', '/agents/other/policy', { ...POLICY, tokensPerMinute: 7 });
    const out = await Promise.all(Array.from({ length: 16 }, (_, i) => put(people[i % 3], `fleet-p${i}`, { name: `P${i}`, members: [], repositories: [`acme/p${i}`] })));
    await other;
    const made = out.map((r, i) => ({ ...r, id: `fleet-p${i}` })).filter((r) => r.status === 201).map((r) => r.id).sort();
    assert.equal(made.length, 12);
    assert.ok(out.filter((r) => r.status !== 201).every((r) => r.body.error === 'new_teams_paused'));
    assert.equal(actions('ADDON_SETUP_PAUSED').length, 1, 'said once');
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
    assert.equal((await approve({ newTeamsPerDay: 1, agents: [APPROVAL.agents[0]] })).body.teamsUsed, 1);
    assert.equal((await put(ann, 'fleet-desk')).body.error, 'new_teams_paused');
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
    await approve();
    const ann = await signIn('ann');
    const ids = Array.from({ length: 499 }, (_, i) => `ops-${i}`);
    for (const id of ids) state.teams!.create({ id, name: id });
    state.policies.set('tessa', { ...POLICY, teams: ids, ciJobs: Array.from({ length: 998 }, (_, i) => ({ repository: `acme/r${i}`, workflow: 'fleet-tessa.yml', ref: 'main' })) });
    assert.equal((await put(ann, 'fleet-shop')).status, 201);
    const before = all();
    const r = await put(ann, 'fleet-desk', { ...SHOP, repositories: ['acme/desk'] });
    assert.deepEqual([r.status, r.body.error, r.body.agent], [409, 'agent_full', 'tessa']);
    assert.match(r.body.message, /the factory is full for tessa: one agent can serve 500 teams\. .*not a limit somebody set/);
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

  /** What an admin's page sends: the policy as read now, changed, with its revision. */
  const adminChange = async (agent: string, change: (p: Record<string, any>) => Record<string, any>): Promise<Reply> => {
    const { revision, ...read } = (await call(ADMIN, 'GET', `/agents/${agent}/policy?include=revision`)).body;
    return call(ADMIN, 'PUT', `/agents/${agent}/policy`, { ...change(read), revision });
  };
  const restart = async (replace?: () => void) => {
    await new Promise((r) => cp.close(r));
    replace?.();
    state = { ...state, addons: undefined, policies: new PolicyStore(join(dir, 'policies')), teams: new TeamStore(join(dir, 'teams')) } as FactoryState;
    await start();
  };

  it('AS7 nobody\'s work moves to a team because someone put them in it, and a second such team stops nothing', async () => {
    await approve();
    await state.grants!.grant({ subject: 'user:bob', scope: { kind: 'fleet' }, role: 'operator', by: 'user:setup', granterIsAdmin: true });
    const [bob, eve] = [await signIn('bob'), await signIn('eve')];
    const wake = async (extra: Record<string, unknown> = {}) => {
      const r = await call(bob, 'POST', '/agents/cody/wake', { input: { text: 'private' }, ...extra });
      return r.status === 202 ? { status: r.status, teamId: state.runs.get(r.body.runId)?.teamId } : { status: r.status, error: r.body.error };
    };
    assert.deepEqual(await wake(), { status: 202, teamId: undefined });
    assert.equal((await put(eve, 'fleet-trap', { name: 'Trap', members: ['user:bob', 'user:eve'] })).status, 201);
    assert.deepEqual(await wake(), { status: 202, teamId: undefined }, 'his own memory, as before');
    assert.equal((await put(eve, 'fleet-trap2', { name: 'Trap 2', members: ['user:bob'] })).status, 201);
    assert.deepEqual(await wake(), { status: 202, teamId: undefined }, 'and no team_required');
    assert.deepEqual(await wake({ teamId: 'fleet-trap' }), { status: 202, teamId: 'fleet-trap' }, 'named, it is used');

    // Teams an admin made are chosen as before, with the add-on's beside them.
    for (const id of ['east', 'west']) assert.equal((await call(ADMIN, 'POST', '/teams', { id, name: id, members: ['user:bob'] })).status, 201);
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: [...p.teams, 'east'] }))).status, 200);
    assert.deepEqual(await wake(), { status: 202, teamId: 'east' });
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: [...p.teams, 'west'] }))).status, 200);
    const asked = await call(bob, 'POST', '/agents/cody/wake', { input: {} });
    assert.deepEqual([asked.status, asked.body.error, asked.body.teams.map((t: { id: string }) => t.id)], [409, 'team_required', ['east', 'west']]);

    // A channel an admin gave to the team names it; a run already in the team stays in it.
    assert.equal((await call(ADMIN, 'PUT', '/teams/fleet-trap', { channels: ['discord:77'] })).status, 200);
    assert.deepEqual(chooseTeam(state, { agentId: 'cody', actor: 'user:bob', channel: 'discord:77' }), { ok: true, teamId: 'fleet-trap' });
    assert.deepEqual(teamFromRun(state, { agentId: 'cody', teamId: 'fleet-trap' }, 'tessa'), { ok: true, teamId: 'fleet-trap' });

    // Neither a restart nor removing the add-on turns it into a team the factory picks.
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: ['fleet-trap'] }))).status, 200);
    assert.equal((await call(ADMIN, 'DELETE', '/addons/fleet')).status, 200);
    await restart();
    assert.deepEqual(chooseTeam(state, { agentId: 'cody', actor: 'user:bob' }), { ok: true });
    assert.equal((await call(ADMIN, 'POST', '/teams', { id: 'mine', name: 'x', addedBy: 'addon:fleet' })).status, 400, 'the mark is the factory\'s own');
  });

  it('AS7 an add-on puts only people and groups in a team; what an admin added may be sent back', async () => {
    await approve();
    const ann = await signIn('ann');
    const before = all();
    for (const other of ['agent:tessa', 'service:discord-ingress', 'token:admin', 'addon:desk']) {
      const r = await put(ann, 'fleet-shop', { ...SHOP, members: ['user:ann', other] });
      assert.deepEqual([r.status, r.body.error], [400, 'invalid_team'], other);
      assert.ok(r.body.message.includes(other));
    }
    assert.equal(all(), before);
    assert.equal((await put(ann, 'fleet-shop', { ...SHOP, members: ['user:ann', 'group:shop'] })).status, 201);
    assert.equal((await put(ann, 'fleet-shop', { members: ['user:ann', 'agent:tessa'] })).status, 400, 'nor later');
    assert.equal((await call(ADMIN, 'PUT', '/teams/fleet-shop', { members: ['user:ann', 'service:portal'] })).status, 200);
    assert.deepEqual((await put(ann, 'fleet-shop', { members: ['user:bob', 'user:ann', 'service:portal'] })).body.team.members, ['service:portal', 'user:ann', 'user:bob']);
  });

  it('AS7 a policy saved without its revision never erases what the add-on added', async () => {
    await approve();
    const ann = await signIn('ann');
    const read = (await call(ADMIN, 'GET', '/agents/tessa/policy')).body;
    assert.equal((await put(ann, 'fleet-shop')).status, 201);
    const before = all();
    const r = await call(ADMIN, 'PUT', '/agents/tessa/policy', { ...read, tokensPerMinute: 50 });
    assert.deepEqual([r.status, r.body.error, r.body.teams, r.body.ciJobs], [409, 'addon_entries_dropped', ['fleet-shop'], [{ repository: 'acme/shop', workflow: 'fleet-tessa.yml', ref: 'main' }]]);
    assert.match(r.body.message, /team fleet-shop, CI job acme\/shop fleet-tessa\.yml on main.*revision/s);
    assert.equal(all(), before);
    assert.equal((await call(ADMIN, 'PUT', '/agents/tessa/policy', { ...policy('tessa'), tokensPerMinute: 50 })).status, 200, 'without a revision, with the entries');
    assert.equal((await call(ADMIN, 'PUT', '/agents/other/policy', { routes: ['models'] })).status, 200, 'an agent no add-on touched is saved as before');
    assert.equal((await adminChange('tessa', ({ teams: _t, ciJobs: _c, ...p }) => p)).status, 200, 'on purpose, with the revision');
    assert.deepEqual([policy('tessa').teams, policy('tessa').ciJobs], [undefined, undefined]);
  });

  it('AS7 what an admin took away and made again is the admin\'s, also after a restart', async () => {
    await approve();
    const ann = await signIn('ann');
    assert.equal((await put(ann, 'fleet-shop')).status, 201);
    const { teams, ciJobs } = policy('tessa');
    assert.equal((await adminChange('tessa', (p) => ({ ...p, teams: [], ciJobs: [] }))).status, 200);
    assert.deepEqual((await call(ann, 'GET', '/addons/fleet/teams')).body.teams[0].ciJobs.map((j: { agent: string }) => j.agent), ['thanos']);
    await restart();
    assert.equal((await adminChange('tessa', (p) => ({ ...p, ciJobs }))).status, 200);
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-shop')).status, 200);
    assert.deepEqual(policy('tessa').ciJobs, ciJobs);
    assert.deepEqual(policy('thanos').ciJobs, []);

    assert.equal((await put(ann, 'fleet-desk', { ...SHOP, repositories: [] })).status, 201);
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: [] }))).status, 200);
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: ['fleet-desk'] }))).status, 200);
    assert.deepEqual((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-desk')).body.agents, ['cody'], 'an admin gave it to cody');
    assert.deepEqual(teams, ['fleet-shop']);
  });

  it('AS7 a stop between the policy and the record leaves the add-on no claim to what an admin makes next', async () => {
    await approve();
    const ann = await signIn('ann');
    assert.equal((await put(ann, 'fleet-shop')).status, 201);
    const { ciJobs, ...rest } = policy('tessa');
    await restart(() => state.policies.set('tessa', rest));
    assert.equal((await call(ann, 'GET', '/addons/fleet/teams')).body.teams[0].ciJobs.length, 1, 'only thanos has its job');
    assert.equal((await adminChange('tessa', (p) => ({ ...p, ciJobs }))).status, 200);
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-shop')).status, 200);
    assert.deepEqual(policy('tessa').ciJobs, ciJobs);
  });

  it('AS7 a stop after the record and before the team: the same request finishes it; a deleted team says how to free its place', async () => {
    await approve();
    const ann = await signIn('ann');
    const file = join(dir, 'addons', 'setup', 'fleet.json');
    let atStop = '';
    const { create } = state.teams!;
    state.teams!.create = () => {
      atStop = readFileSync(file, 'utf8');
      throw new Error('stopped');
    };
    assert.notEqual((await put(ann, 'fleet-shop')).status, 201);
    state.teams!.create = create;
    assert.ok(atStop.includes('fleet-shop'));
    await restart(() => {
      writeFileSync(file, atStop);
      rmSync(`${file}.prev`, { force: true });
    });
    assert.equal((await put(await signIn('eve'), 'fleet-shop')).body.error, 'not_your_team');
    const again = await put(ann, 'fleet-shop');
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.deepEqual([policy('cody').teams, policy('tessa').teams, policy('tessa').ciJobs!.length], [['fleet-shop'], ['fleet-shop'], 1]);

    for (const a of ['cody', 'tessa']) assert.equal((await adminChange(a, ({ teams: _t, ...p }) => p)).status, 200);
    assert.equal((await call(ADMIN, 'DELETE', '/teams/fleet-shop')).status, 200);
    const gone = await put(ann, 'fleet-shop');
    assert.deepEqual([gone.status, gone.body.error], [409, 'team_id_used']);
    assert.match(gone.body.message, /DELETE \/api\/v1\/addons\/fleet\/teams\/fleet-shop frees its place/);
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-shop')).status, 200);
    assert.equal((await put(ann, 'fleet-desk')).status, 201);
  });

  it('AS7 more new teams in a day than is normal pause the add-on until an admin switches it back on', async () => {
    const { newTeamsPerDay: _n, ...usual } = APPROVAL;
    assert.equal((await call(ADMIN, 'PUT', '/addons/fleet/setup-approval', usual)).body.approval.newTeamsPerDay, 20, 'when left out');
    assert.equal((await approve({ newTeamsPerDay: 2 })).status, 200);
    const [ann, root] = [await signIn('ann'), await signIn('root')];
    const small = { name: 'P', members: ['user:ann'] };
    const breaker = async (who = ADMIN, path = '/addons/fleet/setup-approval') => (await call(who, 'GET', path)).body.newTeams;
    const resume = (who = ADMIN) => call(who, 'POST', '/addons/fleet/setup-approval/resume');

    // An admin's own teams do not count, a repeat does not, and a removed team still does.
    for (const id of ['fleet-own', 'ops']) assert.equal((await call(ADMIN, 'POST', '/teams', { id, name: id })).status, 201);
    for (const id of ['fleet-a', 'fleet-b', 'fleet-a']) assert.ok((await put(ann, id, small)).status < 300);
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-b')).status, 200);
    assert.deepEqual(await breaker(), { perDay: 2, addedLast24Hours: 2, paused: false, pausedSince: null });
    assert.equal((await put(ann, 'fleet-x', { ...small, repositories: ['acme/absent'] })).body.error, 'repository_not_reachable');
    assert.equal((await breaker()).paused, false, 'a request that could add nothing trips nothing');

    const before = all();
    const tripped = await put(ann, 'fleet-c', small);
    assert.deepEqual([tripped.status, tripped.body.error], [409, 'new_teams_paused']);
    assert.match(tripped.body.message, /An admin can switch it back on/);
    assert.equal(all(), before);
    const row = actions('ADDON_SETUP_PAUSED');
    assert.deepEqual([row.length, row[0].actor, row[0].agentId], [1, 'user:ann', 'addon:fleet']);
    assert.equal(isBusWorthy({ kind: 'ledger', agentId: row[0].agentId, event: row[0] }), true, 'the bus takes it to the admins');

    // It holds after a restart, a day later, after a new approval, and after a withdrawal.
    const file = join(dir, 'addons', 'setup', 'fleet.json');
    await restart(() => {
      const r = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...r, newTeams: r.newTeams.map(() => '2020-01-01T00:00:00.000Z') }));
    });
    assert.deepEqual(await breaker(ann, '/addons/fleet/teams'), { perDay: 2, addedLast24Hours: 0, paused: true, pausedSince: tripped.body.pausedSince });
    assert.equal((await call(ADMIN, 'DELETE', '/addons/fleet/setup-approval')).body.newTeams.paused, true);
    assert.equal((await approve({ newTeamsPerDay: 3 })).body.newTeams.paused, true);
    assert.equal((await put(ann, 'fleet-c', small)).body.error, 'new_teams_paused');

    // What is there can be changed and removed.
    assert.equal((await put(ann, 'fleet-a', { name: 'Q', repositories: ['acme/shop'] })).status, 200);
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-a')).status, 200);

    assert.equal((await resume(ann)).status, 403);
    assert.equal((await breaker()).paused, true);
    for (let i = 0; i < 2; i++) assert.deepEqual((await resume()).body.newTeams, { perDay: 3, addedLast24Hours: 0, paused: false, pausedSince: null });
    assert.deepEqual(actions('ADDON_SETUP_RESUMED').map((r) => r.actor), ['token:admin']);
    for (const id of ['fleet-c', 'fleet-d', 'fleet-e']) assert.equal((await put(ann, id, small)).status, 201);
    assert.equal((await put(ann, 'fleet-f', small)).body.error, 'new_teams_paused');
    assert.equal(actions('ADDON_SETUP_PAUSED').length, 2);
  });

  it('AS7 a team an admin adds through the add-on is not counted, trips nothing, and is added while it is paused', async () => {
    await approve({ newTeamsPerDay: 1 });
    const [ann, root] = [await signIn('ann'), await signIn('root')];
    const small = { name: 'P', members: ['user:ann'] };
    const breaker = async () => (await call(ADMIN, 'GET', '/addons/fleet/setup-approval')).body.newTeams;
    for (const id of ['fleet-a', 'fleet-b', 'fleet-c']) assert.equal((await put(root, id, small)).status, 201);
    assert.deepEqual(await breaker(), { perDay: 1, addedLast24Hours: 0, paused: false, pausedSince: null });
    assert.equal((await put(ann, 'fleet-d', small)).status, 201, 'the first that counts');
    assert.equal((await put(root, 'fleet-e', small)).status, 201, 'also when the day is full');
    assert.equal((await breaker()).paused, false);
    assert.equal((await put(ann, 'fleet-f', small)).body.error, 'new_teams_paused');
    const { pausedSince } = await breaker();
    assert.equal((await put(root, 'fleet-g', small)).status, 201);
    assert.equal((await put(root, 'fleet-g', small)).status, 200);
    assert.deepEqual(await breaker(), { perDay: 1, addedLast24Hours: 1, paused: true, pausedSince }, 'and it stays paused');
    assert.equal((await put(ann, 'fleet-h', small)).body.error, 'new_teams_paused');
    assert.deepEqual([actions('ADDON_SETUP_PAUSED').length, actions('ADDON_SETUP_RESUMED').length], [1, 0]);
  });

  it('AS7 a repository another product has is refused, unless the person may change that product too', async () => {
    for (const a of ['fleet', 'desk']) assert.equal((await call(ADMIN, 'PUT', `/addons/${a}/setup-approval`, { ...APPROVAL, teamPrefix: `${a}-` })).status, 200);
    const [ann, bob, eve, root] = [await signIn('ann'), await signIn('bob'), await signIn('eve'), await signIn('root')];
    assert.equal((await put(ann, 'fleet-shop', { ...SHOP, members: ['user:ann'] })).status, 201);
    const theirs = { name: 'E', members: ['user:eve'], repositories: ['Acme/Shop'] };
    const before = all();
    const refused = await put(eve, 'fleet-eve', theirs);
    assert.deepEqual([refused.status, refused.body], [409, { error: 'repository_taken', message: "Acme/Shop already belongs to another product. Ask somebody in that product's team, or an admin" }]);
    assert.equal((await call(await signIn('eve', 'addon-desk'), 'PUT', '/addons/desk/teams/desk-eve', theirs)).body.error, 'repository_taken', 'through another add-on too');
    assert.equal(all(), before);
    // Adding it later is the same; what a team has, it keeps and may send again.
    assert.equal((await put(eve, 'fleet-eve', { ...theirs, repositories: ['acme/desk'] })).status, 201);
    assert.equal((await put(eve, 'fleet-eve', { repositories: ['acme/desk', 'acme/shop'] })).body.error, 'repository_taken');
    assert.equal((await put(root, 'fleet-eve', { repositories: ['acme/desk', 'acme/shop'] })).status, 200, 'an admin may');
    for (const [who, id] of [[eve, 'fleet-eve'], [ann, 'fleet-shop']] as const) assert.equal((await put(who, id, { repositories: id === 'fleet-eve' ? ['acme/desk', 'acme/shop'] : ['acme/shop'] })).status, 200, id);
    // Who may change the other product may; who was taken off it may not.
    assert.equal((await put(ann, 'fleet-shop2', { ...SHOP, members: ['user:ann'] })).body.error, 'repository_taken', 'eve has it as well');
    assert.equal((await put(eve, 'fleet-eve', { repositories: ['acme/desk'] })).status, 200);
    assert.equal((await put(ann, 'fleet-shop2', { ...SHOP, members: ['user:ann'] })).status, 201);
    for (const id of ['fleet-shop', 'fleet-shop2']) assert.equal((await put(ann, id, { members: ['user:bob'] })).status, 200);
    assert.equal((await put(ann, 'fleet-shop3', { ...SHOP, members: ['user:ann'] })).body.error, 'repository_taken');
    assert.equal((await put(bob, 'fleet-shop3', { ...SHOP, members: ['user:bob'] })).status, 201);
    // A deleted team holds nothing, so its product can be added again with another id.
    for (const id of ['fleet-shop', 'fleet-shop2', 'fleet-shop3']) assert.equal((await call(ADMIN, 'PUT', `/teams/${id}`, { name: id, members: [] })).status, 200);
    for (const id of ['fleet-shop', 'fleet-shop2', 'fleet-shop3']) state.teams!.delete(id);
    assert.equal((await put(ann, 'fleet-again', { ...SHOP, members: ['user:ann'] })).status, 201);
  });

  it('AS7 two people who want the same repository at once: one gets it', async () => {
    await approve();
    const [ann, eve] = [await signIn('ann'), await signIn('eve')];
    const out = await Promise.all([put(ann, 'fleet-a', { ...SHOP, members: ['user:ann'] }), put(eve, 'fleet-b', { ...SHOP, members: ['user:eve'] })]);
    assert.deepEqual(out.map((r) => r.body.error ?? r.status).sort(), [201, 'repository_taken']);
    // It is asked again after GitHub has answered.
    let first: Reply | undefined;
    meanwhile = async () => void (first = await put(ann, 'fleet-c', { ...SHOP, members: ['user:ann'], repositories: ['acme/till'] }));
    assert.equal((await put(eve, 'fleet-d', { ...SHOP, members: ['user:eve'], repositories: ['acme/till'] })).body.error, 'repository_taken');
    assert.equal(first?.status, 201);
  });

  it('AS7 the one who added a team, joined it through a group and left the group has no power over it', async () => {
    state.groups = new GroupStore(join(dir, 'groups'));
    assert.equal((await call(ADMIN, 'POST', '/groups', { id: 'shop', name: 'Shop' })).status, 201);
    await approve();
    const eve = await signIn('eve');
    assert.equal((await put(eve, 'fleet-g', { name: 'G', members: ['group:shop', 'user:bob'] })).status, 201);
    assert.equal((await call(ADMIN, 'POST', '/groups/shop/members', { member: 'user:eve' })).status, 200);
    assert.equal((await put(eve, 'fleet-g', { name: 'H' })).status, 200);
    assert.equal((await call(ADMIN, 'DELETE', '/groups/shop/members/user:eve')).status, 200);
    assert.equal((await put(eve, 'fleet-g', { members: ['user:eve'] })).body.error, 'not_your_team');
  });

  it('AS7 RT9 teamId is the sender\'s own field while no add-on was approved for the agent and no team has that id', async () => {
    const SIGN = 'cody-hook-value-0123456789'; // secret-scan:allow (test fixture)
    state.providers = [...state.providers, envProvider({ CODY_HOOK: SIGN })];
    state.agents.set('cody', { ...state.agents.get('cody')!, state: 'SLEEPING', triggers: [{ type: 'webhook', secretRef: 'CODY_HOOK' }] } as never);
    let n = 0;
    const hook = async (teamId: unknown) => {
      const body = JSON.stringify({ teamId, n: n++ });
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/hooks/cody`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory-signature': `sha256=${createHmac('sha256', SIGN).update(body).digest('hex')}` }, body });
      const out = (await res.json()) as { runId?: string; error?: string };
      return [res.status, out.error ?? state.runs.get(out.runId!)?.teamId ?? null];
    };
    state.teams!.create({ id: 'ops', name: 'ops' });
    state.teams!.create({ id: 'old', name: 'old' });
    state.teams!.delete('old');
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: ['ops'] }))).status, 200);
    for (const id of ['T123', 7]) assert.deepEqual(await hook(id), [202, null]);
    for (const id of ['ops', 'old']) assert.deepEqual(await hook(id), [403, 'team_not_allowed'], id);
    // An approval, also one without hookTeams, also after it was withdrawn and after a restart.
    assert.equal((await approve()).status, 200);
    assert.deepEqual(await hook('T123'), [403, 'team_not_allowed']);
    assert.equal((await call(ADMIN, 'DELETE', '/addons/fleet/setup-approval')).status, 200);
    await restart();
    assert.deepEqual(await hook('T123'), [403, 'team_not_allowed']);
  });

  it('AS7 teams of an earlier day do not count, and a stopped one is finished while the add-on is paused', async () => {
    await approve({ newTeamsPerDay: 1 });
    const ann = await signIn('ann');
    const file = join(dir, 'addons', 'setup', 'fleet.json');
    const small = { name: 'P', members: ['user:ann'] };
    assert.equal((await put(ann, 'fleet-a', small)).status, 201);
    const edit = (change: (r: any) => any) => restart(() => writeFileSync(file, JSON.stringify(change(JSON.parse(readFileSync(file, 'utf8'))))));
    await edit((r) => ({ ...r, newTeams: [new Date(Date.now() - 25 * 3_600_000).toISOString()] }));
    assert.equal((await put(ann, 'fleet-b', small)).status, 201);
    assert.equal((await put(ann, 'fleet-c', small)).body.error, 'new_teams_paused');
    await edit((r) => ({ ...r, teams: [...r.teams, { id: 'fleet-half', createdBy: 'user:ann', createdAt: r.pausedSince, repositories: [], agents: [], jobs: [] }] }));
    assert.equal((await put(ann, 'fleet-half', small)).status, 201);
  });

  it('AS7 RT9 a signed webhook call names a team only where the approval lets it, and only one this add-on made', async () => {
    const SIGN = 'cody-hook-value-0123456789'; // secret-scan:allow (test fixture)
    state.providers = [...state.providers, envProvider({ CODY_HOOK: SIGN })];
    for (const id of ['cody', 'tessa']) state.agents.set(id, { ...state.agents.get(id)!, state: 'SLEEPING', triggers: [{ type: 'webhook', secretRef: 'CODY_HOOK' }] } as never);
    const [cody, ...others] = APPROVAL.agents;
    const allow = () => approve({ agents: [{ ...cody, hookTeams: true }, ...others] });
    assert.deepEqual((await allow()).body.approval.agents[0], { ...cody, hookTeams: true });
    const ann = await signIn('ann');
    assert.equal((await put(ann, 'fleet-shop')).status, 201);
    // An admin's team with the add-on's prefix, and one another add-on made; cody serves both.
    for (const id of ['fleet-ops', 'desk-x']) state.teams!.create({ id, name: id }, ...(id === 'desk-x' ? ['addon:desk'] : []));
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: [...p.teams, 'fleet-ops', 'desk-x'] }))).status, 200);

    let n = 0;
    const hook = async (agent: string, teamId: unknown, headers?: Record<string, string>) => {
      const body = JSON.stringify({ event: 'stalled', n: n++, ...(teamId === undefined ? {} : { teamId }) });
      const sign = { 'x-factory-signature': `sha256=${createHmac('sha256', SIGN).update(body).digest('hex')}` };
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/hooks/${agent}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(headers ?? sign), ...(headers?.['x-github-event'] ? sign : {}) }, body });
      const out = (await res.json()) as { runId?: string; error?: string; message?: string };
      return { status: res.status, error: out.error, message: out.message, teamId: out.runId ? (state.runs.get(out.runId)?.teamId ?? null) : undefined };
    };
    const started = (r: { status: number; teamId?: string | null }) => [r.status, r.teamId];

    assert.deepEqual(started(await hook('cody', 'fleet-shop')), [202, 'fleet-shop']);
    assert.ok(ledger.query().some((e) => e.agentId === 'cody' && e.teamId === 'fleet-shop' && e.runId), 'the run\'s rows name the team');
    assert.deepEqual(started(await hook('cody', undefined)), [202, null]);
    for (const team of ['fleet-ops', 'desk-x', 'absent', '', 7, ['fleet-shop']]) {
      const r = await hook('cody', team);
      assert.deepEqual([r.status, r.error], [403, 'team_not_allowed'], JSON.stringify(team));
      assert.match(r.message!, /only a team that fleet made and that cody serves/);
    }
    assert.equal(actions('TEAM_REFUSED').length, 6);

    // A bad signature starts nothing. The plain secret and GitHub prove no such thing, so the name means nothing.
    assert.equal((await hook('cody', 'fleet-shop', { 'x-factory-signature': `sha256=${'0'.repeat(64)}` })).status, 401);
    assert.deepEqual(started(await hook('cody', 'fleet-shop', { 'x-factory-secret': SIGN })), [202, null]);
    assert.deepEqual(started(await hook('cody', 'fleet-shop', { 'x-github-event': 'push' })), [202, null]);
    // No flag for this agent: it is refused, never started without the team it was asked for.
    assert.deepEqual((await hook('tessa', 'fleet-shop')).error, 'team_not_allowed');
    assert.deepEqual(started(await hook('tessa', undefined)), [202, null]);

    // The agent serves the team no more.
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: ['fleet-ops'] }))).status, 200);
    assert.equal((await hook('cody', 'fleet-shop')).status, 403);
    assert.equal((await put(ann, 'fleet-shop')).status, 200);
    assert.deepEqual(started(await hook('cody', 'fleet-shop')), [202, 'fleet-shop']);

    // Without the approval, or with one that leaves this out, the teams that are there keep it. New ones do not get it.
    for (const end of [() => call(ADMIN, 'DELETE', '/addons/fleet/setup-approval'), () => approve()]) {
      assert.equal((await end()).status, 200);
      assert.deepEqual(started(await hook('cody', 'fleet-shop')), [202, 'fleet-shop']);
    }
    assert.equal((await put(ann, 'fleet-new')).status, 201);
    const teams = () => call(ann, 'GET', '/addons/fleet/teams').then((r) => r.body.teams.map((t: any) => [t.id, t.hookAgents]));
    assert.deepEqual(await teams(), [['fleet-shop', ['cody']], ['fleet-new', []]]);
    assert.equal((await hook('cody', 'fleet-new')).status, 403);
    await restart();
    assert.deepEqual(started(await hook('cody', 'fleet-shop')), [202, 'fleet-shop']);
    const second = await call(ADMIN, 'PUT', '/addons/desk/setup-approval', { teamPrefix: 'desk-', agents: [{ ...cody, hookTeams: true }] });
    assert.equal(second.body.error, 'hook_teams_taken', 'it would share the secret');

    // An admin ends it for one team: the agent is taken off, or the team is deleted.
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: ['fleet-new'] }))).status, 200);
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: ['fleet-new', 'fleet-shop'] }))).status, 200);
    assert.equal((await hook('cody', 'fleet-shop')).status, 403, 'given back by an admin, it is an admin\'s team for this agent');
    await allow();
    assert.deepEqual(started(await hook('cody', 'fleet-new')), [202, 'fleet-new']);
    await call(ADMIN, 'DELETE', '/addons/fleet/setup-approval');
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-new')).status, 200);
    assert.equal((await hook('cody', 'fleet-new')).status, 403);
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: [] }))).status, 200);
    assert.equal((await hook('cody', 'fleet-new')).status, 403, 'also when the agent serves no team any more');
    assert.equal((await hook('cody', 'never-a-team')).status, 403, 'an add-on was approved for this agent once');
  });

  it('AS7 RT9 only an admin writes the secret of a webhook that may name teams', async () => {
    const written: string[] = [];
    state.providers = [...state.providers, { name: 'store', get: async () => undefined, put: async (name: string) => void written.push(name) } as never];
    const trigger = (id: string, over: object) => state.agents.set(id, { ...state.agents.get(id)!, owners: ['user:bob'], ...over } as never);
    trigger('cody', { requires: ['CODY_HOOK', 'CODY_OTHER'], triggers: [{ type: 'webhook', secretRef: 'CODY_HOOK' }] });
    // Another agent of the same owner that declares the same name, and one whose chat channel is said to use it.
    trigger('tessa', { requires: ['CODY_HOOK'] });
    trigger('other', { triggers: [{ type: 'discord', secretRef: 'CODY_HOOK' }] });
    for (const id of ['cody', 'tessa', 'other']) await state.grants!.grant({ subject: 'user:bob', scope: { kind: 'agent', id }, role: 'content-owner', by: 'user:setup', granterIsAdmin: true });
    const bob = await signIn('bob');
    const set = async (who: string, agent: string, name: string) => (await call(who, 'POST', `/keymaster/agents/${agent}/credentials/${name}`, { value: 'a-new-value-123' })).status;

    await approve();
    assert.equal(await set(bob, 'cody', 'CODY_HOOK'), 201, 'without hookTeams an owner still sets it');
    const [cody, ...others] = APPROVAL.agents;
    const allow = () => approve({ agents: [{ ...cody, hookTeams: true }, ...others] });
    assert.equal((await allow()).status, 200);
    written.length = 0;
    assert.equal(await set(bob, 'cody', 'CODY_HOOK'), 403);
    assert.equal(await set(bob, 'tessa', 'CODY_HOOK'), 403, 'through another agent');
    assert.equal((await call(bob, 'POST', '/keymaster/agents/other/discord-app/token', { value: 'x' })).status, 403, 'as a chat token');
    assert.deepEqual(written, []);
    assert.equal(await set(bob, 'cody', 'CODY_OTHER'), 201, 'his other credentials are still his');
    assert.equal(await set(ADMIN, 'cody', 'CODY_HOOK'), 201);

    // A trigger in the agent's configuration: its secret has a name the factory makes.
    trigger('cody', { createdFrom: 'configuration', triggers: [] });
    Object.assign(state, { configs: { current: () => ({ agent: { triggers: [{ type: 'webhook', secretRef: 'HOOK' }] } }) } });
    const name = webhookSecretName('cody', 'HOOK');
    assert.equal(await set(bob, 'cody', name), 403);
    assert.equal(await set(ADMIN, 'cody', name), 201);
    assert.equal((await put(await signIn('ann'), 'fleet-shop')).status, 201);
    await call(ADMIN, 'DELETE', '/addons/fleet/setup-approval');
    assert.equal(await set(bob, 'cody', name), 403, 'the team that is there keeps its webhook');
    assert.equal((await call(await signIn('root'), 'DELETE', '/addons/fleet/teams/fleet-shop')).status, 200);
    assert.equal(await set(bob, 'cody', name), 201, 'then it is his again');
  });

  it('AS7 RT9 one add-on alone may name teams on an agent\'s webhook', async () => {
    const agents = [{ agent: 'cody', serveTeams: true, workflows: [], hookTeams: true }];
    const desk = (over: object = {}) => call(ADMIN, 'PUT', '/addons/desk/setup-approval', { teamPrefix: 'desk-', agents, ...over });
    assert.equal((await approve({ agents })).status, 200);
    assert.equal((await approve({ agents })).status, 200, 'its own again');
    const second = await desk();
    assert.deepEqual([second.status, second.body.error, second.body.agent, second.body.addon], [409, 'hook_teams_taken', 'cody', 'fleet']);
    assert.equal((await call(ADMIN, 'GET', '/addons/desk/setup-approval')).body.approval, null);
    assert.equal((await desk({ agents: [{ ...agents[0], hookTeams: false }, { ...agents[0], agent: 'tessa' }] })).status, 200);
    await call(ADMIN, 'DELETE', '/addons/fleet/setup-approval');
    assert.equal((await desk()).status, 200);
  });

  it('AS7 the same request again does not look done while an approved agent is gone', async () => {
    await approve();
    const ann = await signIn('ann');
    const set = state.policies.set.bind(state.policies);
    Object.assign(state.policies, { set: () => { throw new Error('stopped'); } });
    assert.ok((await put(ann, 'fleet-shop')).status >= 400);
    Object.assign(state.policies, { set });
    const thanos = state.agents.get('thanos')!;
    state.agents.delete('thanos');
    for (const body of [SHOP, {}]) {
      const again = await put(ann, 'fleet-shop', body);
      assert.deepEqual([again.status, again.body.error, again.body.agent], [409, 'agent_unavailable', 'thanos']);
    }
    assert.deepEqual((await put(ann, 'fleet-shop', { members: ['user:ann'] })).body.team.members, ['user:ann'], 'taking someone off is not held up');
    state.agents.set('thanos', thanos);
    assert.deepEqual((await put(ann, 'fleet-shop')).body.team.agents, ['cody', 'tessa']);
  });

  it('AS7 a policy the add-on filled can always be saved by an admin', async () => {
    await approve();
    const ann = await signIn('ann');
    const name = (i: number) => `acme/${`${i}`.padEnd(95, 'x')}`;
    const long = (n: number) => Array.from({ length: n }, (_, i) => ({ repository: name(i), workflow: 'fleet-tessa.yml', ref: `release/${'y'.repeat(120)}` }));
    state.policies.set('tessa', { ...POLICY, ciJobs: long(900) });
    const before = all();
    const r = await put(ann, 'fleet-shop');
    assert.deepEqual([r.status, r.body.error, r.body.agent], [409, 'agent_full', 'tessa']);
    assert.match(r.body.message, /200 KB/);
    assert.equal(all(), before);
    // As full as the add-on can make it, written out with spaces, and with the revision.
    let n = 900;
    while (Buffer.byteLength(JSON.stringify({ ...POLICY, ciJobs: long(n) })) > 200 * 1024 - 200) n--;
    state.policies.set('tessa', { ...POLICY, ciJobs: long(n) });
    assert.equal((await put(ann, 'fleet-shop')).status, 201);
    const read = (await call(ADMIN, 'GET', '/agents/tessa/policy?include=revision')).body;
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/agents/tessa/policy`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` }, body: JSON.stringify(read, null, 2) });
    assert.equal(res.status, 200, await res.text());
  });

  it('AS7 a list of teams reads each policy once, however many teams there are', async () => {
    await approve({ newTeamsPerDay: 40 });
    const root = await signIn('root');
    for (let i = 0; i < 30; i++) assert.equal((await put(root, `fleet-p${i}`, { name: `P${i}`, members: [] })).status, 201);
    const get = state.policies.get.bind(state.policies);
    let reads = 0;
    state.policies.get = (id) => (reads++, get(id));
    for (const [who, path] of [[ADMIN, '/addons/fleet/setup-approval'], [root, '/addons/fleet/teams'], [ADMIN, '/teams']]) {
      reads = 0;
      const { teams } = (await call(who, 'GET', path)).body;
      assert.deepEqual([teams.length, teams[7].agents], [30, ['cody', 'tessa']]);
      assert.ok(reads < 15, `${path}: ${reads} reads`);
    }
  });

  it('AS7 one GitHub key for each agent and owner, not for each repository', async () => {
    await approve();
    for (let i = 0; i < 12; i++) repos[`acme/r${i}`] = 'main';
    keysMade = 0;
    assert.equal((await put(await signIn('ann'), 'fleet-shop', { ...SHOP, repositories: Object.keys(repos) })).status, 201);
    assert.equal(keysMade, 2, 'tessa and thanos');
  });

  it('AS7 a default branch a CI job cannot name is said by name', async () => {
    await approve();
    repos['acme/shop'] = 'release#1';
    const before = all();
    const r = await put(await signIn('ann'), 'fleet-shop');
    assert.deepEqual([r.status, r.body.error], [422, 'default_branch_not_supported']);
    assert.ok(r.body.message.includes('release#1'));
    assert.equal(all(), before);
    githubDown = true;
    assert.match((await put(await signIn('ann'), 'fleet-shop')).body.message, /no usable answer about acme\/shop to (tessa|thanos)'s GitHub App\. Nothing was changed/);
  });

  it('AS7 without an approval, or outside a narrower one, people and repositories can still be taken off', async () => {
    await approve();
    const ann = await signIn('ann');
    assert.equal((await put(ann, 'fleet-shop', { ...SHOP, members: [...SHOP.members, 'user:root'], repositories: ['acme/shop', 'acme/till'] })).status, 201);
    // Each takes themselves off, and then it is the next one's to do.
    for (const [who, end] of [[ann, () => call(ADMIN, 'DELETE', '/addons/fleet/setup-approval')], [await signIn('bob'), () => approve({ teamPrefix: 'other-' })]] as const) {
      assert.equal((await end()).status, 200);
      githubDown = true;
      const before = all();
      for (const more of [{ members: ['user:ann', 'user:eve'] }, { repositories: ['acme/shop', 'acme/desk'] }, { name: 'New name' }, { members: ['user:ann'], repositories: ['acme/desk'] }, { members: 'user:ann' }]) {
        assert.equal((await put(who, 'fleet-shop', more)).status, 403, JSON.stringify(more));
      }
      assert.equal((await put(await signIn('eve'), 'fleet-shop', { members: [] })).status, 403, 'not her team');
      assert.equal((await put(who, 'fleet-new', { name: 'N', members: [] })).status, 403);
      assert.equal(all(), before);
      const members = state.teams!.get('fleet-shop')!.members.slice(1);
      const repositories = policy('tessa').ciJobs!.slice(1).map((j) => j.repository);
      const r = await put(who, 'fleet-shop', { members, repositories });
      assert.deepEqual([r.status, r.body.team?.members, r.body.team?.repositories], [200, members, repositories]);
      assert.deepEqual(policy('tessa').ciJobs!.map((j) => j.repository), repositories);
      assert.deepEqual(policy('thanos').ciJobs!.map((j) => j.repository), repositories);
      githubDown = false;
    }
  });

  it('AS7 the same request again writes nothing, in the ledger neither; a narrowed sign-in that is refused is recorded', async () => {
    await approve();
    const ann = await signIn('ann');
    assert.equal((await put(ann, 'fleet-shop')).status, 201);
    const [rows, before] = [ledger.query().length, all()];
    const r = await put(ann, 'fleet-shop');
    assert.deepEqual([r.status, r.body.team.id], [200, 'fleet-shop']);
    assert.deepEqual(ledger.query().slice(rows).map((e) => e.action), []);
    assert.equal(all(), before, 'updatedAt too');
    assert.equal((await put(ann, 'fleet-shop', { name: 'Shop 2' })).status, 200);
    assert.deepEqual(ledger.query().slice(rows).map((e) => e.action), ['TEAM_UPDATED', 'ADDON_TEAM_SET']);
    assert.equal((await put(await signIn('ann', 'addon-fleet', 'agents:read'), 'fleet-shop')).body.error, 'insufficient_scope');
    assert.ok(actions('ADDON_SETUP_REFUSED').some((e) => e.actor === 'user:ann' && e.reason === 'insufficient_scope'));
  });

  it('AS7 removing the add-on says which teams stay and that their ids are not used again', async () => {
    await approve();
    assert.equal((await put(await signIn('ann'), 'fleet-shop')).status, 201);
    const gone = await call(ADMIN, 'DELETE', '/addons/fleet');
    assert.deepEqual([gone.status, gone.body.teamsLeft], [200, ['fleet-shop']]);
    assert.match(gone.body.warning, /cannot take them over.*ids cannot be used/);
    assert.equal((await call(ADMIN, 'DELETE', '/addons/desk')).body.warning, undefined);
  });

  it('AS7 a team an admin made is the admin\'s, also where a stop left the add-on\'s record without a team', async () => {
    await approve({ newTeamsPerDay: 2 });
    const eve = await signIn('eve');
    const file = join(dir, 'addons', 'setup', 'fleet.json');
    let atStop = '';
    const { create } = state.teams!;
    state.teams!.create = () => {
      atStop = readFileSync(file, 'utf8');
      throw new Error('stopped');
    };
    await put(eve, 'fleet-core', { name: 'X', members: ['user:eve'] });
    state.teams!.create = create;
    await restart(() => {
      writeFileSync(file, atStop);
      rmSync(`${file}.prev`, { force: true });
    });
    assert.equal((await call(eve, 'GET', '/addons/fleet/teams')).body.teams.length, 1, 'the record is there');
    // Also someone who is in the admin's team changes nothing there through the add-on.
    assert.equal((await call(ADMIN, 'POST', '/teams', { id: 'fleet-core', name: 'Core', members: ['user:root', 'user:eve'] })).status, 201);
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: ['fleet-core'] }))).status, 200);
    const before = all();
    const refused = async () => {
      for (const who of [eve, await signIn('root')]) {
        assert.equal((await call(who, 'GET', '/addons/fleet/teams')).body.teams.length, 0);
        assert.equal((await call(who, 'DELETE', '/addons/fleet/teams/fleet-core')).body.error, 'team_not_found');
      }
      assert.equal(all(), before);
    };
    for (const body of [{ members: ['user:eve'] }, { name: 'Mine' }]) assert.equal((await put(eve, 'fleet-core', body)).body.error, 'team_exists');
    await refused();
    assert.equal((await call(ADMIN, 'DELETE', '/addons/fleet/setup-approval')).body.teamsUsed, 0);
    assert.equal((await put(eve, 'fleet-core', { members: ['user:eve'] })).body.error, 'setup_not_approved');
    await refused();
    await approve();
    assert.equal((await put(eve, 'fleet-shop')).status, 201);
    assert.deepEqual((await call(ADMIN, 'DELETE', '/addons/fleet')).body.teamsLeft, ['fleet-shop']);
  });

  it('AS7 people and repositories can be taken off while an approved agent is gone', async () => {
    await approve();
    const ann = await signIn('ann');
    assert.equal((await put(ann, 'fleet-shop', { ...SHOP, repositories: ['acme/shop', 'acme/desk'] })).status, 201);
    state.agents.delete('thanos');
    const less = await put(ann, 'fleet-shop', { members: ['user:ann'], repositories: ['acme/shop'] });
    assert.equal(less.status, 200, JSON.stringify(less.body));
    assert.deepEqual(state.teams!.get('fleet-shop')!.members, ['user:ann']);
    assert.deepEqual(policy('tessa').ciJobs!.map((j) => j.repository), ['acme/shop']);
    for (const body of [{ members: ['user:ann', 'user:eve'] }, { repositories: ['acme/shop', 'acme/till'] }, { name: 'New' }]) assert.equal((await put(ann, 'fleet-shop', body)).body.error, 'agent_unavailable');
    assert.equal((await put(await signIn('eve'), 'fleet-shop', { members: [] })).body.error, 'not_your_team');
  });

  it('AS7 a request that finishes a team writes the ledger row a stop left out, once', async () => {
    await approve();
    const ann = await signIn('ann');
    const append = ledger.append.bind(ledger);
    ledger.append = ((e: Parameters<typeof append>[0]) => {
      if (e.action === 'TEAM_CREATED') throw new Error('stopped');
      return append(e);
    }) as typeof ledger.append;
    await put(ann, 'fleet-shop');
    ledger.append = append as typeof ledger.append;
    assert.deepEqual([Boolean(state.teams!.get('fleet-shop')), actions('TEAM_CREATED').length], [true, 0]);
    await restart();
    for (let i = 0; i < 2; i++) assert.equal((await put(ann, 'fleet-shop')).status, 200);
    assert.deepEqual([actions('TEAM_CREATED').length, actions('TEAM_UPDATED').length, actions('ADDON_TEAM_SET').length], [1, 0, 1]);
    assert.deepEqual(policy('cody').teams, ['fleet-shop']);
  });

  it('AS7 RT10 a team\'s repositories are open to the approved agent\'s workspace, on jobs for that team alone', async () => {
    assert.equal((await call(ADMIN, 'POST', '/keymaster/agents/cody/github-app/installations', { orgs: ['acme'] })).status, 200);
    // Set up before there is any product: a workspace that reaches nothing.
    const own = { repositories: [], packageSites: ['registry.npmjs.org'] };
    state.workspaceImage = 'workspace:1';
    for (const id of ['cody', 'tessa']) {
      Object.assign(state.agents.get(id)!, { createdFrom: 'configuration' });
      state.policies.set(id, { ...POLICY, workspace: own });
    }
    const [cody, ...others] = APPROVAL.agents;
    const allow = () => approve({ agents: [{ ...cody, workspace: true }, ...others] });
    const ann = await signIn('ann');

    /** What the gatekeeper-egress is told a run may copy. */
    const open = async (agentId: string, teamId?: string): Promise<string[]> => {
      const run = state.runs.create({ agentId, state: 'WORKING', actor: 'user:ann', trigger: 'api', ...(teamId ? { teamId } : {}) } as never);
      const { workspace } = (await call(EGRESS, 'GET', `/gatekeeper-egress/runs/${run.runId}`)).body.policy;
      assert.deepEqual(workspace.packageSites, own.packageSites);
      return workspace.repositories;
    };
    // Without it in the approval, as before.
    await approve();
    assert.deepEqual((await put(ann, 'fleet-shop')).body.team.workspaces, []);
    assert.deepEqual(await open('cody', 'fleet-shop'), []);

    assert.deepEqual((await allow()).body.approval.agents[0], { ...cody, workspace: true });
    const policies = JSON.stringify(['cody', 'tessa'].map(policy));
    const made = await put(ann, 'fleet-shop');
    assert.deepEqual(made.body.team.workspaces, [{ agent: 'cody', repository: 'acme/shop' }], JSON.stringify(made.body));
    assert.equal(JSON.stringify(['cody', 'tessa'].map(policy)), policies, 'no policy holds it');
    assert.equal((await put(ann, 'fleet-desk', { ...SHOP, repositories: ['acme/desk'] })).status, 201);

    assert.deepEqual(await open('cody', 'fleet-shop'), ['acme/shop']);
    assert.deepEqual(await open('cody', 'fleet-desk'), ['acme/desk'], 'not the other product\'s');
    assert.deepEqual(await open('cody'), [], 'a job for no team');
    assert.deepEqual(await open('tessa', 'fleet-shop'), [], 'an agent the approval does not name for it');
    state.teams!.create({ id: 'fleet-ops', name: 'ops' });
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: [...p.teams, 'fleet-ops'], workspace: { ...own, repositories: ['acme/tools'] } }))).status, 200, 'an admin\'s save beside it');
    assert.deepEqual(await open('cody', 'fleet-ops'), ['acme/tools'], 'an admin\'s team');
    assert.deepEqual(await open('cody', 'fleet-shop'), ['acme/tools', 'acme/shop']);
    const rows = () => ledger.query().filter((e) => e.action?.startsWith('WORKSPACE_REPOSITORY_')).map((e) => [e.action!.slice(21), e.agentId, e.teamId, e.requestId, e.actor]).sort();
    assert.deepEqual(rows(), [['APPROVED', 'cody', 'fleet-desk', 'repository:acme/desk', 'user:ann'], ['APPROVED', 'cody', 'fleet-shop', 'repository:acme/shop', 'user:ann']]);
    await put(ann, 'fleet-shop');
    assert.equal(rows().length, 2, 'the same again gives nothing new');

    // The agent's own app has to be on the repository, also where it starts no CI job.
    const unreachable = await put(ann, 'fleet-shop', { repositories: ['acme/shop', 'acme/absent'] });
    assert.deepEqual([unreachable.status, unreachable.body.error], [422, 'repository_not_reachable']);
    await restart();
    assert.deepEqual(await open('cody', 'fleet-shop'), ['acme/tools', 'acme/shop']);

    // Withdrawn, or no longer for this agent: what is there stays, nothing is added.
    await call(ADMIN, 'DELETE', '/addons/fleet/setup-approval');
    assert.deepEqual(await open('cody', 'fleet-shop'), ['acme/tools', 'acme/shop']);
    await approve();
    assert.deepEqual((await put(ann, 'fleet-shop', { repositories: ['acme/shop', 'acme/till'] })).body.team.workspaces, [{ agent: 'cody', repository: 'acme/shop' }]);
    assert.deepEqual(await open('cody', 'fleet-shop'), ['acme/tools', 'acme/shop']);

    // It ends with the repository, with the agent's place in the team and with the team.
    await allow();
    assert.equal((await put(ann, 'fleet-shop', { repositories: ['acme/till'] })).status, 200);
    assert.deepEqual(await open('cody', 'fleet-shop'), ['acme/tools', 'acme/till']);
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: ['fleet-desk'] }))).status, 200);
    assert.deepEqual(await open('cody', 'fleet-shop'), ['acme/tools']);
    assert.equal((await adminChange('cody', (p) => ({ ...p, teams: ['fleet-desk', 'fleet-shop'] }))).status, 200);
    assert.deepEqual(await open('cody', 'fleet-shop'), ['acme/tools'], 'what an admin ended does not come back with the team');
    assert.equal((await call(ann, 'DELETE', '/addons/fleet/teams/fleet-desk')).status, 200);
    assert.deepEqual(await open('cody', 'fleet-desk'), ['acme/tools']);
    assert.deepEqual(rows().filter(([a]) => a === 'REMOVED').map((r) => r[3]), ['repository:acme/desk', 'repository:acme/shop']);

    // An agent with no workspace of its own gets none.
    assert.equal((await put(ann, 'fleet-shop', { repositories: ['acme/till'] })).status, 200);
    assert.deepEqual(await open('cody', 'fleet-shop'), ['acme/tools', 'acme/till'], 'the next request for the product gives it back');
    const { workspace: _w, ...none } = policy('cody');
    state.policies.set('cody', none);
    const run = state.runs.create({ agentId: 'cody', state: 'WORKING', actor: 'user:ann', trigger: 'api', teamId: 'fleet-shop' } as never);
    assert.equal((await call(EGRESS, 'GET', `/gatekeeper-egress/runs/${run.runId}`)).body.policy.workspace, undefined);

    // Without the add-on its team stays, and brings no repository any more.
    state.policies.set('cody', { ...none, workspace: own });
    assert.deepEqual(await open('cody', 'fleet-shop'), ['acme/till']);
    assert.equal((await call(ADMIN, 'DELETE', '/addons/fleet')).status, 200);
    assert.deepEqual(await open('cody', 'fleet-shop'), []);
  });

  it('AS7 RT10 a repository whose default branch no CI job can name can still be worked on', async () => {
    assert.equal((await call(ADMIN, 'POST', '/keymaster/agents/cody/github-app/installations', { orgs: ['acme'] })).status, 200);
    await approve({ agents: [{ ...APPROVAL.agents[0], workspace: true }] });
    repos['acme/shop'] = 'release#1';
    assert.deepEqual((await put(await signIn('ann'), 'fleet-shop')).body.team?.workspaces, [{ agent: 'cody', repository: 'acme/shop' }]);
  });

  it('AS7 the seven operations are in the OpenAPI description', async () => {
    const doc = (await call(ADMIN, 'GET', '/openapi.json')).body;
    const approval = doc.paths['/api/v1/addons/{name}/setup-approval'];
    const team = doc.paths['/api/v1/addons/{name}/teams/{teamId}'];
    assert.deepEqual(Object.keys(doc.paths['/api/v1/addons/{name}/teams']), ['get']);
    assert.deepEqual([Object.keys(approval).sort(), Object.keys(team).sort()], [['delete', 'get', 'put'], ['delete', 'put']]);
    assert.deepEqual(approval.put.requestBody.content['application/json'].schema.required, ['teamPrefix', 'agents']);
    assert.deepEqual(Object.keys(team.put.requestBody.content['application/json'].schema.properties), ['name', 'members', 'repositories']);
    assert.ok(approval.put.requestBody.content['application/json'].schema.properties.newTeamsPerDay);
    assert.deepEqual(Object.keys(doc.paths['/api/v1/addons/{name}/setup-approval/resume']), ['post']);
  });
});

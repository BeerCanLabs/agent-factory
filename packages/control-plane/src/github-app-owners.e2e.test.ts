// Multi-owner apps (Dale, 2026-11-18): an agent holds one GitHub App per owner (an org or a personal account) beside
// its original app. Creating one never touches the others, keys are minted from the app of the repo's owner (falling
// back to the original app), the installations list is merged, and a webhook verifies against each app's secret and
// uses the verifying app's slug as the agent's "self". Fake GitHub throughout.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { createFactoryServer, type FactoryState } from './app.js';
import { githubAppSecretNames } from './github-app-setup.js';
import { appSlugsKnown, chosenOrgs, invalidateGithubApp } from './github-app-install.js';
import { isPublicSecretName } from './app-setup-providers.js';

const ADMIN = 'admin-token';
const EGRESS = 'egress-token';
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const LEGACY_SECRET = 'example-legacy-webhook-secret-0123456789'; // secret-scan:allow
const OWNER_SECRET = 'example-owner-webhook-secret-abcdef0123'; // secret-scan:allow

describe('GitHub Apps per owner', { concurrency: false }, () => {
  let cp: http.Server;
  let gh: http.Server;
  let port = 0;
  let state: FactoryState;
  let runId = '';
  const stored = new Map<string, string>();
  const ghCalls: string[] = [];
  /** The name GitHub gives the apps now, when they were renamed there. */
  let renamed: string | undefined;
  let silent = false;
  const dir = mkdtempSync(join(tmpdir(), 'gh-app-owners-'));
  let nextApp: Record<string, unknown> = { id: 7001, slug: 'flow-getdraft', webhook_secret: OWNER_SECRET, owner: { login: 'getdraft', type: 'Organization' } };

  before(async () => {
    gh = http.createServer((req, res) => {
      req.url = req.url?.toLowerCase();
      ghCalls.push(`${req.method} ${req.url}`);
      const conv = req.url?.match(/^\/app-manifests\/([^/]+)\/conversions$/);
      if (req.method === 'POST' && conv) { res.writeHead(201); return res.end(JSON.stringify({ ...nextApp, pem: PEM })); }
      if (req.method === 'GET' && req.url === '/users/getdraft') { res.writeHead(200); return res.end(JSON.stringify({ login: 'getdraft', type: 'Organization' })); }
      if (req.method === 'GET' && req.url === '/users/dsackr') { res.writeHead(200); return res.end(JSON.stringify({ login: 'dsackr', type: 'User' })); }
      if (req.method === 'GET' && req.url === '/orgs/beercanlabs/installation') { res.writeHead(200); return res.end(JSON.stringify({ id: 1 })); }
      if (req.method === 'GET' && req.url === '/orgs/getdraft/installation') { res.writeHead(200); return res.end(JSON.stringify({ id: 2 })); }
      if (req.method === 'GET' && req.url === '/users/dsackr/installation') { res.writeHead(200); return res.end(JSON.stringify({ id: 3 })); }
      if (silent && req.url === '/app') return;
      if (req.method === 'GET' && req.url === '/app' && renamed) { res.writeHead(200); return res.end(JSON.stringify({ slug: renamed })); }
      const tok = req.url?.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
      if (req.method === 'POST' && tok) {
        const iss = JSON.parse(Buffer.from(String(req.headers.authorization).split('.')[1], 'base64url').toString()).iss;
        res.writeHead(201);
        return res.end(JSON.stringify({ token: `ghs_inst${tok[1]}_app${iss}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }));
      }
      res.writeHead(404); res.end('{}');
    });
    await new Promise<void>((r) => gh.listen(0, '127.0.0.1', r));
    const legacy = githubAppSecretNames('flow');
    stored.set(legacy.id, '5001');
    stored.set(legacy.slug, 'flow-bcl');
    stored.set(legacy.privateKey, PEM);
    stored.set(legacy.webhookSecret, LEGACY_SECRET);
    state = {
      registryDir: dir,
      agents: new Map([['flow', { id: 'flow', name: 'Flow', role: 'Agent', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [], triggers: [], dir: '/agents/flow', roles: [], skillIds: ['sdlc-conductor'] } as any]]),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }, { name: 'gatekeeper-egress', token: EGRESS, roles: ['gatekeeper-egress'] }]),
      version: '0.1.0',
      providers: [{ name: 'mem', async get(n: string) { return stored.get(n); }, async put(n: string, v: string) { stored.set(n, v); } }],
      secretValues: new Set(),
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('test-run-token-key-01234567890123456789'),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      idleMs: 0,
      idleTimers: new Map(),
      callbacks: { signingKey: 'github-app-owner-signing-key-0123456789', allowInsecure: true, attempts: 1, backoffMs: 0, allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      publicBaseUrl: 'https://factory.example.com',
      githubApiBase: `http://127.0.0.1:${(gh.address() as any).port}`,
      githubWebBase: 'https://github.example',
    } as unknown as FactoryState;
    runId = state.runs.create({ agentId: 'flow', state: 'WORKING', actor: 'test', trigger: 'api' } as any).runId;
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as any).port;
  });
  after(() => { cp.closeAllConnections?.(); cp.close(); gh.closeAllConnections?.(); gh.close(); rmSync(dir, { recursive: true, force: true }); });

  const post = async (path: string, token: string, body: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as any };
  };
  const start = (body: unknown) => post('/api/v1/keymaster/agents/flow/github-app/start', ADMIN, body);
  const cb = (s: string, code: string) => fetch(`http://127.0.0.1:${port}/api/v1/keymaster/github-app/callback?code=${code}&state=${encodeURIComponent(s)}`);
  const token = (org: string) => post('/api/v1/gatekeeper-egress/github-app/token', EGRESS, { runId, agentId: 'flow', org });
  const record = () => JSON.parse(readFileSync(join(dir, 'github-apps', 'flow.json'), 'utf8'));

  it('names an owner app\'s secrets apart from the original app; its id and slug are public', () => {
    const n = githubAppSecretNames('beercanlabs-conductor', 'getdraft');
    assert.equal(n.privateKey, 'GITHUB_APP_BEERCANLABS_CONDUCTOR__OWNER_GETDRAFT_PRIVATE_KEY');
    assert.equal(githubAppSecretNames('a', 'GetDraft').slug, githubAppSecretNames('a', 'getdraft').slug, 'owners are case-insensitive');
    assert.notEqual(n.slug, githubAppSecretNames('beercanlabs-conductor').slug);
    assert.equal(isPublicSecretName(n.id) && isPublicSecretName(n.slug), true);
    assert.equal(isPublicSecretName(n.privateKey) || isPublicSecretName(n.webhookSecret), false);
  });

  it('starts an org owner app at the org\'s settings and a user owner app at the user\'s own settings, typed by GitHub', async () => {
    const org = await start({ owner: 'getdraft', name: 'Flow (agent-factory) getdraft' });
    assert.equal(org.status, 200, JSON.stringify(org.body));
    assert.ok(org.body.action.startsWith('https://github.example/organizations/getdraft/settings/apps/new?state='));
    assert.equal(org.body.manifest.name, 'Flow (agent-factory) getdraft');
    assert.equal(org.body.ownerType, 'org');
    assert.equal(org.body.manifest.hook_attributes.url, 'https://factory.example.com/api/v1/hooks/flow', 'every app of the agent posts to its one hook');
    const user = await start({ owner: 'dsackr' });
    assert.equal(user.status, 200);
    assert.ok(user.body.action.startsWith('https://github.example/settings/apps/new?state='));
    assert.equal(user.body.ownerType, 'user');
    assert.equal((await start({ owner: 'nobody-here' })).body.error, 'owner_type_unknown');
    assert.equal((await start({ owner: 'nobody-here', ownerType: 'user' })).status, 200, 'the admin may say the type');
    assert.equal((await start({ owner: 'no/slash' })).status, 400);
    assert.equal((await start({ owner: 'getdraft', ownerType: 'team' })).status, 400);
    assert.equal((await start({ owner: 'getdraft', name: 'Chuck Finley (agent-factory) getdraft' })).body.error, 'invalid_name', 'over 34 characters');
    assert.equal((await start({})).body.error, 'github_app_exists', 'the original app still answers 409 as before');
  });

  it('stores an owner app under its own names and records the owner, leaving the original app and other owners alone', async () => {
    const before = new Map(stored);
    nextApp = { id: 7001, slug: 'flow-getdraft', webhook_secret: OWNER_SECRET, owner: { login: 'GetDraft', type: 'Organization' } };
    const s1 = (await start({ owner: 'getdraft' })).body.state;
    assert.equal((await cb(s1, 'one')).status, 200);
    const g = githubAppSecretNames('flow', 'getdraft');
    assert.equal(stored.get(g.id), '7001');
    assert.equal(stored.get(g.slug), 'flow-getdraft');
    assert.equal(stored.get(g.webhookSecret), OWNER_SECRET);
    for (const [k, v] of before) assert.equal(stored.get(k), v, `${k} untouched`);
    nextApp = { id: 7002, slug: 'flow-dsackr', webhook_secret: 'example-user-webhook-secret-xyz0123456', owner: { login: 'dsackr', type: 'User' } }; // secret-scan:allow
    const s2 = (await start({ owner: 'dsackr' })).body.state;
    assert.equal((await cb(s2, 'two')).status, 200);
    assert.equal(stored.get(githubAppSecretNames('flow', 'dsackr').slug), 'flow-dsackr');
    assert.equal(stored.get(g.slug), 'flow-getdraft', 'the first owner app is kept');
    assert.deepEqual(Object.keys(record().owners).sort(), ['dsackr', 'getdraft']);
    assert.equal(record().owners.dsackr.type, 'user');
    assert.equal((await start({ owner: 'getdraft' })).body.error, 'github_app_exists', 'a second start for the same owner is refused');
    assert.equal((await start({ owner: 'GetDraft' })).body.slug, 'flow-getdraft');
  });

  it('merges chosen orgs without dropping owner apps, and links each org to the app that serves it', async () => {
    const r = await post('/api/v1/keymaster/agents/flow/github-app/installations', ADMIN, { orgs: ['BeerCanLabs', 'getdraft'] });
    assert.equal(r.status, 200);
    assert.equal(r.body.orgs[0].installUrl, 'https://github.example/apps/flow-bcl/installations/new');
    assert.equal(r.body.orgs[1].installUrl, 'https://github.example/apps/flow-getdraft/installations/new');
    assert.deepEqual(Object.keys(record().owners).sort(), ['dsackr', 'getdraft'], 'owners survive');
    await post('/api/v1/keymaster/agents/flow/github-app/installations', ADMIN, { orgs: ['other-org'] });
    assert.deepEqual(record().orgs, ['BeerCanLabs', 'getdraft', 'other-org'], 'added, not replaced');
    assert.deepEqual(chosenOrgs(state, 'flow').map((o) => o.toLowerCase()).sort(), ['beercanlabs', 'dsackr', 'getdraft', 'other-org']);
  });

  it('mints from the repo owner\'s own app, a user owner through its user installation, and the original app otherwise', async () => {
    const bcl = await token('BeerCanLabs');
    assert.equal(bcl.body.accessToken, 'ghs_inst1_app5001', 'the original app for BeerCanLabs');
    const gd = await token('getdraft');
    assert.equal(gd.body.accessToken, 'ghs_inst2_app7001', 'the getdraft app for getdraft');
    const me = await token('dsackr');
    assert.equal(me.body.accessToken, 'ghs_inst3_app7002', 'the dsackr app, through /users/dsackr/installation');
    assert.ok(ghCalls.includes('GET /users/dsackr/installation'));
    assert.ok(!ghCalls.includes('GET /orgs/dsackr/installation'), 'a recorded user owner is never looked up as an org');
    assert.equal((await token('elsewhere')).status, 403);
  });

  it('an owner app whose key is missing falls back to the original app', async () => {
    const g = githubAppSecretNames('flow', 'other-org');
    stored.delete(g.id);
    const rec = record();
    // Record an owner with no stored app: mint must use the original app (which GitHub says is not installed there).
    rec.owners['other-org'] = { type: 'org' };
    (await import('node:fs')).writeFileSync(join(dir, 'github-apps', 'flow.json'), JSON.stringify(rec));
    assert.equal((await token('other-org')).body.error, 'not_installed');
  });

  const hook = async (event: string, delivery: string, payload: unknown, secret: string) => {
    const body = JSON.stringify(payload);
    const r = await fetch(`http://127.0.0.1:${port}/hooks/flow`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': delivery, 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` }, body });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const labeled = (sender: string, n: number, repo = 'getdraft/draftsman') => ({ action: 'labeled', label: { name: 'sdlc:plan' }, sender: { login: sender }, repository: { full_name: repo, owner: { login: repo.split('/')[0] } }, issue: { number: n, labels: [] } });

  it('a webhook from any of the agent\'s apps verifies, and the verifying app\'s slug is the agent\'s self', async () => {
    const ownSelf = await hook('issues', '55555555-aaaa-bbbb-cccc-000000000001', labeled('flow-getdraft[bot]', 1), OWNER_SECRET);
    assert.equal(ownSelf.status, 200);
    assert.equal(ownSelf.body.ignored, true, 'the getdraft app\'s own label does not wake the agent');
    const fromOther = await hook('issues', '55555555-aaaa-bbbb-cccc-000000000002', labeled('dale', 2), OWNER_SECRET);
    assert.equal(fromOther.status, 202, 'a label by someone else, delivered by the getdraft app, wakes it');
    const legacySelf = await hook('issues', '55555555-aaaa-bbbb-cccc-000000000003', labeled('flow-bcl[bot]', 3), LEGACY_SECRET);
    assert.equal(legacySelf.body.ignored, true, 'the original app still knows its own slug');
    assert.equal((await hook('issues', '55555555-aaaa-bbbb-cccc-000000000004', labeled('x', 4), 'example-wrong-secret-0000000000000')).status, 401); // secret-scan:allow
  });

  it('jury #522 G1: every one of the agent\'s apps is its self, whichever app delivered the event (no loop)', async () => {
    const legacyViaOwner = await hook('issues', '55555555-aaaa-bbbb-cccc-000000000011', labeled('flow-bcl[bot]', 11), OWNER_SECRET);
    assert.equal(legacyViaOwner.body.ignored, true, 'the original app\'s label, delivered by the getdraft app, is the agent\'s own');
    const userViaOwner = await hook('issues', '55555555-aaaa-bbbb-cccc-000000000012', labeled('Flow-Dsackr[bot]', 12), OWNER_SECRET);
    assert.equal(userViaOwner.body.ignored, true, 'so is the dsackr app\'s (case-insensitive)');
    const ownerViaLegacy = await hook('issues', '55555555-aaaa-bbbb-cccc-000000000013', labeled('flow-getdraft[bot]', 13), LEGACY_SECRET);
    assert.equal(ownerViaLegacy.body.ignored, true, 'and the getdraft app\'s label, delivered by the original app');
    // The original app delivers for an owner with no app of its own (#523 R2 ignores it for an owner that has one).
    const stranger = await hook('issues', '55555555-aaaa-bbbb-cccc-000000000014', labeled('flow-other[bot]', 14, 'unmigrated/repo'), LEGACY_SECRET);
    assert.equal(stranger.status, 202, 'another bot is not self');
  });

  it('an app renamed on GitHub is still the agent\'s self, by its old and its new name, and GitHub is not asked for each event', async () => {
    renamed = 'flow-renamed';
    try {
      invalidateGithubApp(state, 'flow');
      const before = ghCalls.filter((c) => c === 'GET /app').length;
      const now = await hook('issues', '55555555-aaaa-bbbb-cccc-000000000021', labeled('flow-renamed[bot]', 21), OWNER_SECRET);
      assert.equal(now.body.ignored, true, 'the name it has now');
      const asked = ghCalls.filter((c) => c === 'GET /app').length - before;
      assert.ok(asked >= 1);
      const old = await hook('issues', '55555555-aaaa-bbbb-cccc-000000000022', labeled('flow-getdraft[bot]', 22), OWNER_SECRET);
      assert.equal(old.body.ignored, true, 'the stored name still counts');
      assert.equal(ghCalls.filter((c) => c === 'GET /app').length - before, asked, 'asked once per app, not per event');
      assert.equal((await hook('issues', '55555555-aaaa-bbbb-cccc-000000000023', labeled('dale', 23), OWNER_SECRET)).status, 202);
      // GitHub does not answer once the name is due to be read again: the last one known still counts.
      renamed = undefined;
      const clock = Date.now;
      Date.now = () => clock() + 11 * 60_000;
      try {
        assert.deepEqual(await appSlugsKnown(state, 'flow', githubAppSecretNames('flow'), 'flow-bcl'), ['flow-bcl', 'flow-renamed']);
        await new Promise((r) => setTimeout(r, 200));
        assert.deepEqual(await appSlugsKnown(state, 'flow', githubAppSecretNames('flow'), 'flow-bcl'), ['flow-bcl', 'flow-renamed']);
      } finally {
        Date.now = clock;
      }
      assert.ok(ghCalls.filter((c) => c === 'GET /app').length > before + asked, 'it was asked again');
      // And an answer that never comes holds a delivery for 2 seconds, not until GitHub gives up on it.
      invalidateGithubApp(state, 'flow');
      silent = true;
      const began = Date.now();
      assert.deepEqual(await appSlugsKnown(state, 'flow', githubAppSecretNames('flow'), 'flow-bcl'), ['flow-bcl']);
      assert.ok(Date.now() - began < 4_000);
    } finally {
      silent = false;
      invalidateGithubApp(state, 'flow');
      renamed = undefined;
    }
  });

  it('jury #522 B1: with the original app on BeerCanLabs plus getdraft and dsackr apps, a call with no org still gets BeerCanLabs', async () => {
    const write = (rec: unknown) => writeFileSync(join(dir, 'github-apps', 'flow.json'), JSON.stringify(rec));
    const saved = record();
    const owners = { getdraft: { type: 'org' }, dsackr: { type: 'user' } };
    try {
      // getdraft is also in the chosen list, as the installations route puts it there: it still does not count.
      for (const orgs of [['BeerCanLabs'], ['BeerCanLabs', 'getdraft'], ['BeerCanLabs', 'GetDraft', 'dsackr']]) {
        write({ orgs, owners });
        const r = await post('/api/v1/gatekeeper-egress/github-app/token', EGRESS, { runId, agentId: 'flow' });
        assert.equal(r.status, 200, `${orgs.join(',')}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.org, 'BeerCanLabs');
        assert.equal(r.body.accessToken, 'ghs_inst1_app5001', 'minted from the original app');
      }
      write({ orgs: ['BeerCanLabs', 'other-org'], owners });
      assert.equal((await post('/api/v1/gatekeeper-egress/github-app/token', EGRESS, { runId, agentId: 'flow' })).body.error, 'org_ambiguous', 'two original-app orgs are still never guessed');
      write({ orgs: [], owners: { getdraft: { type: 'org' } } });
      assert.equal((await post('/api/v1/gatekeeper-egress/github-app/token', EGRESS, { runId, agentId: 'flow' })).body.org, 'getdraft', 'one owner app and no original-app org: that owner');
    } finally {
      write(saved);
    }
  });

  it('jury #522 G2: an app GitHub created under another account than the signed owner is refused before anything is stored', async () => {
    const before = new Map(stored);
    const recBefore = JSON.stringify(record());
    const cases: Array<[string, unknown]> = [
      ['wrong login', { login: 'someone-else', type: 'User' }],
      ['wrong type', { login: 'newuser', type: 'Organization' }],
      ['no owner', undefined],
    ];
    for (const [label, owner] of cases) {
      nextApp = { id: 7100, slug: 'flow-newuser', webhook_secret: 'example-mismatch-webhook-secret-00000', ...(owner ? { owner } : {}) }; // secret-scan:allow
      const s = (await start({ owner: 'newuser', ownerType: 'user' })).body.state;
      const r = await cb(s, 'mismatch');
      assert.equal(r.status, 409, label);
      assert.match(await r.text(), /Nothing was stored/);
      assert.deepEqual(new Map(stored), before, `${label}: no secret written`);
      assert.equal(JSON.stringify(record()), recBefore, `${label}: no owner recorded`);
    }
    assert.ok((state.ledger as MemoryLedger).query().some((e: any) => e.action === 'GITHUB_APP_OWNER_MISMATCH'), 'the refusal is ledgered');
    nextApp = { id: 7101, slug: 'flow-newuser', webhook_secret: 'example-match-webhook-secret-0000000', owner: { login: 'NewUser', type: 'User' } }; // secret-scan:allow
    const ok = await cb((await start({ owner: 'newuser', ownerType: 'user' })).body.state, 'match');
    assert.equal(ok.status, 200, 'the same owner, case-insensitive, is stored');
    assert.equal(record().owners.newuser.type, 'user');
  });

  it('jury #522 G3: replacing an owner app stops serving keys minted from the old one', async () => {
    assert.equal((await token('getdraft')).body.accessToken, 'ghs_inst2_app7001');
    nextApp = { id: 7003, slug: 'flow-getdraft-2', webhook_secret: OWNER_SECRET, owner: { login: 'getdraft', type: 'Organization' } };
    const st = await start({ owner: 'getdraft', replace: true });
    assert.equal(st.status, 200, JSON.stringify(st.body));
    assert.equal((await cb(st.body.state, 'replace')).status, 200);
    assert.equal((await token('getdraft')).body.accessToken, 'ghs_inst2_app7003', 'the new app\'s key, not the cached one');
  });

  it('jury #522 G1: an owner the original app already serves gets its own app only with migrate, which moves it off the chosen list', async () => {
    assert.ok(record().orgs.includes('BeerCanLabs'));
    const refused = await start({ owner: 'BeerCanLabs', ownerType: 'org' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'owner_served_by_original_app');
    nextApp = { id: 7200, slug: 'flow-bcl-own', webhook_secret: 'example-migrate-webhook-secret-000000', owner: { login: 'BeerCanLabs', type: 'Organization' } }; // secret-scan:allow
    const s = await start({ owner: 'BeerCanLabs', ownerType: 'org', migrate: true });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal((await cb(s.body.state, 'migrate')).status, 200);
    assert.equal(record().orgs.some((o: string) => o.toLowerCase() === 'beercanlabs'), false, 'moved off the original app');
    assert.equal(record().owners.beercanlabs.type, 'org');
    assert.equal((await token('BeerCanLabs')).body.accessToken, 'ghs_inst1_app7200', 'now minted from its own app');
  });

  const write = (rec: unknown) => writeFileSync(join(dir, 'github-apps', 'flow.json'), JSON.stringify(rec));
  const noOrgToken = () => post('/api/v1/gatekeeper-egress/github-app/token', EGRESS, { runId, agentId: 'flow' });

  it('#523 R1: migrating the last original-app org records it as the default, so a call with no org is not ambiguous', async () => {
    const saved = record();
    try {
      // Two owner apps already, and the original app serves only BeerCanLabs: migrating it leaves no original-app org.
      write({ orgs: ['BeerCanLabs'], owners: { getdraft: { type: 'org' }, dsackr: { type: 'user' } } });
      nextApp = { id: 7300, slug: 'flow-bcl-own-2', webhook_secret: 'example-default-webhook-secret-00000', owner: { login: 'BeerCanLabs', type: 'Organization' } }; // secret-scan:allow
      const s = await start({ owner: 'BeerCanLabs', ownerType: 'org', migrate: true, replace: true });
      assert.equal(s.status, 200, JSON.stringify(s.body));
      assert.equal((await cb(s.body.state, 'default-owner')).status, 200);
      assert.deepEqual(record().orgs, []);
      assert.equal(record().defaultOwner, 'beercanlabs', 'the migrated owner is recorded as the default');
      const r = await noOrgToken();
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.org, 'beercanlabs');
      assert.equal(r.body.accessToken, 'ghs_inst1_app7300', 'minted from the migrated owner\'s own app');
      assert.equal((await token('getdraft')).status, 200, 'an explicit owner is unaffected');
    } finally {
      write(saved);
    }
  });

  it('#523 R1: without a recorded default, three owner apps and no original-app org are still ambiguous; a default owner without an app is ignored', async () => {
    const saved = record();
    try {
      const owners = { getdraft: { type: 'org' }, dsackr: { type: 'user' }, beercanlabs: { type: 'org' } };
      write({ orgs: [], owners });
      assert.equal((await noOrgToken()).body.error, 'org_ambiguous');
      write({ orgs: [], owners, defaultOwner: 'gone-owner' });
      assert.equal((await noOrgToken()).body.error, 'org_ambiguous', 'a default that has no app of its own is not used');
      write({ orgs: [], owners, defaultOwner: 'GetDraft' });
      assert.equal((await noOrgToken()).body.org, 'getdraft', 'a configured default owner is used (case-insensitive)');
      // An original-app org still wins over the recorded default: the default only fills in when none is left.
      write({ orgs: ['BeerCanLabs'], owners: { getdraft: { type: 'org' } }, defaultOwner: 'getdraft' });
      assert.equal((await noOrgToken()).body.org, 'BeerCanLabs');
    } finally {
      write(saved);
    }
  });

  it('#523 R1: a migrate that leaves another original-app org records no default', async () => {
    const saved = record();
    try {
      write({ orgs: ['BeerCanLabs', 'other-org'], owners: { getdraft: { type: 'org' } } });
      nextApp = { id: 7301, slug: 'flow-bcl-own-3', webhook_secret: 'example-nodefault-webhook-secret-0000', owner: { login: 'BeerCanLabs', type: 'Organization' } }; // secret-scan:allow
      const s = await start({ owner: 'BeerCanLabs', ownerType: 'org', migrate: true, replace: true });
      assert.equal((await cb(s.body.state, 'no-default')).status, 200);
      assert.deepEqual(record().orgs, ['other-org']);
      assert.equal(record().defaultOwner, undefined);
    } finally {
      write(saved);
    }
  });

  it('#523 R2: one event arriving through both apps of a migrated owner starts exactly one run; the original app\'s delivery is ledgered as a duplicate', async () => {
    const saved = record();
    try {
      write({ orgs: [], owners: { getdraft: { type: 'org' } } });
      const ledgerBefore = (state.ledger as MemoryLedger).query().filter((e: any) => e.action === 'WEBHOOK_DUPLICATE').length;
      const viaOwner = await hook('issues', '66666666-aaaa-bbbb-cccc-000000000001', labeled('dale', 21), OWNER_SECRET);
      assert.equal(viaOwner.status, 202, JSON.stringify(viaOwner.body));
      assert.ok(viaOwner.body.runId, 'the owner app\'s delivery starts the run');
      const viaLegacy = await hook('issues', '66666666-aaaa-bbbb-cccc-000000000002', labeled('dale', 21), LEGACY_SECRET);
      assert.equal(viaLegacy.status, 200);
      assert.equal(viaLegacy.body.duplicate, true);
      assert.equal(viaLegacy.body.ignored, true);
      assert.equal(viaLegacy.body.runId, undefined, 'no second run');
      const dups = (state.ledger as MemoryLedger).query().filter((e: any) => e.action === 'WEBHOOK_DUPLICATE');
      assert.equal(dups.length, ledgerBefore + 1);
      const last: any = dups[dups.length - 1];
      assert.equal(last.requestId, '66666666-aaaa-bbbb-cccc-000000000002');
      assert.equal(last.actor, 'webhook:flow');
      // The same holds whichever order the two deliveries arrive in, and for any event the original app sends.
      const first = await hook('issues', '66666666-aaaa-bbbb-cccc-000000000003', labeled('dale', 22), LEGACY_SECRET);
      assert.equal(first.body.duplicate, true);
      assert.equal((await hook('issues', '66666666-aaaa-bbbb-cccc-000000000004', labeled('dale', 22), OWNER_SECRET)).status, 202);
    } finally {
      write(saved);
    }
  });

  it('#523 R2: the original app is still the one that counts for an owner with no app of its own, and when the payload names no repository', async () => {
    const saved = record();
    try {
      write({ orgs: ['unmigrated'], owners: { getdraft: { type: 'org' } } });
      const own = await hook('issues', '77777777-aaaa-bbbb-cccc-000000000001', labeled('dale', 31, 'unmigrated/repo'), LEGACY_SECRET);
      assert.equal(own.status, 202, 'no owner app for unmigrated: the original app\'s delivery wakes the agent as before');
      const noRepo = await hook('issues', '77777777-aaaa-bbbb-cccc-000000000002', { action: 'labeled', sender: { login: 'dale' } }, LEGACY_SECRET);
      assert.equal(noRepo.body.duplicate, undefined, 'an event with no repository is not a superseded delivery');
      assert.equal(noRepo.body.reason, 'no repository');
    } finally {
      write(saved);
    }
  });

  it('#523: the overlap check runs again at the callback: an owner the original app serves is not stored without migrate', async () => {
    const saved = record();
    try {
      // Start while the owner is free, then the admin chooses it for the original app before GitHub redirects back.
      write({ orgs: [], owners: {} });
      nextApp = { id: 7400, slug: 'flow-late', webhook_secret: 'example-late-webhook-secret-0000000', owner: { login: 'late-owner', type: 'Organization' } }; // secret-scan:allow
      const s = await start({ owner: 'late-owner', ownerType: 'org' });
      assert.equal(s.status, 200, JSON.stringify(s.body));
      write({ orgs: ['late-owner'], owners: {} });
      const before = new Map(stored);
      const r = await cb(s.body.state, 'late');
      assert.equal(r.status, 409);
      assert.match(await r.text(), /Nothing was stored/);
      assert.deepEqual(new Map(stored), before, 'no secret written');
      assert.equal(record().owners['late-owner'], undefined, 'no owner recorded');
      assert.ok((state.ledger as MemoryLedger).query().some((e: any) => e.action === 'GITHUB_APP_OVERLAP_REFUSED'), 'the refusal is ledgered');
      // With migrate it is allowed, as at the start.
      const m = await start({ owner: 'late-owner', ownerType: 'org', migrate: true });
      assert.equal((await cb(m.body.state, 'late-migrate')).status, 200);
      assert.equal(record().owners['late-owner'].type, 'org');
    } finally {
      write(saved);
    }
  });
});

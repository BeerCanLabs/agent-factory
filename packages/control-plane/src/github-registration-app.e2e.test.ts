// GAP-579: the registration app is made from a manifest, belongs to the organization and to no agent, and the factory keeps
// its client only. Real control plane over HTTP, with a stand-in for GitHub's conversion call.
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { SystemsStore } from './systems.js';

const FACTORY = 'https://factory.example';
const PAGE = `${FACTORY}/fleet/ui/setup/registration-app/callback`;
const CLIENT_NAME = 'shared/github-sign-in/oauth-client';
const PEM = ['-----BEGIN RSA', 'PRIVATE KEY-----\nREGISTRATION-KEY\n-----END RSA', 'PRIVATE KEY-----'].join(' '); // fake fixture
const PERMISSIONS = { administration: 'write', contents: 'read', metadata: 'read', installation_repositories: 'write' };
const made = (over: object = {}) => ({
  id: 77, slug: 'registration-app', client_id: 'Iv1.reg', client_secret: 'cs-of-the-registration-app', pem: PEM, webhook_secret: 'whsec-registration', // secret-scan:allow (test fixture)
  owner: { login: 'Acme', type: 'Organization' }, permissions: PERMISSIONS, events: [], ...over,
});
const SYSTEM = {
  id: 'github-sign-in', name: 'GitHub sign-in of a person', kind: 'http', upstream: 'https://github.com',
  oauth: { kind: 'oauth-user', authUrl: 'https://github.com/login/oauth/authorize', tokenUrl: 'https://github.com/login/oauth/access_token', forAddon: { name: 'fleet', agents: ['flo'] } },
};

describe('the registration app (GAP-579)', { concurrency: false }, () => {
  let cp: http.Server;
  let gh: http.Server;
  let port = 0;
  let state: FactoryState;
  let dir = '';
  let answer: { status: number; body: unknown } = { status: 201, body: made() };
  let conversions: string[] = [];
  let failPut = false;
  const stored = new Map<string, string>();
  const logged: string[] = [];
  const answers: string[] = [];
  const real = { log: console.log, warn: console.warn, error: console.error };

  before(async () => {
    for (const k of Object.keys(real) as Array<keyof typeof real>) console[k] = (...a: unknown[]) => void logged.push(a.map(String).join(' '));
    dir = mkdtempSync(join(tmpdir(), 'gh-registration-'));
    gh = http.createServer((req, res) => {
      conversions.push(`${req.method} ${req.url}`);
      res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body));
    });
    await new Promise<void>((r) => gh.listen(0, '127.0.0.1', r));
    const ledger = new FileLedger(join(dir, 'ledger.jsonl'));
    state = {
      registryDir: join(dir, 'registry'),
      agents: new Map(),
      ledger,
      auth: bearerAuth([{ name: 'admin', token: 'admin-token', roles: ['admin'] }, { name: 'admin2', token: 'admin2-token', roles: ['admin'] }, { name: 'op', token: 'op-token', roles: ['operator'] }]),
      version: 'test',
      providers: [{ name: 'mem', get: async (n: string) => stored.get(n), put: async (n: string, v: string) => { if (failPut) throw new Error(`no: ${v}`); stored.set(n, v); } }],
      secretValues: new Set(),
      callbacks: { signingKey: 'registration-app-signing-key-0123456789', allowInsecure: true, attempts: 1, backoffMs: 0 }, // secret-scan:allow (test fixture)
      publicBaseUrl: FACTORY,
      consoleBaseUrl: FACTORY,
      githubApiBase: `http://127.0.0.1:${(gh.address() as any).port}`,
      githubWebBase: 'https://github.example',
      systems: await SystemsStore.open(join(dir, 'systems'), ledger),
    } as unknown as FactoryState;
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as any).port;
  });
  after(() => { Object.assign(console, real); cp.close(); gh.close(); rmSync(dir, { recursive: true, force: true }); });
  beforeEach(() => {
    stored.clear();
    state.secretCache?.clear();
    rmSync(join(dir, 'registry'), { recursive: true, force: true });
    answer = { status: 201, body: made() };
    conversions = [];
    failPut = false;
  });

  async function api(method: string, path: string, body?: unknown, token = 'admin-token') {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/keymaster/${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    answers.push(text);
    return { status: res.status, body: JSON.parse(text) as any };
  }
  const status = () => api('GET', 'github-registration-app');
  const start = (over: object = {}, token?: string) => api('POST', 'github-registration-app/start', { org: 'acme', redirectUri: PAGE, ...over }, token);
  const convert = (state0: unknown, code = 'code1', token?: string) => api('POST', 'github-registration-app/conversions', { code, state: state0 }, token);
  const create = async (over: object = {}) => convert((await start(over)).body.state);
  const READY = { configured: true, slug: 'registration-app', org: 'Acme', installUrl: 'https://github.example/apps/registration-app/installations/new' };

  it('needs the approved system first, because its client is kept with it', async () => {
    assert.deepEqual((await status()).body, { configured: false });
    assert.deepEqual([(await start()).status, (await start()).body.error], [409, 'sign_in_system_missing']);
    await state.systems!.importRoutes([SYSTEM] as never, 'migration:test');
  });

  it('is for admins only; whoever may see the factory\'s credentials by name sees whether it is there', async () => {
    assert.equal((await api('GET', 'github-registration-app', undefined, 'op-token')).status, 200);
    for (const r of [await start({}, 'op-token'), await convert('x', 'code1', 'op-token')]) assert.equal(r.status, 403);
    for (const r of [await start({}, 'nobody'), await convert('x', 'code1', 'nobody')]) assert.equal(r.status, 401);
  });

  it('asks GitHub for an app of the organization with exactly its permissions and no webhook', async () => {
    const { status: code, body } = await start();
    assert.equal(code, 200);
    assert.equal(body.action, `https://github.example/organizations/acme/settings/apps/new?state=${encodeURIComponent(body.state)}`);
    const { name, description, ...rest } = body.manifest;
    assert.match(name, /^Registration \(factory\) [0-9a-f]{4}$/);
    assert.equal(typeof description, 'string');
    assert.deepEqual(rest, { url: FACTORY, redirect_url: PAGE, callback_urls: [`${FACTORY}/fleet/ui/setup/github-repo/callback`], request_oauth_on_install: false, default_permissions: PERMISSIONS, default_events: [] });
    assert.equal((await start({ name: 'Acme products' })).body.manifest.name, 'Acme products');
  });

  it('refuses a bad request', async () => {
    for (const [over, error] of [
      [{ org: 'a/b' }, 'invalid_org'], [{ org: undefined }, 'invalid_org'], [{ name: 'x'.repeat(35) }, 'invalid_name'],
      ...[undefined, 'https://evil.example/fleet/ui/x', `${FACTORY}/other/ui/x`, `${FACTORY}/fleet/x`, `${FACTORY}/fleet/ui/../../x`, `${FACTORY}/fleet/ui/%2e%2e/x`, `${PAGE}?a=1`, `${PAGE}#a`].map((redirectUri) => [{ redirectUri }, 'invalid_redirect_uri']),
    ] as Array<[object, string]>) {
      const r = await start(over);
      assert.deepEqual([r.status, r.body.error], [400, error], JSON.stringify(over));
    }
  });

  it('stores the client id and secret only: the private key is nowhere', async () => {
    const r = await create();
    assert.deepEqual([r.status, r.body], [200, { ...READY, missingPermissions: [] }]);
    assert.deepEqual(conversions, ['POST /app-manifests/code1/conversions']);
    assert.deepEqual([...stored], [[CLIENT_NAME, JSON.stringify({ client_id: 'Iv1.reg', client_secret: 'cs-of-the-registration-app' })]]); // secret-scan:allow (test fixture)
    assert.deepEqual((await status()).body, READY);
    const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
    const all = [...files(dir).map((f) => readFileSync(f, 'utf8')), ...logged, ...answers, ...stored.values(), ...state.secretValues].join('\n');
    for (const v of ['REGISTRATION-KEY', 'whsec-registration']) assert.equal(all.includes(v), false);
    assert.equal([...files(dir).map((f) => readFileSync(f, 'utf8')), ...logged, ...answers].join('\n').includes('cs-of-the-registration-app'), false);
    const rows = state.ledger.query({}).filter((e) => String(e.action).startsWith('GITHUB_REGISTRATION_APP_CREATED'));
    assert.deepEqual(rows.map((e) => [e.agentId, e.actor]), [['platform', 'token:admin']]);
  });

  it('one that is there is replaced only when asked', async () => {
    await create();
    const r = await start();
    assert.deepEqual([r.status, r.body.error, r.body.installUrl], [409, 'registration_app_exists', READY.installUrl]);
    answer.body = made({ id: 78, slug: 'registration-two', client_id: 'Iv1.two' });
    assert.equal((await create({ replace: true })).status, 200);
    assert.deepEqual([(await status()).body.slug, JSON.parse(stored.get(CLIENT_NAME)!).client_id], ['registration-two', 'Iv1.two']);
  });

  it('one created after another start is not replaced, unless that start said so', async () => {
    const [plain, second, asked] = [(await start()).body.state, (await start()).body.state, (await start({ replace: true })).body.state];
    await create();
    conversions = [];
    answer.body = made({ id: 78, slug: 'registration-two', client_id: 'Iv1.two' });
    const no = await convert(plain);
    assert.deepEqual([no.status, no.body.error, no.body.slug, conversions], [409, 'registration_app_exists', 'registration-app', []]);
    assert.deepEqual((await status()).body, READY);
    assert.equal((await convert(asked)).status, 200);
    assert.equal((await status()).body.slug, 'registration-two');
    // Two at once: one is stored and the other is told.
    stored.clear();
    state.secretCache?.clear();
    assert.deepEqual((await Promise.all([convert(plain), convert(second)])).map((r) => r.status).sort(), [200, 409]);
  });

  it('is not configured when the stored client is another app\'s', async () => {
    await create();
    assert.equal((await api('POST', 'providers/github-sign-in/client', { client_id: 'Iv1.flo', client_secret: 'cs-of-an-agent-app' })).status, 200);
    assert.deepEqual((await status()).body, { configured: false });
    await api('POST', 'providers/github-sign-in/client', { client_id: 'Iv1.reg', client_secret: 'a-new-secret-of-the-app' }); // secret-scan:allow (test fixture)
    assert.deepEqual((await status()).body, READY);
  });

  it('the state works once, for the admin who started it, and no other state passes for it', async () => {
    const s = (await start()).body.state;
    for (const r of [await convert(s, 'code1', 'admin2-token'), await convert('forged.sig'), await convert(undefined)]) assert.deepEqual([r.status, r.body.error], [400, 'state_invalid']);
    assert.equal((await convert(s, 'not a code')).body.error, 'bad_input');
    assert.deepEqual([conversions, stored.size], [[], 0]);
    // An agent's setup does not take it, so its key can never be stored as an agent's.
    assert.equal((await api('POST', 'github-app/conversions', { code: 'code1', state: s })).status, 400);
    assert.deepEqual((await Promise.all([convert(s), convert(s)])).map((r) => r.status).sort(), [200, 400]);
    assert.equal(conversions.length, 1);
  });

  it('refuses an app of another owner, or one that may do more, and stores nothing', async () => {
    for (const [over, error] of [
      [{ owner: { login: 'other', type: 'Organization' } }, 'owner_mismatch'], [{ owner: { login: 'acme', type: 'User' } }, 'owner_mismatch'],
      [{ permissions: { ...PERMISSIONS, contents: 'write' } }, 'too_many_permissions'], [{ permissions: { ...PERMISSIONS, secrets: 'read' } }, 'too_many_permissions'], [{ events: ['push'] }, 'too_many_permissions'],
    ] as const) {
      answer.body = made(over);
      const r = await create();
      assert.deepEqual([r.status, r.body.error, stored.size], [409, error, 0]);
    }
    for (const body of [made({ client_secret: undefined }), made({ permissions: undefined }), made({ slug: '../x' }), []]) {
      answer.body = body;
      assert.deepEqual([(await create()).status, stored.size], [502, 0]);
    }
    answer = { status: 404, body: {} };
    assert.equal((await create()).status, 502);
    assert.deepEqual((await status()).body, { configured: false });
  });

  it('says which permission GitHub left out of the app', async () => {
    const { installation_repositories: _, ...known } = PERMISSIONS;
    answer.body = made({ permissions: known });
    assert.deepEqual((await create()).body.missingPermissions, ['installation_repositories']);
  });

  it('says so when it cannot store the client, without the secret in the log, and stops at a damaged record', async () => {
    const s = (await start()).body.state;
    failPut = true;
    const r = await convert(s);
    assert.deepEqual([r.status, r.body.error], [502, 'write_failed']);
    assert.equal(logged.join('\n').includes('cs-of-the-registration-app'), false);
    failPut = false;
    assert.deepEqual((await status()).body, { configured: false });
    const again = (await start()).body.state;
    await create();
    const file = join(dir, 'registry', 'github-apps', '_registration.json');
    assert.ok(existsSync(file));
    writeFileSync(file, '{}');
    conversions = [];
    assert.equal((await convert(again)).status, 503);
    assert.deepEqual(conversions, [], 'the code was not used');
  });
});

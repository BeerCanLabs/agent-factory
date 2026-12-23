// GAP-432 (#1366): link an agent to a GitHub App that already exists. GitHub confirms the key before anything is
// stored; the key is never returned, logged or ledgered.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { githubAppSecretNames } from './github-app-names.js';
import { readAppRecord } from './github-app-owners.js';
import { redactGithubText, thrownCause } from './github-app-install.js';
import { CONTROL_PLANE_ROUTES, getMcpSchemaCatalog, getOpenApiDocument } from './route-registry.js';

const ADMIN = 'admin-token';
const VIEWER = 'viewer-token';
const APP_ID = 4242;
const OTHER_ID = 5555; // GitHub answers for this iss with a different app id
const FORBIDDEN_ID = 7777; // GAP-434: GitHub answers 403 for this iss, as an org IP allow list does
const FORBIDDEN_MESSAGE = 'Although you appear to have the correct authorization credentials, the `Acme-Org` organization has an IP allow list enabled.';
const pair = () => generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const RIGHT = pair(); // the key GitHub holds for the app
const WRONG = pair(); // a valid RSA key that is not the app's
const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'github-app-link.ts'), 'utf8');
/** A distinctive line from the middle of the key: if it appears anywhere, the key leaked. */
const keyFragment = RIGHT.privateKey.split('\n')[5]!;

describe('GitHub App link (GAP-432)', { concurrency: false }, () => {
  let cp: http.Server;
  let gh: http.Server;
  let port = 0;
  let state: FactoryState;
  const stored = new Map<string, string>();
  const jwts: Array<{ iat: number; exp: number; iss: string; at: number }> = [];
  let appCalls = 0;
  const tokensSeen: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'gh-app-link-'));
  const agents = ['castle', 'ivy', 'mallory', 'nolan', 'otto', 'pia', 'quinn', 'ruth', 'sid'];

  before(async () => {
    gh = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/app') {
        appCalls++;
        const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
        const [h, p, sig] = token.split('.');
        const ok = Boolean(h && p && sig) && createVerify('RSA-SHA256').update(`${h}.${p}`).verify(RIGHT.publicKey, Buffer.from(sig!, 'base64url'));
        if (!ok) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"message":"A JSON web token could not be decoded"}'); }
        const claims = JSON.parse(Buffer.from(p!, 'base64url').toString()) as { iat: number; exp: number; iss: string };
        jwts.push({ ...claims, at: Math.floor(Date.now() / 1000) });
        tokensSeen.push(token);
        if (claims.iss === String(FORBIDDEN_ID)) { res.writeHead(403, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ message: FORBIDDEN_MESSAGE, documentation_url: 'https://docs.github.example/rest' })); }
        const id = claims.iss === String(OTHER_ID) ? 9999 : APP_ID;
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id, slug: 'legacy-archie', owner: { login: 'Acme-Org', type: 'Organization' }, permissions: { contents: 'write' } }));
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => gh.listen(0, '127.0.0.1', r));
    state = {
      registryDir: dir,
      agents: new Map(agents.map((id) => [id, { id, name: id, state: 'IDLE', roles: [], requires: [] } as any])),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }, { name: 'viewer', token: VIEWER, roles: ['viewer'] }]),
      version: '0.1.0',
      providers: [{ name: 'mem', async get(n: string) { return stored.get(n); }, async put(n: string, v: string) { stored.set(n, v); } }],
      secretValues: new Set(),
      callbacks: { signingKey: 'github-app-link-signing-key-0123456789', allowInsecure: true, attempts: 1, backoffMs: 0 },
      publicBaseUrl: 'https://factory.example.com',
      githubApiBase: `http://127.0.0.1:${(gh.address() as any).port}`,
      githubWebBase: 'https://github.example',
    } as unknown as FactoryState;
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as any).port;
  });
  after(() => { cp.close(); gh.close(); rmSync(dir, { recursive: true, force: true }); });

  const link = async (agent: string, body: unknown, token = ADMIN) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/v1/keymaster/agents/${agent}/github-app/link`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, text, body: JSON.parse(text) as any };
  };
  const ledgerText = () => JSON.stringify((state.ledger as any).events);
  const ledgerRows = (action: string) => ((state.ledger as any).events as any[]).filter((e) => e.action === action);
  const storedFor = (agent: string, owner?: string) => {
    const n = githubAppSecretNames(agent, owner);
    return { id: stored.get(n.id), slug: stored.get(n.slug), key: stored.get(n.privateKey), hook: stored.get(n.webhookSecret) };
  };

  it('stores a correct key as the manifest conversion does, and never returns or ledgers it', async () => {
    const r = await link('castle', { appId: String(APP_ID), privateKey: RIGHT.privateKey, slug: 'legacy-archie' });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body, { appId: APP_ID, slug: 'legacy-archie', installUrl: 'https://github.example/apps/legacy-archie/installations/new' });
    assert.ok(!r.text.includes(keyFragment), 'the key is not in the response');
    assert.ok(!r.text.includes('PRIVATE KEY'), 'no PEM in the response');
    const s = storedFor('castle');
    assert.equal(s.id, String(APP_ID));
    assert.equal(s.slug, 'legacy-archie');
    assert.equal(s.key, RIGHT.privateKey);
    assert.equal(s.hook, undefined, 'an existing app\'s webhook secret is unknown, so none is stored');
    assert.ok(state.secretValues.has(RIGHT.privateKey), 'the key is redacted (S1 backstop)');
    const rows = ledgerRows('GITHUB_APP_LINKED').filter((e) => e.agentId === 'castle');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor, 'token:admin');
    assert.ok(!ledgerText().includes(keyFragment), 'the key is not in the ledger');
    // The app JWT: RS256, iss the app id, iat now-60, exp now+540.
    const j = jwts.at(-1)!;
    assert.equal(j.iss, String(APP_ID));
    assert.ok(Math.abs(j.iat - (j.at - 60)) <= 2, `iat ${j.iat} vs now-60`);
    assert.ok(Math.abs(j.exp - (j.at + 540)) <= 2, `exp ${j.exp} vs now+540`);
  });

  it('accepts appId as a JSON number', async () => {
    const r = await link('ivy', { appId: APP_ID, privateKey: RIGHT.privateKey });
    assert.equal(r.status, 200, r.text);
    assert.equal(storedFor('ivy').id, String(APP_ID));
  });

  it('refuses a key GitHub answers for a different app id, and stores nothing', async () => {
    const r = await link('mallory', { appId: OTHER_ID, privateKey: RIGHT.privateKey });
    assert.equal(r.status, 400, r.text);
    assert.equal(r.body.error, 'app_id_mismatch');
    assert.deepEqual(storedFor('mallory'), { id: undefined, slug: undefined, key: undefined, hook: undefined });
  });

  it('a GitHub 401 is app_key_mismatch with a plain message, and stores nothing', async () => {
    const r = await link('mallory', { appId: APP_ID, privateKey: WRONG.privateKey });
    assert.equal(r.status, 400, r.text);
    assert.equal(r.body.error, 'app_key_mismatch');
    assert.match(r.body.message, /did not accept this key/);
    assert.ok(!r.text.includes(WRONG.privateKey.split('\n')[5]!));
    assert.equal(storedFor('mallory').key, undefined);
    assert.ok(!ledgerText().includes(WRONG.privateKey.split('\n')[5]!), 'a refused key is not ledgered either');
  });

  it('refuses a bad PEM (and a key that is not RSA) with 400 without calling GitHub', async () => {
    const before = appCalls;
    for (const privateKey of ['not a key', `-----BEGIN RSA ${'PRIVATE'} KEY-----\nAAAA\n-----END RSA ${'PRIVATE'} KEY-----`, generateKeyPairSync('ec', { namedCurve: 'P-256', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey, 42]) {
      const r = await link('nolan', { appId: APP_ID, privateKey });
      assert.equal(r.status, 400, r.text);
      assert.equal(r.body.error, 'invalid_private_key');
      assert.ok(!r.text.includes('AAAA'), 'the bad key is not echoed');
    }
    assert.equal(appCalls, before, 'GitHub is not called');
    assert.equal(storedFor('nolan').key, undefined);
  });

  it('refuses a bad appId, a malformed body without echoing it, and a slug that is not the app\'s', async () => {
    for (const appId of ['12a', '', '0', -1, 1.5]) assert.equal((await link('nolan', { appId, privateKey: RIGHT.privateKey })).body.error, 'invalid_app_id');
    const broken = await link('nolan', `{"appId": 1, "privateKey": "${keyFragment}`);
    assert.equal(broken.status, 400);
    assert.equal(broken.body.error, 'invalid_body');
    assert.ok(!broken.text.includes(keyFragment), 'a parse error never quotes the body');
    const r = await link('nolan', { appId: APP_ID, privateKey: RIGHT.privateKey, slug: 'someone-else' });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'app_slug_mismatch');
    assert.equal(storedFor('nolan').key, undefined);
  });

  it('an app already stored gives 409 github_app_exists without replace, and replace links the new one', async () => {
    stored.set(githubAppSecretNames('otto').slug, 'old-app');
    stored.set(githubAppSecretNames('otto').id, '1');
    const r = await link('otto', { appId: APP_ID, privateKey: RIGHT.privateKey });
    assert.equal(r.status, 409, r.text);
    assert.equal(r.body.error, 'github_app_exists');
    assert.equal(r.body.slug, 'old-app');
    assert.equal(storedFor('otto').id, '1', 'the stored app is unchanged');
    const again = await link('otto', { appId: APP_ID, privateKey: RIGHT.privateKey, replace: true });
    assert.equal(again.status, 200, again.text);
    assert.equal(storedFor('otto').slug, 'legacy-archie');
    assert.equal(ledgerRows('GITHUB_APP_LINKED').filter((e) => e.agentId === 'otto').length, 1);
  });

  it('someone without credentials.agent.set gets 403 and nothing is stored', async () => {
    const before = appCalls;
    const r = await link('pia', { appId: APP_ID, privateKey: RIGHT.privateKey }, VIEWER);
    assert.equal(r.status, 403);
    assert.equal(appCalls, before);
    assert.equal(storedFor('pia').key, undefined);
  });

  it('records orgs the way the installations route does', async () => {
    const r = await link('quinn', { appId: APP_ID, privateKey: RIGHT.privateKey, orgs: ['acme-org', 'second-org', 'acme-org'] });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(readAppRecord(state, 'quinn').orgs, ['acme-org', 'second-org']);
    const chosen = ledgerRows('GITHUB_APP_ORGS_CHOSEN').filter((e) => e.agentId === 'quinn');
    assert.equal(chosen.length, 1);
    assert.equal(chosen[0].actor, 'token:admin');
    assert.equal((await link('quinn', { appId: APP_ID, privateKey: RIGHT.privateKey, orgs: ['no/slash'], replace: true })).body.error, 'orgs_invalid');
  });

  it('links an owner\'s own app when GitHub says the app belongs to that owner, and refuses another owner', async () => {
    const wrong = await link('ruth', { appId: APP_ID, privateKey: RIGHT.privateKey, owner: 'someone-else' });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error, 'app_owner_mismatch');
    assert.equal(storedFor('ruth', 'someone-else').key, undefined);
    const user = await link('ruth', { appId: APP_ID, privateKey: RIGHT.privateKey, owner: 'acme-org', ownerType: 'user' });
    assert.equal(user.body.error, 'app_owner_mismatch', 'the account type must match too');
    const r = await link('ruth', { appId: APP_ID, privateKey: RIGHT.privateKey, owner: 'Acme-Org' });
    assert.equal(r.status, 200, r.text);
    assert.equal(storedFor('ruth', 'acme-org').key, RIGHT.privateKey);
    assert.equal(storedFor('ruth').key, undefined, 'the original app is untouched');
    assert.equal(readAppRecord(state, 'ruth').owners['acme-org']?.type, 'org');
    assert.equal((await link('ruth', { appId: APP_ID, privateKey: RIGHT.privateKey, owner: 'acme-org', orgs: ['x'] })).body.error, 'orgs_with_owner');
  });

  it('an unknown agent is 404', async () => {
    assert.equal((await link('nobody', { appId: APP_ID, privateKey: RIGHT.privateKey })).status, 404);
  });

  it('the key never reaches a log line', async () => {
    const lines: string[] = [];
    const orig = { log: console.log, error: console.error, warn: console.warn };
    for (const k of ['log', 'error', 'warn'] as const) console[k] = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
    try {
      await link('sid', { appId: APP_ID, privateKey: RIGHT.privateKey });
      await link('sid', { appId: APP_ID, privateKey: WRONG.privateKey, replace: true });
    } finally {
      Object.assign(console, orig);
    }
    assert.ok(!lines.join('\n').includes(keyFragment));
  });

  it('a GitHub 403 is a 502 that carries GitHub\'s status, message and a hint, and the log line has neither the key nor the JWT (GAP-434)', async () => {
    const lines: string[] = [];
    const orig = { log: console.log, error: console.error, warn: console.warn };
    for (const k of ['log', 'error', 'warn'] as const) console[k] = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
    const seen = tokensSeen.length;
    let r: Awaited<ReturnType<typeof link>>;
    try {
      r = await link('pia', { appId: FORBIDDEN_ID, privateKey: RIGHT.privateKey });
    } finally {
      Object.assign(console, orig);
    }
    assert.equal(r.status, 502, r.text);
    assert.equal(r.body.error, 'github_unavailable');
    assert.equal(r.body.githubStatus, 403);
    assert.equal(r.body.githubMessage, FORBIDDEN_MESSAGE);
    assert.match(r.body.message, /answered 403/);
    assert.match(r.body.hint, /IP allow list/);
    assert.equal(storedFor('pia').key, undefined, 'nothing is stored');
    const jwt = tokensSeen.slice(seen).at(-1);
    assert.ok(jwt, 'GitHub was asked with an app JWT');
    const line = lines.find((l) => l.startsWith('[keymaster] github-app link: GitHub GET /app answered 403'));
    assert.ok(line, `one log line with the cause: ${lines.join(' | ')}`);
    assert.ok(line.includes(FORBIDDEN_MESSAGE), 'GitHub\'s short message is logged');
    const all = lines.join('\n') + r.text;
    assert.ok(!all.includes(keyFragment), 'the key is in neither the log nor the answer');
    assert.ok(!all.includes(jwt), 'the JWT is in neither the log nor the answer');
    assert.ok(!all.includes(jwt.split('.')[2]!), 'nor its signature');
    assert.ok(!/Bearer/.test(all), 'nor the authorization header');
  });

  it('GitHub text is redacted and a thrown error is described by its class and code only (GAP-434)', () => {
    const jwt = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from('{"iss":"1"}').toString('base64url')}.c2lnbmF0dXJl`;
    const pemHead = `-----BEGIN RSA ${'PRIVATE'} KEY-----`; // built at runtime, so no PEM header is in the source
    const fake = { secretValues: new Set(['stored-secret-value']) } as unknown as FactoryState;
    const out = redactGithubText(fake, `bad ${jwt} and stored-secret-value and ${pemHead}\nAAAA\nline\u0007end`, ['extra-key-text']);
    assert.ok(!out.includes(jwt) && !out.includes('c2lnbmF0dXJl'), out);
    assert.ok(!out.includes('stored-secret-value'), out);
    assert.ok(!out.includes('BEGIN') && !out.includes('AAAA'), out);
    assert.ok(!/[\u0000-\u001f]/.test(out), 'one line');
    assert.equal(redactGithubText(fake, 'quote extra-key-text', ['extra-key-text']), 'quote ***');
    const err = Object.assign(new TypeError(`fetch failed for ${keyFragment}`), { cause: Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }) });
    assert.equal(thrownCause(err), 'TypeError ECONNREFUSED');
    const timeout = new DOMException(`aborted ${jwt}`, 'TimeoutError');
    assert.equal(thrownCause(timeout), 'TimeoutError');
  });

  it('is registered with a body schema that declares every field the handler reads, in OpenAPI and not as an MCP tool', () => {
    const route = CONTROL_PLANE_ROUTES.find((r) => r.operationId === 'link_github_app');
    assert.ok(route, 'link_github_app is registered');
    assert.equal(route.method, 'POST');
    assert.equal(route.pattern, '/api/v1/keymaster/agents/:id/github-app/link');
    assert.equal(route.privilege, 'credentials.agent.set');
    assert.equal(route.mcpExposure, 'console-or-cli-only', 'a private key is never an MCP argument (K5.7)');
    const props = route.requestBodySchema?.properties ?? {};
    const read = new Set([...source.matchAll(/\bbody\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]));
    assert.ok(read.size >= 7);
    for (const f of read) assert.ok(f in props, `the schema declares ${f}`);
    for (const f of Object.keys(props)) assert.ok(read.has(f), `the handler reads ${f}`);
    assert.deepEqual([...(route.requestBodySchema?.required ?? [])].sort(), ['appId', 'privateKey']);
    const doc = getOpenApiDocument() as any;
    assert.ok(doc.paths['/api/v1/keymaster/agents/{id}/github-app/link']?.post, 'in OpenAPI');
    const catalog = JSON.stringify(getMcpSchemaCatalog());
    assert.ok(!catalog.includes('link_github_app'), 'not an MCP tool');
  });

});

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import { createGatekeeperEgress, type ControlClient, type RunContext } from './gatekeeper-egress.js';
import { defaultBranchIn, readPush, workspaceCall } from './workspace.js';

const tokens = new RunTokens('workspace-test-run-token-key-0123456789a');
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
const line = (s: string) => (s.length + 4).toString(16).padStart(4, '0') + s;
const OLD = '1'.repeat(40);
const NEW = '2'.repeat(40);
const ZERO = '0'.repeat(40);
const pushOf = (...refs: Array<[string, string?]>) => Buffer.from(refs.map(([ref, to = NEW], i) => line(`${OLD} ${to} ${ref}${i ? '' : '\0 report-status'}`)).join('') + '0000PACK');
const listing = (head: string) => `${line('# service=git-upload-pack\n')}0000${line(`${OLD} HEAD\0multi_ack symref=HEAD:refs/heads/${head} agent=git/2\n`)}${line(`${OLD} refs/heads/${head}\n`)}0000`;

describe('RT10: reading a workspace call', () => {
  const setting = { repositories: ['acme/app'] };
  const git = (method: string, rest: string) => workspaceCall(setting, 'git', 'github-git', method, rest);
  it('allows git on approved repositories only', () => {
    assert.deepEqual(git('GET', '/acme/app.git/info/refs?service=git-upload-pack'), { ok: true, repository: 'acme/app', push: false });
    assert.deepEqual(git('POST', '/Acme/App/git-receive-pack'), { ok: true, repository: 'Acme/App', push: true });
    assert.deepEqual(git('GET', '/acme/other.git/info/refs?service=git-upload-pack'), { ok: false, why: 'repository_not_approved' });
  });
  it('refuses every other path on a git route', () => {
    for (const [m, p] of [
      ['GET', '/acme/app/archive/main.zip'], ['GET', '/acme/app.git/HEAD'], ['POST', '/acme/app.git/info/refs?service=git-upload-pack'], ['GET', '/acme/app.git/info/refs?service=git-upload-pack&x=1'],
      ['GET', '/acme/other/../app.git/info/refs?service=git-upload-pack'], ['GET', '/acme%2Fapp.git/info/refs?service=git-upload-pack'], ['PUT', '/acme/app.git/git-receive-pack'], ['POST', '/acme/app.git/git-upload-pack?x=1'],
    ] as const) assert.deepEqual(git(m, p), { ok: false, why: 'not_a_git_path' }, `${m} ${p}`);
  });
  it('allows a pull request on an approved repository and leaves the rest of the API to the ordinary rules', () => {
    assert.equal(workspaceCall(setting, 'api', 'github', 'POST', '/repos/acme/app/pulls')?.ok, true);
    for (const [m, p] of [['POST', '/repos/acme/other/pulls'], ['POST', '/repos/acme/app/pulls/1/reviews'], ['PUT', '/repos/acme/app/pulls/1/merge'], ['GET', '/repos/acme/app/pulls']]) assert.equal(workspaceCall(setting, 'api', 'github', m, p), undefined);
    assert.equal(workspaceCall(undefined, 'git', 'github-git', 'GET', '/x'), undefined);
  });
  it('reads the branches of a push and refuses what is not a branch', () => {
    assert.deepEqual(readPush(pushOf(['refs/heads/a'], ['refs/heads/b/c']), undefined), { ok: true, branches: ['a', 'b/c'] });
    assert.deepEqual(readPush(Buffer.from('0000'), undefined), { ok: true, branches: [] });
    for (const [body, enc, why] of [
      [pushOf(['refs/tags/v1']), undefined, 'not_a_branch'], [pushOf(['refs/heads/a', ZERO]), undefined, 'branch_deletion'], [pushOf(['refs/heads/a']), 'gzip', 'encoded_push'],
      [Buffer.from(line('push-cert\0x') + '0000'), undefined, 'unreadable_push'], [Buffer.from('00ff'), undefined, 'unreadable_push'], [Buffer.alloc(0), undefined, 'unreadable_push'], [pushOf(['refs/heads/a']).subarray(0, 100), undefined, 'unreadable_push'],
    ] as const) assert.deepEqual(readPush(body as Buffer, enc), { ok: false, why });
  });
  it('reads the default branch, or nothing', () => {
    assert.equal(defaultBranchIn(listing('trunk')), 'trunk');
    assert.equal(defaultBranchIn(`${OLD} capabilities^{}\0agent=git`), undefined);
  });
});

describe('RT10: a workspace at the gatekeeper-egress', { concurrency: false }, () => {
  const rows: Array<Record<string, any>> = [];
  const seen: Array<{ method: string; url: string; auth?: string; factory?: string }> = [];
  let head: string | undefined = 'main';
  let ctx: RunContext;
  let token = '';
  let seq = 0;
  let upstream: http.Server;
  let gk: http.Server;
  let port = 0;
  const control: ControlClient = {
    async runContext(id) { return id === ctx.run.runId ? structuredClone(ctx) : null; },
    async requestApproval() { throw new Error('unused'); },
    async holdRequest() { return { approvalId: 'h', state: 'pending' }; },
    async consumeApproval() { return false; },
    async ledger(e) { rows.push(e); },
  };
  before(async () => {
    upstream = http.createServer((q, r) => {
      seen.push({ method: q.method!, url: q.url!, auth: q.headers.authorization, factory: q.headers['x-factory-run-token'] as string });
      q.resume();
      if (q.url!.includes('/info/refs?service=git-upload-pack')) return void (head ? r.end(listing(head)) : r.end('0000'));
      r.end('ok');
    });
    const u = `http://127.0.0.1:${await listen(upstream)}`;
    gk = createGatekeeperEgress({
      routes: [
        { id: 'github-git', kind: 'http', upstream: u, credential: { secret: 'GITHUB_TOKEN', header: 'authorization', format: 'x-access-token:{}', encoding: 'basic' } },
        { id: 'github', kind: 'http', upstream: u, credential: { secret: 'GITHUB_TOKEN', header: 'authorization', format: 'token {}' } },
      ] as never,
      prices: {}, runTokens: tokens, control, contextTtlMs: 0, enforceDeclaredActions: true, resolveHost: async () => [],
      providers: [{ name: 't', async get(n: string) { return n === 'GITHUB_TOKEN' ? 'real-github-key-1234' : undefined; } }] as never,
    });
    port = await listen(gk);
  });
  after(() => { for (const s of [gk, upstream]) { s.closeAllConnections(); s.close(); } });
  beforeEach(async () => {
    rows.length = seen.length = 0;
    head = 'main';
    ctx = { run: { runId: `r${++seq}`, agentId: 'coder', state: 'WORKING', live: true }, agentState: 'WORKING', policy: { routes: [], workspace: { repositories: ['acme/app'], packageSites: ['registry.npmjs.org'] } }, spend: { run: 0, day: 0, month: 0 }, grantedActions: [] };
    token = await tokens.mint({ runId: ctx.run.runId, agentId: 'coder' });
  });
  const send = (path: string, method = 'GET', body?: Buffer | string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, method, headers: { 'x-factory-run-token': token } }, (r) => {
        let text = '';
        r.on('data', (c) => (text += c));
        r.on('end', () => resolve({ status: r.statusCode ?? 0, text }));
      });
      req.on('error', reject);
      req.end(body);
    });
  const connect = (authority: string) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: authority, headers: { 'proxy-authorization': `Bearer ${token}` } });
      req.on('connect', (r, s) => { s.destroy(); resolve(r.statusCode ?? 0); });
      req.on('error', reject);
      req.end();
    });

  it('copies an approved repository with the factory credential, never the run token', async () => {
    assert.equal((await send('/github-git/acme/app.git/info/refs?service=git-upload-pack')).status, 200);
    assert.equal(seen[0].auth, `Basic ${Buffer.from('x-access-token:real-github-key-1234').toString('base64')}`);
    assert.equal(seen[0].factory, undefined);
  });
  it('refuses an unapproved repository before anything is sent, and records it', async () => {
    ctx.policy.routes = ['github-git'];
    const r = await send('/github-git/acme/other.git/info/refs?service=git-upload-pack');
    assert.equal(r.status, 403);
    assert.match(r.text, /repository_not_approved/);
    assert.equal(seen.length, 0);
    assert.ok(rows.some((x) => /REPOSITORY_NOT_APPROVED/.test(String(x.action))), JSON.stringify(rows));
  });
  it('sends a push of a branch and refuses one to the default branch', async () => {
    assert.equal((await send('/github-git/acme/app.git/git-receive-pack', 'POST', pushOf(['refs/heads/fix']))).status, 200);
    seen.length = 0;
    const r = await send('/github-git/acme/app.git/git-receive-pack', 'POST', pushOf(['refs/heads/fix'], ['refs/heads/main']));
    assert.equal(r.status, 403);
    assert.ok(!seen.some((s) => s.method === 'POST'));
  });
  it('refuses a push when the repository does not say what its default branch is', async () => {
    head = undefined;
    assert.equal((await send('/github-git/acme/app.git/git-receive-pack', 'POST', pushOf(['refs/heads/fix']))).status, 503);
    assert.ok(!seen.some((s) => s.method === 'POST'));
  });
  it('opens a pull request on an approved repository and nothing more on the API', async () => {
    assert.equal((await send('/github/repos/acme/app/pulls', 'POST', '{"title":"t","head":"fix","base":"main"}')).status, 200);
    assert.equal((await send('/github/repos/acme/other/pulls', 'POST', '{}')).status, 403);
    assert.equal((await send('/github/repos/acme/app/actions/secrets')).status, 403);
  });
  it('reaches no repository with an empty list, then only the one a product brings (AS7)', async () => {
    // Also for an agent that may use git in general.
    for (const routes of [[], ['github-git']]) {
      ctx.policy.routes = routes;
      const tryAll = async (repo: string) => [
        (await send(`/github-git/${repo}.git/info/refs?service=git-upload-pack`)).status,
        (await send(`/github-git/${repo}.git/git-upload-pack`, 'POST', '0000')).status,
        (await send(`/github-git/${repo}.git/info/refs?service=git-receive-pack`)).status,
        (await send(`/github-git/${repo}.git/git-receive-pack`, 'POST', pushOf(['refs/heads/fix']))).status,
        (await send(`/github/repos/${repo}/pulls`, 'POST', '{"title":"t","head":"fix","base":"main"}')).status,
        (await send(`/github/repos/${repo}/contents/README.md`)).status,
      ];
      ctx.policy.workspace = { repositories: [] };
      seen.length = 0;
      assert.deepEqual(await tryAll('acme/shop'), [403, 403, 403, 403, 403, 403]);
      assert.equal(seen.length, 0, 'nothing is sent, so no credential is used');
      ctx.policy.workspace = { repositories: ['acme/shop'] };
      assert.deepEqual(await tryAll('acme/shop'), [200, 200, 200, 200, 200, 403]);
      seen.length = 0;
      assert.deepEqual(await tryAll('acme/desk'), [403, 403, 403, 403, 403, 403]);
      assert.equal(seen.length, 0);
      assert.equal((await send('/github-git/acme/shop.git/git-receive-pack', 'POST', pushOf(['refs/heads/main']))).status, 403, 'never the default branch');
    }
  });
  it('opens a tunnel to no site that is not approved', async () => {
    assert.equal(await connect('evil.example.com:443'), 403);
    assert.equal(await connect('github.com:443'), 403);
    assert.equal(await connect('registry.npmjs.org:22'), 403);
    assert.equal(await connect('registry.npmjs.org:443'), 502, 'approved: it goes on to look the site up, which this test has none of');
  });
  it('gives a helper and an agent without a workspace nothing', async () => {
    ctx.helperOf = 'coder';
    assert.equal((await send('/github-git/acme/app.git/info/refs?service=git-upload-pack')).status, 403);
    ctx.helperOf = undefined;
    delete ctx.policy.workspace;
    assert.equal((await send('/github-git/acme/app.git/info/refs?service=git-upload-pack')).status, 403);
    assert.equal(seen.length, 0);
  });
});

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import { createGatekeeperEgress, type ControlClient, type RunContext } from './gatekeeper-egress.js';
import { LOG_TAIL_BYTES, MAX_ARTIFACT_BYTES } from './ci-jobs.js';

const tokens = new RunTokens('ci-jobs-test-run-token-key-0123456789abc');
const KEY = 'real-github-key-1234';
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
const START = '/github/repos/acme/app/actions/workflows/test.yml/dispatches';

describe('RT10: CI jobs at the gatekeeper-egress', { concurrency: false }, () => {
  const rows: Array<Record<string, any>> = [];
  const seen: Array<{ method: string; url: string; auth?: string; factory?: string; body: string }> = [];
  let location = '';
  let file: Buffer = Buffer.from('');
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
      let body = '';
      q.on('data', (c) => (body += c));
      q.on('end', () => {
        seen.push({ method: q.method!, url: q.url!, auth: q.headers.authorization, factory: q.headers['x-factory-run-token'] as string, body });
        if (/\/(logs|zip)$/.test(q.url!)) return void r.writeHead(302, { location }).end();
        if (q.url!.startsWith('/kept/')) return void r.writeHead(200, { 'content-type': 'text/plain' }).end(file);
        r.end('{"workflow_run_id":7}');
      });
    });
    const u = `http://127.0.0.1:${await listen(upstream)}`;
    gk = createGatekeeperEgress({
      routes: [{ id: 'github', kind: 'http', upstream: u, credential: { secret: 'GITHUB_TOKEN', header: 'authorization', format: 'Bearer {}' } }] as never,
      prices: {}, runTokens: tokens, control, contextTtlMs: 0, enforceDeclaredActions: true, resolveHost: async () => [{ address: '10.0.0.9', family: 4 }],
      providers: [{ name: 't', async get(n: string) { return n === 'GITHUB_TOKEN' ? KEY : undefined; } }] as never,
    });
    port = await listen(gk);
  });
  after(() => { for (const s of [gk, upstream]) { s.closeAllConnections(); s.close(); } });
  beforeEach(async () => {
    rows.length = seen.length = 0;
    location = '/kept/1';
    file = Buffer.from('step one\nstep two\n');
    const action = (method: string, path: string) => ({ route: 'github', method, path, hold: false });
    ctx = {
      run: { runId: `r${++seq}`, agentId: 'coder', state: 'WORKING', live: true }, agentState: 'WORKING', spend: { run: 0, day: 0, month: 0 },
      policy: { routes: ['github'], ciJobs: [{ repository: 'acme/app', workflow: 'test.yml', ref: 'main' }] },
      grantedActions: [action('POST', '/**'), action('PUT', '/**'), action('GET', '/**')],
    } as RunContext;
    token = await tokens.mint({ runId: ctx.run.runId, agentId: 'coder' });
  });
  const send = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: Buffer; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, method, headers: { 'x-factory-run-token': token, ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, (r) => {
        const parts: Buffer[] = [];
        r.on('data', (c) => parts.push(c));
        r.on('end', () => resolve({ status: r.statusCode ?? 0, body: Buffer.concat(parts), headers: r.headers }));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    });
  const error = (r: { body: Buffer }) => JSON.parse(r.body.toString()).error;

  it('starts an approved job, asks GitHub to name its run, and records it', async () => {
    const r = await send(START, 'POST', { ref: 'main', inputs: { branch: 'agent/x' } });
    assert.equal(r.status, 200, r.body.toString());
    assert.deepEqual(JSON.parse(seen[0].body), { ref: 'main', inputs: { branch: 'agent/x' }, return_run_details: true });
    assert.equal(seen[0].auth, `Bearer ${KEY}`);
    assert.equal(seen[0].factory, undefined);
    assert.ok(rows.some((x) => x.action === 'CI_JOB_STARTED' && x.repository === 'acme/app' && x.workflow === 'test.yml' && x.ref === 'main'), JSON.stringify(rows));
  });
  it('refuses a job that is not approved, before anything is sent', async () => {
    for (const [path, ref] of [[START, 'dev'], [START.replace('test.yml', 'deploy.yml'), 'main'], [START.replace('acme/app', 'acme/other'), 'main'], [START.replace('test.yml', '123'), 'main']]) {
      const r = await send(path, 'POST', { ref });
      assert.equal(r.status, 403, path);
      assert.equal(error(r), 'ci_job_not_approved');
    }
    delete ctx.policy.ciJobs;
    assert.equal(error(await send(START, 'POST', { ref: 'main' })), 'ci_job_not_approved');
    assert.equal(seen.length, 0);
  });
  it('refuses every other way to start one', async () => {
    for (const path of ['/github/repos/acme/app/dispatches', '/github/repos/acme/app/actions/runs/7/rerun', '/github/repos/acme/app/actions/runs/7/rerun-failed-jobs', '/github/repos/acme/app/actions/jobs/7/rerun', `${START}/`, `${START}?x=1`, START.replace('dispatches', '%64ispatches'), `${START}/.`, `${START}/x/..`]) {
      const r = await send(path, 'POST', { ref: 'main' });
      assert.ok(r.status === 403 || r.status === 400, `${path} ${r.status}`);
    }
    assert.equal(seen.length, 0);
  });
  it('refuses a start it cannot read with certainty', async () => {
    for (const body of ['{', '[]', { inputs: {} }, { ref: 'main', more: 1 }, { ref: ['main'] }, { ref: 'main', inputs: { a: {} } }]) assert.equal(error(await send(START, 'POST', body)), 'ci_job_unreadable', JSON.stringify(body));
    assert.equal(error(await send(START, 'POST', { ref: 'main' }, { 'content-encoding': 'gzip' })), 'ci_job_unreadable');
    assert.equal(seen.length, 0);
  });
  it('an approved job still needs the route and a declared action', async () => {
    ctx.policy.routes = [];
    assert.equal(error(await send(START, 'POST', { ref: 'main' })), 'route_not_allowed');
    ctx.policy.routes = ['github'];
    ctx.grantedActions = [{ route: 'github', method: 'POST', path: '/repos/*/*/issues' }] as never;
    assert.equal(error(await send(START, 'POST', { ref: 'main' })), 'action_not_declared');
  });
  it('fetches a log from where GitHub keeps it, without the credential', async () => {
    const r = await send('/github/repos/acme/app/actions/jobs/9/logs');
    assert.equal(r.status, 200);
    assert.equal(r.body.toString(), 'step one\nstep two\n');
    assert.equal(seen[0].auth, `Bearer ${KEY}`);
    assert.deepEqual({ url: seen[1].url, auth: seen[1].auth, factory: seen[1].factory }, { url: '/kept/1', auth: undefined, factory: undefined });
    assert.ok(rows.some((x) => x.action === 'EGRESS' && x.bytes === 18));
  });
  it('keeps the end of a long log and says so', async () => {
    file = Buffer.concat([Buffer.alloc(3 * LOG_TAIL_BYTES + 5, 'a'), Buffer.from('the end')]);
    const r = await send('/github/repos/acme/app/actions/jobs/9/logs');
    assert.equal(r.body.length, LOG_TAIL_BYTES);
    assert.equal(r.headers['x-factory-truncated'], '1');
    assert.ok(r.body.toString().endsWith('the end'));
  });
  it('refuses an output file over the limit', async () => {
    file = Buffer.alloc(MAX_ARTIFACT_BYTES);
    assert.equal((await send('/github/repos/acme/app/actions/artifacts/3/zip')).status, 200);
    file = Buffer.alloc(MAX_ARTIFACT_BYTES + 1);
    const r = await send('/github/repos/acme/app/actions/artifacts/3/zip');
    assert.equal(r.status, 413);
    assert.equal(error(r), 'download_too_large');
  });
  it('goes to no other host, and to no private address', async () => {
    for (const to of ['https://example.com/x', 'http://a.blob.core.windows.net/x', 'https://a.blob.core.windows.net:8443/x', 'https://blob.core.windows.net.example.com/x']) {
      location = to;
      assert.equal(error(await send('/github/repos/acme/app/actions/jobs/9/logs')), 'download_host_not_allowed', to);
    }
    location = 'https://a.blob.core.windows.net/x';
    assert.equal(error(await send('/github/repos/acme/app/actions/jobs/9/logs')), 'address_not_allowed');
  });
  it('passes on no answer that holds a credential', async () => {
    file = Buffer.from(`key ${KEY}`);
    const r = await send('/github/repos/acme/app/actions/jobs/9/logs');
    assert.equal(error(r), 'secret_echo_blocked');
  });
  it('fetches nothing for a repository with no approved job', async () => {
    const r = await send('/github/repos/acme/other/actions/jobs/9/logs');
    assert.equal(r.status, 302);
    assert.equal(seen.length, 1);
  });
});

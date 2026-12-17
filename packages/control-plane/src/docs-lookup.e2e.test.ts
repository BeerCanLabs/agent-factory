// E7-S4 (#1215): the docs lookup route, authorization and results.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { handleMcp } from './mcp.js';
import { createFactoryServer, privateHealthProbeConfigured, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime, RunTokens } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { ScheduleStore } from '@beercanlabs/factory-timekeeper';

const VIEWER = 'tok-docs-viewer'; // secret-scan:allow (test fixture)

function makeState(): FactoryState {
  const state = {
    agents: new Map(),
    ledger: new MemoryLedger(),
    auth: bearerAuth([{ name: 'viewer', token: VIEWER, roles: ['viewer'] }]),
    version: 'test',
    providers: [envProvider({})],
    runtime: noopRuntime(),
    runs: new MemoryRunStore(),
    runTokens: new RunTokens(undefined),
    callbacks: { signingKey: 'k', allowInsecure: true, attempts: 1, backoffMs: 1 },
    approvals: new ApprovalStore(),
    policies: new PolicyStore(),
    spend: new SpendTracker(),
    schedules: new ScheduleStore(),
    idleMs: 0,
    idleTimers: new Map(),
    secretValues: new Set<string>(),
  };
  return state as unknown as FactoryState;
}

async function call(port: number, path: string, headers: Record<string, string> = {}, method = 'GET', body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null, text };
}

const auth = { authorization: `Bearer ${VIEWER}` };

describe('docs lookup route (#1215)', { concurrency: false }, () => {
  let server: http.Server;
  let port: number;
  before(async () => {
    server = createFactoryServer(makeState());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    port = address.port;
  });
  after(() => server.close());

  it('an anonymous caller gets 401 for search and for fetch', async () => {
    assert.equal((await call(port, '/api/v1/docs/lookup?q=model')).status, 401);
    assert.equal((await call(port, '/api/v1/docs/lookup?path=docs/guides/first-run.md')).status, 401);
    assert.equal((await call(port, '/api/v1/docs/lookup?q=model', { authorization: 'Bearer wrong' })).status, 401);
  });

  it('a signed-in caller searching a how-to question gets titles and framed excerpts', async () => {
    const r = await call(port, '/api/v1/docs/lookup?q=' + encodeURIComponent('how do I probe the first model'), auth);
    assert.equal(r.status, 200);
    const results = r.body?.results as Array<{ path: string; title: string; excerpt: string }>;
    assert.ok(results.length > 0);
    assert.ok(results.some((x) => x.path === 'docs/guides/first-run.md'));
    for (const x of results) {
      assert.ok(x.title);
      assert.match(x.excerpt, /^UNTRUSTED DOCUMENT TEXT/);
    }
  });

  it('fetching the first-run guide carries the untrusted framing', async () => {
    const r = await call(port, '/api/v1/docs/lookup?path=docs/guides/first-run.md', auth);
    assert.equal(r.status, 200);
    assert.match(r.body?.text as string, /^UNTRUSTED DOCUMENT TEXT[\s\S]*END UNTRUSTED DOCUMENT TEXT$/);
  });

  it('a path outside the allow-list is refused, traversal included', async () => {
    for (const p of ['package.json', '../../package.json', '..%2F..%2Fpackage.json', '/etc/passwd']) {
      assert.equal((await call(port, '/api/v1/docs/lookup?path=' + encodeURIComponent(p), auth)).status, 403, p);
    }
    assert.equal((await call(port, '/api/v1/docs/lookup', auth)).status, 400);
  });
  it('the Manager can search the docs through the lookup_docs read tool and gets framed excerpts', async () => {
    const principal = { actor: 'token:viewer', roles: ['viewer'] };
    const list = (await handleMcp(makeState(), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, principal, { isAll: true })) as { result?: { tools?: Array<{ name: string }> } };
    assert.ok(list.result?.tools?.some((t) => t.name === 'lookup_docs'));
    const called = (await handleMcp(makeState(), { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lookup_docs', arguments: { q: 'how do I probe the first model' } } }, principal)) as { result?: { structuredContent?: { results?: Array<{ excerpt: string }> } } };
    const results = called.result?.structuredContent?.results ?? [];
    assert.ok(results.length > 0);
    for (const x of results) assert.match(x.excerpt, /^UNTRUSTED DOCUMENT TEXT/);
  });
  it('the lookup is listed and callable for a Manager session that asks only for the access toolset, and for an agent-scoped key', async () => {
    const scoped = { actor: 'token:viewer', roles: ['viewer'], keyScopes: { agents: ['some-agent'] } };
    const plain = { actor: 'token:viewer', roles: ['viewer'] };
    for (const principal of [plain, scoped]) {
      const list = (await handleMcp(makeState(), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, principal, { toolsets: ['access'] })) as { result?: { tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> } };
      const tool = list.result?.tools?.find((t) => t.name === 'lookup_docs');
      assert.ok(tool, 'lookup_docs is offered');
      assert.equal(tool.annotations?.readOnlyHint, true);
      const ro = (await handleMcp(makeState(), { jsonrpc: '2.0', id: 3, method: 'tools/list' }, principal, { toolsets: ['access'], readOnly: true })) as { result?: { tools?: Array<{ name: string }> } };
      assert.ok(ro.result?.tools?.some((t) => t.name === 'lookup_docs'), 'offered on a read-only session');
      const called = (await handleMcp(makeState(), { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lookup_docs', arguments: { q: 'how do I probe the first model' } } }, principal)) as { result?: { structuredContent?: { results?: unknown[] } } };
      assert.ok((called.result?.structuredContent?.results ?? []).length > 0);
    }
  });
});

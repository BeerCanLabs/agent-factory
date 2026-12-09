// BF-12 (FLEET_INSTALLER.md §7, §16 item 2): PUT /api/v1/agents/:id/policy takes a revision precondition so a write
// based on a stale read is refused (409 policy_revision_conflict), never a silent overwrite. Also: MCP structuredContent
// is always a record, so list routes (list_runs, list_approvals) are wrapped as { items }.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createFactoryServer, policyRevision, type FactoryState } from './app.js';
import { structuredContentOf } from './mcp.js';
import { MemoryRunStore, noopRuntime, RunTokens } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { BUILTIN_SYSTEM_AGENTS, loadDynamicRegistry, mergeAgents } from '@beercanlabs/factory-registrar';

const ADMIN = 'admin-policy-revision-token';
const SHA = '2'.repeat(40);

describe('BF-12 policy revision precondition', { concurrency: false }, () => {
  let server: http.Server;
  let port = 0;
  let tmp = '';

  async function call(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}`, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, etag: res.headers.get('etag'), body: text ? JSON.parse(text) : null };
  }

  async function mcp(name: string, args: Record<string, unknown>) {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return (await res.json()) as any;
  }

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'policy-revision-'));
    const registryDir = join(tmp, 'registry');
    const policiesDir = join(tmp, 'policies');
    mkdirSync(registryDir, { recursive: true });
    mkdirSync(policiesDir, { recursive: true });
    writeFileSync(join(registryDir, 'acme-conductor.json'), JSON.stringify({ id: 'acme-conductor', name: 'Flow', repo: 'https://github.com/beercanlabs/SM-flow', commit: SHA, state: 'SLEEPING' }));
    writeFileSync(join(policiesDir, 'acme-conductor.json'), JSON.stringify({ routes: ['models'], budgetUsd: { perDay: 5 } }));
    const state: FactoryState = {
      agents: new Map(mergeAgents(BUILTIN_SYSTEM_AGENTS, [], loadDynamicRegistry(registryDir)).map((a) => [a.id, a])),
      registryDir,
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      approvals: new ApprovalStore(),
      policies: new PolicyStore(policiesDir),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set(),
      runTokens: new RunTokens('policy-revision-run-token-key-0123456789'),
      callbacks: { allowedProtocols: ['https:'], allowedHostnames: [], allowPrivateIps: false },
      idleMs: 0,
      idleTimers: new Map(),
    };
    server = createFactoryServer(state);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const a = server.address();
    if (!a || typeof a === 'string') throw new Error('no port');
    port = a.port;
  });

  after(() => {
    server?.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('GET sends the revision as the ETag, and in the body only with ?include=revision', async () => {
    const plain = await call('/api/v1/agents/acme-conductor/policy');
    assert.equal(plain.status, 200);
    assert.deepEqual(plain.body, { routes: ['models'], budgetUsd: { perDay: 5 } });
    assert.equal(plain.etag, `"${policyRevision({ routes: ['models'], budgetUsd: { perDay: 5 } })}"`);
    const withRev = await call('/api/v1/agents/acme-conductor/policy?include=revision');
    assert.match(withRev.body.revision, /^p1:[0-9a-f]{64}$/);
    assert.equal(`"${withRev.body.revision}"`, plain.etag);
  });

  it('a read-modify-write round trip with the body revision succeeds and returns the new revision', async () => {
    const read = await call('/api/v1/agents/acme-conductor/policy?include=revision');
    const write = await call('/api/v1/agents/acme-conductor/policy', 'PUT', { ...read.body, wakeAgents: ['acme-coder'] });
    assert.equal(write.status, 200, JSON.stringify(write.body));
    assert.deepEqual(write.body.wakeAgents, ['acme-coder']);
    assert.notEqual(write.body.revision, read.body.revision);
    assert.equal(write.etag, `"${write.body.revision}"`);
    const after = await call('/api/v1/agents/acme-conductor/policy?include=revision');
    assert.equal(after.body.revision, write.body.revision);
    assert.equal('revision' in (await call('/api/v1/agents/acme-conductor/policy')).body, false, 'revision is never stored in the policy');
  });

  it('a stale revision is refused with 409 and the policy is unchanged', async () => {
    const stale = await call('/api/v1/agents/acme-conductor/policy?include=revision');
    // Someone else changes the policy between the installer's plan and its write.
    const other = await call('/api/v1/agents/acme-conductor/policy', 'PUT', { routes: ['models', 'github'], budgetUsd: { perDay: 5 } });
    assert.equal(other.status, 200);
    const refused = await call('/api/v1/agents/acme-conductor/policy', 'PUT', { ...stale.body, routes: ['models'] });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'policy_revision_conflict');
    assert.equal(refused.body.revision, policyRevision({ routes: ['models', 'github'], budgetUsd: { perDay: 5 } }));
    const live = await call('/api/v1/agents/acme-conductor/policy');
    assert.deepEqual(live.body.routes, ['models', 'github']);
  });

  it('If-Match works the same as the body revision; disagreeing preconditions are a 400', async () => {
    const read = await call('/api/v1/agents/acme-conductor/policy');
    const { status } = await call('/api/v1/agents/acme-conductor/policy', 'PUT', { routes: ['models'] }, { 'if-match': '"p1:deadbeef"' });
    assert.equal(status, 409);
    const ok = await call('/api/v1/agents/acme-conductor/policy', 'PUT', { routes: ['models'] }, { 'if-match': read.etag! });
    assert.equal(ok.status, 200);
    const clash = await call('/api/v1/agents/acme-conductor/policy', 'PUT', { routes: ['models'], revision: 'p1:aaa' }, { 'if-match': '"p1:bbb"' });
    assert.equal(clash.status, 400);
  });

  it('no precondition keeps the old unconditional replace and the plain response body', async () => {
    const res = await call('/api/v1/agents/acme-conductor/policy', 'PUT', { routes: ['models'], budgetUsd: { perDay: 6 } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { routes: ['models'], budgetUsd: { perDay: 6 } });
  });

  it('a body id naming another agent is refused; the matching id the MCP neck adds is ignored', async () => {
    const wrong = await call('/api/v1/agents/acme-conductor/policy', 'PUT', { routes: ['models'], agentId: 'someone-else' });
    assert.equal(wrong.status, 400);
    const same = await call('/api/v1/agents/acme-conductor/policy', 'PUT', { routes: ['models'], agentId: 'acme-conductor', id: 'acme-conductor' });
    assert.equal(same.status, 200, JSON.stringify(same.body));
  });

  it('MCP get_agent_policy with include=revision returns the revision', async () => {
    const out = await mcp('get_agent_policy', { id: 'acme-conductor', include: 'revision' });
    assert.ok(!out.result.isError, JSON.stringify(out));
    assert.match(out.result.structuredContent.revision, /^p1:/);
  });

  it('MCP list_runs and list_approvals return a record as structuredContent', async () => {
    for (const name of ['list_runs', 'list_approvals']) {
      const out = await mcp(name, {});
      assert.ok(!out.result.isError, `${name}: ${JSON.stringify(out)}`);
      const sc = out.result.structuredContent;
      assert.equal(typeof sc, 'object');
      assert.equal(Array.isArray(sc), false, `${name} structuredContent must not be an array`);
      if (Array.isArray(JSON.parse(out.result.content[0].text))) assert.ok(Array.isArray(sc.items), `${name} wraps its list as items`);
    }
  });

  it('structuredContentOf wraps lists and scalars', () => {
    assert.deepEqual(structuredContentOf([1, 2]), { items: [1, 2] });
    assert.deepEqual(structuredContentOf('x'), { value: 'x' });
    assert.deepEqual(structuredContentOf({ a: 1 }), { a: 1 });
  });
});

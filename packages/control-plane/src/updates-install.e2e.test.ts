// TSK-686 (GAP-526, §6.8 L3 to L5): an update installs only the offered release, and is recorded once its deploy succeeded.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import type { AgentRecord } from '@beercanlabs/factory-registrar';
import { FACTORY_GITHUB_WEBHOOK_SECRET, createFactoryServer, type FactoryState } from './app.js';

const ADMIN = 'admin-update-install';
const HOOK_SECRET = 'update-install-hook-secret';
const RUNNING = 'a'.repeat(40);
const OFFERED = 'b'.repeat(40);

describe('L4, L5: installing an offered update (TSK-686)', { concurrency: false }, () => {
  let server: http.Server;
  let port = 0;
  let state: FactoryState;
  let built: string[] = [];
  let failBuild = false;
  let release: () => void = () => {};
  let latest = { tag: 'v1.3.0', commit: OFFERED };

  const agent = () => state.agents.get('ada')!;
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}`, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body ?? {}) });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const install = (body?: unknown) => call('/api/v1/agents/ada/updates/install', body);
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(ok(), JSON.stringify(agent()));
  };

  beforeEach(async () => {
    built = [];
    failBuild = false;
    latest = { tag: 'v1.3.0', commit: OFFERED };
    let gate: Promise<void> = Promise.resolve();
    state = {
      agents: new Map([['ada', { id: 'ada', name: 'Ada', role: 'r', state: 'SLEEPING', provider: 'cloud', artifact: 'img:old', requires: [], ungated: [], gated: [], triggers: [{ type: 'http', path: '/run' }], memoryPrefix: 'ada', dir: '/tmp/ada', repo: 'https://github.com/acme/ada', commit: RUNNING, deployedCommit: RUNNING, installedVersion: '1.2.0', offeredVersion: '1.3.0', offeredCommit: OFFERED, updateAvailable: true } as unknown as AgentRecord]]),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: 'test',
      providers: [envProvider({ [FACTORY_GITHUB_WEBHOOK_SECRET]: HOOK_SECRET })],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('update-install-run-token-key-0123456789'),
      callbacks: { allowedProtocols: ['http:'], allowedHostnames: [], allowPrivateIps: true },
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set(),
      deployProvider: {
        async buildImage(_id: string, src: { commit: string }) { built.push(src.commit); await gate; if (failBuild) throw new Error('build failed'); return `img:${src.commit.slice(0, 7)}`; },
        async provisionIdentity() { return { identity: 'i', executionIdentity: 'e' }; },
        async registerCompute() {},
      },
      releaseFetch: async (url: string) => {
        if (url.endsWith('/releases/latest')) return Response.json({ tag_name: latest.tag, target_commitish: 'main', body: 'notes', published_at: '2026-12-27T00:00:00Z' });
        if (url.endsWith(`/commits/${latest.tag}`)) return new Response(latest.commit);
        return new Response('no', { status: 404 });
      },
    } as unknown as FactoryState;
    state.policies.set('ada', { routes: ['models'] });
    gate = new Promise<void>((r) => { release = r; });
    server = createFactoryServer(state);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  });
  afterEach(() => { release(); server.closeAllConnections(); server.close(); });

  it('d7.2: refuses any commit or version but the offered one, and builds nothing', async () => {
    for (const body of [{ commit: 'c'.repeat(40) }, { commit: 'main' }, { commit: OFFERED.slice(0, 7) }, { version: '9.9.9' }, { commit: 7 }]) {
      const r = await install(body);
      assert.deepEqual([r.status, r.body.error], [409, 'not_the_offered_release'], JSON.stringify(body));
    }
    assert.deepEqual([built, agent().commit, agent().deployedCommit, agent().installedVersion], [[], RUNNING, RUNNING, '1.2.0']);
  });

  it('records the update only after its deploy succeeded', async () => {
    const r = await install({ commit: OFFERED, version: '1.3.0' });
    assert.deepEqual([r.status, r.body.status, r.body.commit], [202, 'deploying', OFFERED], JSON.stringify(r.body));
    await until(() => built.length === 1);
    assert.deepEqual([agent().deployedCommit, agent().installedVersion, agent().updateAvailable], [RUNNING, '1.2.0', true], 'still building');
    assert.equal((await install()).status, 409, 'one deploy at a time');
    release();
    await until(() => agent().deployedCommit === OFFERED && agent().installedVersion === '1.3.0');
    assert.deepEqual([built, agent().commit, agent().updateAvailable, agent().state], [[OFFERED], OFFERED, false, 'SLEEPING']);
    assert.ok(state.ledger.query().some((e) => e.action === 'AGENT_DEPLOYED' && e.commit === OFFERED));
    assert.equal((await install()).body.error, 'no_update_available');
  });

  it('a failed deploy leaves the record, and the running agent, as they were', async () => {
    failBuild = true;
    agent().state = 'WORKING';
    assert.equal((await install({ mode: 'drain' })).status, 202);
    release();
    await until(() => agent().state === 'WORKING');
    assert.deepEqual([agent().commit, agent().deployedCommit, agent().installedVersion, agent().updateAvailable, agent().artifact], [RUNNING, RUNNING, '1.2.0', true, 'img:old']);
    assert.equal(agent().pendingDrain, undefined);
  });

  it('an offer that names a branch is resolved to its release\'s full commit first', async () => {
    agent().offeredCommit = 'main';
    release();
    assert.deepEqual([(await install()).body.commit, agent().offeredCommit], [OFFERED, OFFERED]);
    await until(() => agent().deployedCommit === OFFERED);
  });

  it('a newer release published meanwhile is offered, not installed unseen', async () => {
    agent().offeredCommit = 'main';
    latest = { tag: 'v1.4.0', commit: 'd'.repeat(40) };
    const r = await install({ version: '1.3.0' });
    assert.deepEqual([r.status, r.body.error, agent().offeredVersion, built], [409, 'not_the_offered_release', '1.4.0', []]);
  });

  it('needs what any deploy needs: a policy', async () => {
    state.policies = new PolicyStore();
    assert.deepEqual([(await install()).body.error, agent().state], ['policy_required', 'SLEEPING']);
  });

  it('a release announcement offers the tag\'s full commit, and an older one never replaces a newer offer', async () => {
    const announce = (tag: string) => {
      const body = JSON.stringify({ action: 'published', repository: { html_url: 'https://github.com/acme/ada' }, release: { tag_name: tag, target_commitish: 'main', body: 'n' } });
      return call('/hooks/github', body, { 'x-github-event': 'release', 'x-hub-signature-256': `sha256=${createHmac('sha256', HOOK_SECRET).update(body).digest('hex')}` });
    };
    latest = { tag: 'v1.5.0', commit: 'e'.repeat(40) };
    assert.equal((await announce('v1.5.0')).body.offeredVersion, '1.5.0');
    assert.deepEqual([agent().offeredVersion, agent().offeredCommit], ['1.5.0', 'e'.repeat(40)]);
    assert.equal((await announce('v1.4.0')).body.ignored, true);
    assert.deepEqual([agent().offeredVersion, agent().offeredCommit], ['1.5.0', 'e'.repeat(40)]);
  });
});

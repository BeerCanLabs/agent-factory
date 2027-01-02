// DESIGN_AUTHORITY.md §6.3 E11, GAP-070: the report of what agents tried that nobody declared, over HTTP and from the
// rows the gatekeeper-egress writes.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { undeclaredActions } from './undeclared-actions.js';

const URL_PATH = '/api/v1/egress/undeclared-actions';

describe('E11 the report of undeclared actions (TSK-721)', { concurrency: false }, () => {
  let cp: http.Server;
  let state: FactoryState;
  let port = 0;
  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const row = (agentId: string, action: string, over: Record<string, unknown> = {}) =>
    call('POST', '/api/v1/ledger', 'egress-token', { agentId, type: 'action', action, route: 'graph', method: 'POST', pathShape: '/v1.0/me/messages/{}/send', ...over });

  before(async () => {
    state = {
      agents: new Map(),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: 'admin-token', roles: ['admin'] },
        { name: 'viewer', token: 'viewer-token', roles: ['viewer'] },
        { name: 'gatekeeper-egress', token: 'egress-token', roles: ['gatekeeper-egress'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('k'.repeat(40)),
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      gatekeeperEgressHeldSecrets: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      publicUrl: 'http://control-plane:8088',
    } as unknown as FactoryState;
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });
  after(() => new Promise<void>((r) => cp.close(() => r())));

  it('is empty before anything is refused, and groups by agent, system, action and outcome after', async () => {
    assert.deepEqual((await call('GET', URL_PATH, 'admin-token')).body, { days: 7, actions: [] });
    for (let i = 0; i < 3; i++) await row('test-mail', 'EGRESS_DENIED_ACTION_NOT_DECLARED');
    await row('test-mail', 'EGRESS_UNDECLARED_ACTION');
    await row('test-mail', 'EGRESS_DENIED_ACTION_NOT_DECLARED', { method: 'DELETE' });
    await row('other', 'EGRESS_DENIED_ACTION_NOT_DECLARED', { route: 'crm' });
    await row('test-mail', 'EGRESS', {});
    const { status, body } = await call('GET', URL_PATH, 'admin-token');
    assert.equal(status, 200);
    assert.deepEqual(
      body.actions.map((a: any) => [a.agentId, a.system, a.method, a.path, a.count, a.outcome]).sort(),
      [
        ['other', 'crm', 'POST', '/v1.0/me/messages/{}/send', 1, 'refused'],
        ['test-mail', 'graph', 'DELETE', '/v1.0/me/messages/{}/send', 1, 'refused'],
        ['test-mail', 'graph', 'POST', '/v1.0/me/messages/{}/send', 1, 'recorded'],
        ['test-mail', 'graph', 'POST', '/v1.0/me/messages/{}/send', 3, 'refused'],
      ],
    );
    assert.ok(body.actions.every((a: any) => !Number.isNaN(Date.parse(a.lastSeen))));
    assert.deepEqual((await call('GET', `${URL_PATH}?agent=other`, 'admin-token')).body.actions.map((a: any) => a.agentId), ['other']);
  });
  it('shows no id, name or query, whatever a row was sent with', async () => {
    await row('leaky', 'EGRESS_DENIED_ACTION_NOT_DECLARED', { pathShape: '/users/ann@example.com/x%20y?token=abc' });
    const text = JSON.stringify((await call('GET', `${URL_PATH}?agent=leaky`, 'admin-token')).body);
    assert.ok(!/ann|token|abc/.test(text), text);
  });
  it('leaves out older rows, refuses a bad range, and is only for a person who may set policy', async () => {
    assert.deepEqual(undeclaredActions(state, { days: 1, now: Date.now() + 2 * 86_400_000 }), []);
    for (const d of ['0', '8', 'x', '1.5']) assert.equal((await call('GET', `${URL_PATH}?days=${d}`, 'admin-token')).status, 400, d);
    assert.equal((await call('GET', URL_PATH, 'viewer-token')).status, 403);
    assert.equal((await call('GET', URL_PATH, 'nobody')).status, 401);
  });
});

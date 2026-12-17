// X1204: the first-sign-in tour flags are kept per person on the factory, not per browser.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';

const ALICE = 'tour-alice';
const BOB = 'tour-bob';

describe('first sign-in tour flags (X1204)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  const call = (path: string, method = 'GET', token?: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (res) => {
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    });

  before(async () => {
    const state = {
      agents: new Map(),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'alice', token: ALICE, roles: ['viewer'] },
        { name: 'bob', token: BOB, roles: ['operator'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
    } as unknown as FactoryState;
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });
  after(() => cp.close());

  it('starts unseen, and marking it seen holds for that person only', async () => {
    assert.deepEqual((await call('/api/v1/me/tour', 'GET', ALICE)).body, { welcome: false, setup: false });
    const put = await call('/api/v1/me/tour', 'PUT', ALICE, { welcome: true });
    assert.equal(put.status, 200);
    assert.deepEqual((await call('/api/v1/me/tour', 'GET', ALICE)).body, { welcome: true, setup: false });
    assert.deepEqual((await call('/api/v1/me/tour', 'GET', BOB)).body, { welcome: false, setup: false });
  });

  it('keeps the setup flag apart and lets a person reopen the welcome', async () => {
    await call('/api/v1/me/tour', 'PUT', BOB, { setup: true });
    assert.deepEqual((await call('/api/v1/me/tour', 'GET', BOB)).body, { welcome: false, setup: true });
    await call('/api/v1/me/tour', 'PUT', ALICE, { welcome: false });
    assert.equal((await call('/api/v1/me/tour', 'GET', ALICE)).body.welcome, false);
  });

  it('refuses a flag that is not true or false, and an unsigned call', async () => {
    assert.equal((await call('/api/v1/me/tour', 'PUT', ALICE, { welcome: 'yes' })).status, 400);
    assert.equal((await call('/api/v1/me/tour')).status, 401);
  });
});

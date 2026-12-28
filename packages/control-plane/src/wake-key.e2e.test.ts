// RT3 (GAP-545): a wake sent twice with one Idempotency-Key gives one run. Over HTTP, and across a restart.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { FileRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { createFactoryServer, type FactoryState } from './app.js';

const agent = (id: string) => ({
  id, name: id, role: 'x', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [], triggers: [], memoryPrefix: id, warmDownSeconds: 300, dir: '/tmp', model: 'm', requestedModels: [], approvedModels: [],
});

async function boot(dir: string) {
  const state = {
    agents: new Map(['ada', 'bob'].map((id) => [id, agent(id)])),
    ledger: new MemoryLedger(),
    auth: bearerAuth([{ name: 'one', token: 'one', roles: ['operator'] }, { name: 'two', token: 'two', roles: ['operator'] }]),
    version: 'test', providers: [envProvider({})], runtime: noopRuntime(), runs: new FileRunStore(join(dir, 'runs')), runTokens: new RunTokens(undefined),
    callbacks: { allowInsecure: true, attempts: 1, backoffMs: 1 }, policies: new PolicyStore(), spend: new SpendTracker(), approvals: new ApprovalStore(), idleMs: 0, idleTimers: new Map(), secretValues: new Set<string>(),
  } as unknown as FactoryState;
  const server = createFactoryServer(state);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const wake = async (key: string | undefined, body: unknown = { input: { message: 'go' } }, { id = 'ada', as = 'one', what = 'wake' } = {}) => {
    const res = await fetch(`${base}/api/v1/agents/${id}/${what}`, { method: 'POST', headers: { authorization: `Bearer ${as}`, 'content-type': 'application/json', ...(key === undefined ? {} : { 'idempotency-key': key }) }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { state, wake, stop: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

async function world(fn: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'wake-key-'));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('RT3 a repeated start gives one job', () => {
  it('RT3 the same key gets the run the first request started, before and after a restart', () =>
    world(async (dir) => {
      let f = await boot(dir);
      const first = await f.wake('k1');
      assert.equal(first.status, 202, JSON.stringify(first.body));
      assert.equal('wakeKey' in first.body, false, 'what the factory keeps about the key is not shown');
      const again = await f.wake('k1');
      assert.deepEqual([again.status, again.body.runId], [200, first.body.runId]);
      assert.equal('wakeKey' in again.body, false);
      await f.stop();
      f = await boot(dir);
      assert.deepEqual([(await f.wake('k1')).body.runId, f.state.runs.list({ agentId: 'ada' }).length], [first.body.runId, 1]);
      f.state.runs.update(first.body.runId, { state: 'DONE' });
      assert.equal((await f.wake('k1')).body.state, 'DONE', 'a finished run is the answer too');
      await f.stop();
    }));

  it('RT3 a different request under the same key is refused and starts nothing', () =>
    world(async (dir) => {
      const f = await boot(dir);
      await f.wake('k1');
      const other = await f.wake('k1', { input: { message: 'something else' } });
      assert.deepEqual([other.status, other.body.error], [409, 'idempotency_key_reused']);
      assert.equal(f.state.runs.list({ agentId: 'ada' }).length, 1);
      assert.equal((await f.wake('not a key!')).body.error, 'invalid_idempotency_key');
      await f.stop();
    }));

  it('RT3 a key belongs to one agent and one caller, and no key means a new run each time', () =>
    world(async (dir) => {
      const f = await boot(dir);
      const ids = [
        await f.wake('k1'), await f.wake('k1', undefined, { as: 'two' }), await f.wake('k1', undefined, { id: 'bob' }), await f.wake('k2'), await f.wake(undefined), await f.wake(undefined),
      ].map((r) => r.body.runId);
      assert.equal(new Set(ids).size, 6);
      await f.stop();
    }));

  it('RT3 requests that arrive together under one key start one run', () =>
    world(async (dir) => {
      const f = await boot(dir);
      const out = await Promise.all(Array.from({ length: 12 }, (_, i) => f.wake('k1', i === 11 ? { input: { message: 'other' } } : undefined)));
      assert.equal(new Set(out.filter((r) => r.status < 300).map((r) => r.body.runId)).size, 1);
      assert.equal(out.filter((r) => r.status === 409).length >= 1, true);
      assert.equal(f.state.runs.list({ agentId: 'ada' }).length, 1);
      await f.stop();
    }));

  it('RT3 a wake that was refused started nothing, so its key can be used again', () =>
    world(async (dir) => {
      const f = await boot(dir);
      f.state.agents.get('ada')!.state = 'PAUSED';
      assert.equal((await f.wake('k1')).status, 409);
      f.state.agents.get('ada')!.state = 'SLEEPING';
      assert.equal((await f.wake('k1')).status, 202);
      await f.stop();
    }));
});

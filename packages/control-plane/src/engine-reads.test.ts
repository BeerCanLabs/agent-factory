// GAP-515: what a fleet page costs does not grow with history.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { MemoryRunStore, noopRuntime, RunTokens } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { ScheduleStore } from '@beercanlabs/factory-timekeeper';
import { createFactoryServer, type FactoryState } from './app.js';

const LIMIT_MS = 50;

describe('fleet reads at 300 agents, 100,000 runs and 500,000 model calls', () => {
  it(`GET /agents answers in under ${LIMIT_MS} ms`, async () => {
    const token = randomUUID();
    const runs = new MemoryRunStore();
    const spend = new SpendTracker();
    const id = (i: number) => `agent-${i % 300}`;
    for (let i = 0; i < 100_000; i++) runs.create({ agentId: id(i), state: i < 99_950 ? 'DONE' : 'WORKING', actor: 'x', trigger: 'api' });
    for (let i = 0; i < 500_000; i++) spend.add(id(i), `run-${i % 100_000}`, 0.01, undefined, { model: `m${i % 5}`, inputTokens: 10, outputTokens: 2 });
    const state = {
      agents: new Map(Array.from({ length: 300 }, (_, i) => [id(i), { id: id(i), name: id(i), category: 'user', state: 'SLEEPING', triggers: [], requires: [], gated: [], ungated: [] }])),
      ledger: new MemoryLedger(), auth: bearerAuth([{ name: 'viewer', token, roles: ['viewer'] }]), version: 'test', providers: [], runtime: noopRuntime(), runs, spend,
      runTokens: new RunTokens(undefined), callbacks: { signingKey: 'k', allowInsecure: true, attempts: 1, backoffMs: 1 }, approvals: new ApprovalStore(), policies: new PolicyStore(),
      schedules: new ScheduleStore(), idleMs: 0, idleTimers: new Map(), secretValues: new Set<string>(),
    } as unknown as FactoryState;
    const server = createFactoryServer(state);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const took: number[] = [];
      for (let i = 0; i < 15; i++) {
        const t = performance.now();
        const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/agents`, { headers: { authorization: `Bearer ${token}` } });
        assert.equal(((await res.json()) as unknown[]).length, 300);
        took.push(performance.now() - t);
      }
      // The quickest answer is what the work costs; the others also measure whatever else the machine is doing.
      const best = Math.min(...took);
      console.log(`GET /agents: ${best.toFixed(1)} ms`);
      assert.ok(best < LIMIT_MS, `${best.toFixed(1)} ms`);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

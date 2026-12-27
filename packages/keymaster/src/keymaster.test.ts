import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Approval } from '@beercanlabs/factory-bouncer';
import { Keymaster, type ApprovalConsumer } from './keymaster.js';
import { MemoryLedger, payloadHash } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';

class MockApprovalStore implements ApprovalConsumer {
  private approvals = new Map<string, Approval>();

  add(a: Approval) {
    this.approvals.set(a.approvalId, { ...a });
  }

  get(approvalId: string): Approval | undefined {
    const a = this.approvals.get(approvalId);
    return a ? { ...a } : undefined;
  }

  consume(approvalId: string): Approval | undefined {
    const a = this.approvals.get(approvalId);
    if (!a || a.state !== 'approved') return undefined;
    const consumed: Approval = { ...a, state: 'consumed' };
    this.approvals.set(approvalId, consumed);
    return { ...consumed };
  }
}

describe('Keymaster Subsystem', () => {
  const secretKey = 'PROD_DB_PASSWORD';
  const secretVal = 'super-secret-db-pass-12345'; // secret-scan:allow (test fixture)
  const provider = envProvider({ [secretKey]: secretVal, UNGATED_SECRET: 'ungated-val' });

  it('unconsumed approval produces ephemeral lease and writes zero-knowledge transaction to ledger', async () => {
    const ledger = new MemoryLedger();
    const approvals = new MockApprovalStore();
    const approval: Approval = {
      approvalId: 'app-1',
      runId: 'run-1',
      agentId: 'agent-1',
      route: 'keymaster',
      tool: 'checkout:PROD_DB_PASSWORD',
      argsSha256: payloadHash({ secret: secretKey, turnId: 'turn-42' }),
      state: 'approved',
      requestedAt: new Date().toISOString(),
      decidedBy: 'discord:user-123',
      decidedAt: new Date().toISOString(),
    };
    approvals.add(approval);

    const keymaster = new Keymaster({
      approvals,
      ledger,
      providers: [provider],
      getAgent: () => ({ id: 'agent-1', gated: [secretKey], ungated: ['UNGATED_SECRET'] }),
      getRun: () => ({ runId: 'run-1', agentId: 'agent-1', state: 'RUNNING' }),
    });

    const result = await keymaster.checkout({
      runId: 'run-1',
      approvalId: 'app-1',
      gatedSecret: secretKey,
      turnId: 'turn-42',
      proofHash: approval.argsSha256,
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.status, 200);
    assert.equal(result.lease.secretName, secretKey);
    assert.equal(result.lease.value, secretVal);
    assert.equal(result.lease.turnId, 'turn-42');
    assert.ok(result.lease.leaseId.startsWith('lease_'));
    assert.ok(new Date(result.lease.expiresAt).getTime() > Date.now());

    // Verify approval is now consumed
    assert.equal(approvals.get('app-1')?.state, 'consumed');

    // Verify ledger event
    const events = ledger.query({ agent: 'agent-1' });
    assert.equal(events.length, 1);
    const ev = events[0];
    assert.equal(ev.action, 'KEYMASTER_CHECKOUT');
    assert.equal(ev.approvalId, 'app-1');
    assert.equal(ev.gatedSecret, secretKey);
    assert.equal(ev.turnId, 'turn-42');
    assert.equal(ev.leaseId, result.lease.leaseId);
    assert.equal(ev.payloadSha256, approval.argsSha256);

    // ZERO-KNOWLEDGE FLUSH: secret plaintext is NEVER written to ledger
    const serialized = JSON.stringify(ev);
    assert.equal(serialized.includes(secretVal), false, 'ledger event must not contain raw secret');
  });

  it('burned/consumed approval immediately fails on replay', async () => {
    const ledger = new MemoryLedger();
    const approvals = new MockApprovalStore();

    const approval: Approval = {
      approvalId: 'app-replay',
      runId: 'run-1',
      agentId: 'agent-1',
      route: 'keymaster',
      tool: 'checkout:PROD_DB_PASSWORD',
      argsSha256: 'hash-abc',
      state: 'approved',
      requestedAt: new Date().toISOString(),
    };
    approvals.add(approval);

    const keymaster = new Keymaster({
      approvals,
      ledger,
      providers: [provider],
      getAgent: () => ({ id: 'agent-1', gated: [secretKey] }),
      getRun: () => ({ runId: 'run-1', agentId: 'agent-1', state: 'RUNNING' }),
    });

    // First checkout: succeeds
    const first = await keymaster.checkout({
      runId: 'run-1',
      approvalId: 'app-replay',
      gatedSecret: secretKey,
      turnId: 'turn-1',
      proofHash: 'hash-abc',
    });
    assert.equal(first.ok, true);

    // Replay checkout with same approval: must fail with 409
    const replay = await keymaster.checkout({
      runId: 'run-1',
      approvalId: 'app-replay',
      gatedSecret: secretKey,
      turnId: 'turn-2',
      proofHash: 'hash-abc',
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.status, 409);
    assert.equal(replay.error, 'approval_already_consumed');

    // Ledger records denial
    const deniedEvents = ledger.query().filter((e) => e.action === 'KEYMASTER_CHECKOUT_DENIED');
    assert.equal(deniedEvents.length, 1);
    assert.equal(deniedEvents[0].approvalId, 'app-replay');
  });

  it('rejects pending or rejected approvals', async () => {
    const ledger = new MemoryLedger();
    const approvals = new MockApprovalStore();

    approvals.add({
      approvalId: 'app-pending',
      runId: 'run-1',
      agentId: 'agent-1',
      route: 'keymaster',
      tool: `checkout:${secretKey}`,
      argsSha256: 'hash-p',
      state: 'pending',
      requestedAt: new Date().toISOString(),
    });

    approvals.add({
      approvalId: 'app-rejected',
      runId: 'run-1',
      agentId: 'agent-1',
      route: 'keymaster',
      tool: `checkout:${secretKey}`,
      argsSha256: 'hash-r',
      state: 'rejected',
      requestedAt: new Date().toISOString(),
    });

    const keymaster = new Keymaster({
      approvals,
      ledger,
      providers: [provider],
    });

    const p = await keymaster.checkout({
      runId: 'run-1',
      approvalId: 'app-pending',
      gatedSecret: secretKey,
      turnId: 'turn-1',
      proofHash: 'hash-p',
    });
    assert.equal(p.ok, false);
    assert.equal(p.status, 403);
    assert.equal(p.error, 'approval_pending');

    const r = await keymaster.checkout({
      runId: 'run-1',
      approvalId: 'app-rejected',
      gatedSecret: secretKey,
      turnId: 'turn-1',
      proofHash: 'hash-r',
    });
    assert.equal(r.ok, false);
    assert.equal(r.status, 403);
    assert.equal(r.error, 'approval_rejected');
  });

  it('rejects forged approval or proof hash mismatch', async () => {
    const ledger = new MemoryLedger();
    const approvals = new MockApprovalStore();

    approvals.add({
      approvalId: 'app-valid',
      runId: 'run-1',
      agentId: 'agent-1',
      route: 'keymaster',
      tool: `checkout:${secretKey}`,
      argsSha256: 'genuine-hash',
      state: 'approved',
      requestedAt: new Date().toISOString(),
    });

    const keymaster = new Keymaster({
      approvals,
      ledger,
      providers: [provider],
    });

    // 1. Forged approvalId
    const forged = await keymaster.checkout({
      runId: 'run-1',
      approvalId: 'non-existent-id',
      gatedSecret: secretKey,
      turnId: 'turn-1',
    });
    assert.equal(forged.ok, false);
    assert.equal(forged.status, 404);
    assert.equal(forged.error, 'approval_not_found');

    // 2. Hash mismatch
    const badHash = await keymaster.checkout({
      runId: 'run-1',
      approvalId: 'app-valid',
      gatedSecret: secretKey,
      turnId: 'turn-1',
      proofHash: 'forged-hash-xyz',
    });
    assert.equal(badHash.ok, false);
    assert.equal(badHash.status, 403);
    assert.equal(badHash.error, 'proof_hash_mismatch');
  });

  it('S1: an approval releases only the secret it names, for the exact request approved', async () => {
    const ledger = new MemoryLedger();
    const approvals = new MockApprovalStore();
    const other = 'OTHER_SECRET';
    const add = (approvalId: string, over: Partial<Approval>) =>
      approvals.add({ approvalId, runId: 'run-1', agentId: 'agent-1', route: 'keymaster', tool: `checkout:${secretKey}`, argsSha256: 'h', state: 'approved', requestedAt: new Date().toISOString(), ...over });
    add('other-tool', { route: 'calendar', tool: 'create_event' });
    add('other-route', { route: 'calendar' });
    add('other-secret', { tool: `checkout:${other}` });
    add('held', { kind: 'held' });
    add('right', {});
    add('no-hash', { argsSha256: '' });
    const keymaster = new Keymaster({
      approvals,
      ledger,
      providers: [provider],
      getAgent: () => ({ id: 'agent-1', gated: [secretKey, other] }),
      getRun: () => ({ runId: 'run-1', agentId: 'agent-1', state: 'RUNNING' }),
    });
    const ask = (approvalId: string, proofHash?: string) => keymaster.checkout({ runId: 'run-1', approvalId, gatedSecret: secretKey, turnId: 't', ...(proofHash ? { proofHash } : {}) });
    for (const id of ['other-tool', 'other-route', 'other-secret', 'held']) {
      const r = await ask(id, 'h');
      assert.deepEqual([r.ok, r.status, !r.ok && r.error], [false, 403, 'approval_scope_mismatch'], id);
      assert.equal(approvals.get(id)?.state, 'approved', 'a refused approval is not used up');
    }
    const bare = await ask('right');
    assert.deepEqual([bare.status, !bare.ok && bare.error], [403, 'proof_hash_required']);
    const unproven = await ask('no-hash', 'h');
    assert.deepEqual([unproven.status, !unproven.ok && unproven.error], [403, 'proof_hash_mismatch']);
    assert.equal((await ask('right', 'h')).ok, true);
    assert.equal(ledger.query().filter((e) => e.action === 'KEYMASTER_CHECKOUT_DENIED').length, 6);
  });

  it('S1: an agent that declares no gated secret gets none', async () => {
    const approvals = new MockApprovalStore();
    approvals.add({ approvalId: 'a', runId: 'run-1', agentId: 'agent-1', route: 'keymaster', tool: `checkout:${secretKey}`, argsSha256: 'h', state: 'approved', requestedAt: new Date().toISOString() });
    const keymaster = new Keymaster({ approvals, ledger: new MemoryLedger(), providers: [provider], getAgent: () => ({ id: 'agent-1' }), getRun: () => ({ runId: 'run-1', agentId: 'agent-1', state: 'RUNNING' }) });
    const r = await keymaster.checkout({ runId: 'run-1', approvalId: 'a', gatedSecret: secretKey, turnId: 't', proofHash: 'h' });
    assert.deepEqual([r.status, !r.ok && r.error], [403, 'secret_not_gated']);
  });

  it('rejects checkout of secrets not classified as gated', async () => {
    const ledger = new MemoryLedger();
    const approvals = new MockApprovalStore();

    approvals.add({
      approvalId: 'app-ungated',
      runId: 'run-1',
      agentId: 'agent-1',
      route: 'keymaster',
      tool: 'checkout:UNGATED_SECRET',
      argsSha256: 'h',
      state: 'approved',
      requestedAt: new Date().toISOString(),
    });

    const keymaster = new Keymaster({
      approvals,
      ledger,
      providers: [provider],
      getAgent: () => ({ id: 'agent-1', gated: [secretKey], ungated: ['UNGATED_SECRET'] }),
      getRun: () => ({ runId: 'run-1', agentId: 'agent-1', state: 'RUNNING' }),
    });

    const result = await keymaster.checkout({
      runId: 'run-1',
      approvalId: 'app-ungated',
      gatedSecret: 'UNGATED_SECRET',
      turnId: 'turn-1',
      proofHash: 'h',
    });

    assert.equal(result.ok, false);
    assert.equal(result.status, 403);
    assert.equal(result.error, 'secret_not_gated');
  });

  it('tracks and revokes active leases', async () => {
    const ledger = new MemoryLedger();
    const approvals = new MockApprovalStore();

    approvals.add({
      approvalId: 'app-lease',
      runId: 'run-1',
      agentId: 'agent-1',
      route: 'keymaster',
      tool: `checkout:${secretKey}`,
      argsSha256: 'h',
      state: 'approved',
      requestedAt: new Date().toISOString(),
    });

    const keymaster = new Keymaster({
      approvals,
      ledger,
      providers: [provider],
      leaseTtlMs: 10_000,
    });

    const res = await keymaster.checkout({
      runId: 'run-1',
      approvalId: 'app-lease',
      gatedSecret: secretKey,
      turnId: 'turn-1',
      proofHash: 'h',
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;

    const leaseId = res.lease.leaseId;
    assert.ok(keymaster.getLease(leaseId));
    assert.equal(keymaster.getLease(leaseId)?.secretName, secretKey);

    // Revoke lease
    assert.equal(keymaster.revokeLease(leaseId), true);
    assert.equal(keymaster.getLease(leaseId), undefined);
  });

  it('executes gated dispatch injecting the credential without leaking secret', async () => {
    const receivedHeaders: Record<string, string | string[] | undefined> = {};
    const server = createServer((req, res) => {
      Object.assign(receivedHeaders, req.headers);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', authorized: true }));
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as { port: number }).port;
    const targetUrl = `http://127.0.0.1:${port}/gated-action`;

    try {
      const ledger = new MemoryLedger();
      const approvals = new MockApprovalStore();

      approvals.add({
        approvalId: 'app-dispatch',
        runId: 'run-1',
        agentId: 'agent-1',
        route: 'keymaster',
        tool: `checkout:${secretKey}`,
        argsSha256: 'h-dispatch',
        state: 'approved',
        requestedAt: new Date().toISOString(),
      });

      const keymaster = new Keymaster({
        approvals,
        ledger,
        providers: [provider],
      });

      const dispatchRes = await keymaster.dispatchGated({
        runId: 'run-1',
        approvalId: 'app-dispatch',
        gatedSecret: secretKey,
        turnId: 'turn-dispatch',
        proofHash: 'h-dispatch',
        targetUrl,
        method: 'POST',
        headers: { 'X-Custom-Header': 'factory-test' },
        body: JSON.stringify({ action: 'do_privileged_thing' }),
      });

      assert.equal(dispatchRes.ok, true);
      if (!dispatchRes.ok) return;

      assert.equal(dispatchRes.status, 200);
      assert.deepEqual(JSON.parse(dispatchRes.body), { status: 'ok', authorized: true });
      assert.equal(receivedHeaders['authorization'], `Bearer ${secretVal}`);
      assert.equal(receivedHeaders['x-custom-header'], 'factory-test');

      // Ledger recorded KEYMASTER_CHECKOUT
      const events = ledger.query();
      assert.equal(events.length, 1);
      assert.equal(events[0].action, 'KEYMASTER_CHECKOUT');
      assert.equal(events[0].gatedSecret, secretKey);
    } finally {
      server.close();
    }
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BudgetHolds, estimateInputTokens, type Payer } from './holds.js';

const price = { inputPerMTok: 1, outputPerMTok: 10 };
const payer = (p: Partial<Payer> = {}): Payer => ({ runId: 'r1', agentId: 'a', limits: { perDay: 1 }, spend: { run: 0, day: 0, month: 0 }, asOf: 0, ...p });
const call = (o: object = {}) => ({ price, inputTokens: 0, maxTokens: 10_000, lower: true, limited: true, ...o });

describe('E4 budget holds', () => {
  it('holds the estimate, lowers the output limit to fit, then refuses', () => {
    const h = new BudgetHolds();
    const p = payer();
    for (let i = 0; i < 9; i++) assert.deepEqual(h.open(p).fit(p, call()), { ok: true, maxTokens: 10_000 });
    assert.deepEqual(h.open(p).fit(p, call({ inputTokens: 50_000 })), { ok: true, maxTokens: 5_000 });
    const r = h.open(p).fit(p, call());
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.window, 'perDay');
  });
  it('never lowers below 1,024 tokens, nor when the caller’s format does not allow it', () => {
    const p = payer({ limits: { perRun: 0.01 } });
    assert.equal(new BudgetHolds().open(p).fit(p, call()).ok, false, '1,000 tokens fit');
    assert.deepEqual(new BudgetHolds().open(p).fit(p, call({ maxTokens: 900 })), { ok: true, maxTokens: 900 });
    const q = payer({ limits: { perRun: 0.05 } });
    assert.equal(new BudgetHolds().open(q).fit(q, call({ lower: false })).ok, false);
  });
  it('release frees it; settle keeps the actual cost until the row is accepted', () => {
    let now = 100;
    const h = new BudgetHolds(8, () => now);
    const p = payer({ asOf: 100 });
    const a = h.open(p);
    a.fit(p, call());
    a.release();
    assert.equal(h.pending(p).pendingUsd, 0);
    const b = h.open(p);
    b.fit(p, call());
    const s = b.settle(0.02);
    b.release();
    assert.equal(h.pending(p).pendingUsd, 0.02);
    now = 200;
    s.accepted();
    assert.equal(h.pending(p).pendingUsd, 0.02, 'this spend was read before the row was accepted');
    assert.equal(h.pending(payer({ asOf: 201 })).pendingUsd, 0, 'this one includes it');
  });
  it('several provider calls in a row stay counted together', () => {
    const h = new BudgetHolds();
    const p = payer();
    const a = h.open(p);
    a.fit(p, call());
    a.used(0.03);
    a.fit(p, call());
    assert.ok(Math.abs(h.pending(p).pendingUsd - 0.13) < 1e-9);
    a.used(undefined);
    assert.ok(Math.abs(h.pending(p).pendingUsd - 0.13) < 1e-9, 'an unknown cost keeps its estimate');
  });
  it('another run of the same payer counts in the day, not in this run; a helper counts in both', () => {
    const h = new BudgetHolds();
    const other = payer({ runId: 'r2' });
    h.open(other).fit(other, call());
    assert.deepEqual(h.pending(payer()), { pendingUsd: 0.1, pendingRunUsd: 0 });
    const helper = payer({ runId: 'h1', agentId: 'helper', helperOf: 'a' });
    h.open(helper).fit(helper, call());
    assert.deepEqual(h.pending(payer()), { pendingUsd: 0.2, pendingRunUsd: 0.1 });
    assert.deepEqual(h.pending(helper), { pendingUsd: 0.2, pendingRunUsd: 0.2 });
    assert.deepEqual(h.pending(payer({ agentId: 'b' })), { pendingUsd: 0, pendingRunUsd: 0 });
  });
  it('limits calls in flight per run', () => {
    const h = new BudgetHolds(2);
    const one = h.enter('r')!;
    assert.ok(h.enter('r'));
    assert.equal(h.enter('r'), undefined);
    assert.ok(h.enter('other'));
    one();
    one();
    assert.ok(h.enter('r'));
    assert.equal(h.enter('r'), undefined);
  });
  it('estimates input from text, counts an image flat, and allows for input it cannot see', () => {
    assert.ok(estimateInputTokens({ messages: [{ role: 'user', content: 'x'.repeat(30_000) }] }) >= 10_000);
    const img = estimateInputTokens({ content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(900_000)}` } }] });
    assert.ok(img >= 5_000 && img < 6_000, String(img));
    assert.ok(estimateInputTokens({ previous_response_id: 'resp_1', input: 'x' }) > 100_000);
  });
});

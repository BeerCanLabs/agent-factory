import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScheduleStore } from '@beercanlabs/factory-timekeeper';
import { ModelStore } from './models.js';
import {
  FINLEY_RATE_CRON,
  FINLEY_RATE_SCHEDULE_ID,
  ensureFinleyRateSchedule,
  refreshEnabledModelRates,
} from './finley-rates.js';

describe('Chuck Finley weekly model-rate job', () => {
  it('is created enabled, once, on a weekly Monday schedule', () => {
    const store = new ScheduleStore();
    const first = ensureFinleyRateSchedule(store);
    assert.equal(first.id, FINLEY_RATE_SCHEDULE_ID);
    assert.equal(first.agentId, 'finley');
    assert.equal(first.cron, FINLEY_RATE_CRON);
    assert.equal(first.enabled, true);
    store.save({ ...first, enabled: false });
    const again = ensureFinleyRateSchedule(store);
    assert.equal(again.enabled, false, 'a later disable is kept');
    assert.equal(store.list().filter((s) => s.id === FINLEY_RATE_SCHEDULE_ID).length, 1);
  });

  it('updates every enabled model that has a current published rate and leaves personal BYOM alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'finley-rates-'));
    try {
      const models = new ModelStore(join(dir, 'catalog.json'));
      models.admit({ name: 'gpt-4o', provider: 'openai', id: 'gpt-4o', price: { inputPerMTok: 1, outputPerMTok: 1 } });
      models.admit({ name: 'custom-lab', provider: 'custom', id: 'custom-lab-unknown', price: { inputPerMTok: 9, outputPerMTok: 9 } });
      models.admitSubscription({
        name: 'personal-byom',
        provider: 'openai',
        id: 'gpt-4o',
        connection: 'sub_personal',
        templateId: 'openai',
        scope: 'personal',
        ownerPrincipalId: 'user:ada',
        price: { inputPerMTok: 0, outputPerMTok: 0 },
        actor: 'admin',
      });
      const rows: Array<Record<string, unknown>> = [];
      const result = refreshEnabledModelRates({ modelStore: models, ledger: { append: (row) => rows.push(row) } }, new Date('2026-12-20T00:00:00.000Z'));
      assert.deepEqual(result.updated, ['gpt-4o']);
      assert.ok(result.skipped.includes('custom-lab'));
      assert.ok(result.skipped.includes('personal-byom'));
      assert.deepEqual(models.listOffered().find((m) => m.name === 'gpt-4o')?.price, { inputPerMTok: 2.5, outputPerMTok: 10 });
      assert.deepEqual(models.listOffered().find((m) => m.name === 'custom-lab')?.price, { inputPerMTok: 9, outputPerMTok: 9 });
      assert.deepEqual(models.listOffered().find((m) => m.name === 'personal-byom')?.price, { inputPerMTok: 0, outputPerMTok: 0 });
      assert.ok(rows.some((r) => r.action === 'MODEL_PRICING_UPDATED' && r.model === 'gpt-4o' && r.actor === 'agent:finley'));
      assert.ok(rows.some((r) => r.action === 'MODEL_RATES_REFRESHED'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

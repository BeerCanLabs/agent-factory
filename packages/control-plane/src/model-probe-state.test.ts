import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { readModelProbe, recordModelProbe } from './model-probe-state.js';

describe('model probe state record (E5-S3)', () => {
  it('holds time and success for a model', () => {
    const policies = new PolicyStore();
    const now = new Date('2026-01-02T03:04:05.000Z');
    recordModelProbe(policies, 'm1', { ok: true, code: 200 }, now);
    assert.deepEqual(readModelProbe(policies, 'm1'), { model: 'm1', at: '2026-01-02T03:04:05.000Z', ok: true, code: 200 });
  });

  it('holds a failure code and overwrites the previous record for the same model only', () => {
    const policies = new PolicyStore();
    recordModelProbe(policies, 'm1', { ok: true, code: 200 }, new Date('2026-01-01T00:00:00.000Z'));
    recordModelProbe(policies, 'm2', { ok: true, code: 200 }, new Date('2026-01-01T00:00:00.000Z'));
    recordModelProbe(policies, 'm1', { ok: false, code: 503 }, new Date('2026-01-02T00:00:00.000Z'));
    assert.equal(readModelProbe(policies, 'm1')?.ok, false);
    assert.equal(readModelProbe(policies, 'm1')?.code, 503);
    assert.equal(readModelProbe(policies, 'm2')?.ok, true);
  });

  it('returns undefined for a model never probed, and never matches an agent policy', () => {
    const policies = new PolicyStore();
    policies.set('m1', { routes: [] });
    assert.equal(readModelProbe(policies, 'm1'), undefined);
    assert.equal(readModelProbe(policies, 'nope'), undefined);
  });

  it('stores only model, time, ok and code (no output)', () => {
    const policies = new PolicyStore();
    recordModelProbe(policies, 'm1', { ok: true, code: 200, content: 'secret text' } as never, new Date());
    const ids = policies.ids().filter((id) => id.startsWith('__'));
    assert.equal(ids.length, 1);
    assert.ok(!JSON.stringify(policies.get(ids[0]!)).includes('secret text'));
  });

  it('has no write path outside the probe route: only app.ts imports the writer, once called', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const srcDir = dir.endsWith('dist') ? join(dir, '..', 'src') : dir;
    const importers = readdirSync(srcDir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'model-probe-state.ts')
      .filter((f) => /\brecordModelProbe\b/.test(readFileSync(join(srcDir, f), 'utf8')));
    assert.deepEqual(importers, ['app.ts']);
    const calls = readFileSync(join(srcDir, 'app.ts'), 'utf8').match(/\brecordModelProbe\(/g) ?? [];
    assert.ok(calls.length >= 1);
    const app = readFileSync(join(srcDir, 'app.ts'), 'utf8');
    const start = app.indexOf("path === '/api/v1/models/probe'");
    const end = app.indexOf('/api/v1/models/internal/catalog');
    assert.equal((app.slice(start, end).match(/\brecordModelProbe\(/g) ?? []).length, calls.length, 'every call is inside the probe route');
  });
});

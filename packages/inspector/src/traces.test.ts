import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pruneTraces, traceConfigFromEnv, writeTrace } from './traces.js';

describe('prompt traces: off by default, redacted, pruned', () => {
  it('is disabled unless FACTORY_TRACE_PROMPTS is truthy and a directory is known', () => {
    assert.equal(traceConfigFromEnv({}).enabled, false);
    assert.equal(traceConfigFromEnv({ FACTORY_TRACE_PROMPTS: 'true' }).enabled, false, 'no directory');
    const cfg = traceConfigFromEnv({ FACTORY_TRACE_PROMPTS: 'on', FACTORY_TRACE_DIR: '/nonexistent', FACTORY_TRACE_TTL_SECONDS: '60' });
    assert.deepEqual(cfg, { enabled: true, ttlMs: 60_000, dir: join('/nonexistent', 'traces') });
  });

  it('writes nothing when disabled', async () => {
    const cfg = { enabled: false, ttlMs: 1000, dir: join(tmpdir(), 'never-created') };
    assert.equal(await writeTrace(cfg, { timestamp: '2026-10-08T00:00:00.000Z', requestId: 'r1', kind: 'llm' }), null);
  });

  it('S1 redacts the secrets it is given and keeps the request id out of the path traversal', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'trace-')), 'traces');
    const path = await writeTrace(
      { enabled: true, ttlMs: 0, dir },
      { timestamp: '2026-10-08T00:00:00.000Z', requestId: '../../evil/r1', kind: 'llm', request: { key: 'sk-secret-value' } },
      ['sk-secret-value'],
    );
    assert.ok(path && path.startsWith(dir), path ?? 'no path');
    assert.ok(!readFileSync(path, 'utf8').includes('sk-secret-value'));
    assert.deepEqual(readdirSync(dir).length, 1);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  });

  it('prunes files older than the ttl and leaves newer ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trace-'));
    const old = join(dir, 'old.json');
    const fresh = join(dir, 'fresh.json');
    writeFileSync(old, '{}');
    writeFileSync(fresh, '{}');
    const now = Date.now();
    utimesSync(old, new Date(now - 10_000), new Date(now - 10_000));
    assert.equal(await pruneTraces(dir, 5_000, now), 1);
    assert.deepEqual(readdirSync(dir), ['fresh.json']);
    assert.equal(await pruneTraces(dir, 0, now), 0, 'a zero ttl never prunes');
  });

  it('an old trace goes although its agent never runs again', async () => {
    const root = mkdtempSync(join(tmpdir(), 'trace-'));
    const old = join(root, 'traces', 'gone-agent', 'x.json');
    mkdirSync(join(root, 'traces', 'gone-agent'), { recursive: true });
    writeFileSync(old, '{}');
    const then = new Date(Date.now() - 3_600_000);
    utimesSync(old, then, then);
    traceConfigFromEnv({ FACTORY_TRACE_PROMPTS: 'on', FACTORY_TRACE_DIR: root, FACTORY_TRACE_TTL_SECONDS: '60' });
    for (let i = 0; i < 100 && readdirSync(join(root, 'traces', 'gone-agent')).length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(readdirSync(join(root, 'traces', 'gone-agent')), []);
  });

  it('writing does not read the directory, never rejects, and what a call pays is the same at 5,000 files', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'trace-')), 'traces', 'ada');
    mkdirSync(dir, { recursive: true });
    const cfg = { enabled: true, ttlMs: 60_000, dir };
    const cost = async () => {
      let sum = 0;
      for (let i = 0; i < 50; i++) {
        const t = performance.now();
        const p = writeTrace(cfg, { timestamp: new Date().toISOString(), requestId: `r${Math.random()}`, kind: 'llm', request: 'x'.repeat(10_000) });
        sum += performance.now() - t;
        await p;
      }
      return sum / 50;
    };
    const empty = await cost();
    for (let i = 0; i < 5000; i++) writeFileSync(join(dir, `f${i}.json`), '{}');
    const full = await cost();
    assert.ok(full < empty + 1, `${empty.toFixed(3)} ms, then ${full.toFixed(3)} ms`);
    const err = console.error;
    console.error = () => {};
    try {
      assert.equal(await writeTrace({ ...cfg, dir: join(dir, 'f1.json', 'x') }, { timestamp: 't', requestId: 'r', kind: 'llm' }), null);
    } finally {
      console.error = err;
    }
  });
});

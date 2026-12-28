// DESIGN_AUTHORITY.md §6.10 and §6.13: the control plane's own state outlives a damaged file, a restart and its own growth.
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FileRunStore, isTerminal, MemoryRunStore, type Run } from '@beercanlabs/factory-property-manager';
import { read } from './support.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'engine-'));

/** The stores this rule covers so far; GAP-518 lists the rest. */
const WHOLE_FILE_STORES = [
  'packages/timekeeper/src/schedules.ts', 'packages/registrar/src/registry.ts', 'packages/registrar/src/systems.ts', 'packages/property-manager/src/runs.ts', 'packages/ledger/src/segment.ts',
];

describe('R2 state files are replaced whole and never read as empty', () => {
  it('R2 the covered stores write only through the shared helper', () => {
    for (const f of WHOLE_FILE_STORES) assert.doesNotMatch(read(f), /\bwriteFileSync\b/, `${f} writes a file in place`);
  });

  it('R2 one damaged run record does not stop the start; a live run is read from its previous copy; the file is kept', () => {
    const dir = tmp();
    const error = mock.method(console, 'error', () => {});
    try {
      const store = new FileRunStore(dir);
      const live = store.create({ agentId: 'ada', state: 'QUEUED', actor: 'x', trigger: 'api' });
      store.update(live.runId, { state: 'WORKING' });
      const done = store.create({ agentId: 'ada', state: 'QUEUED', actor: 'x', trigger: 'api' });
      store.update(done.runId, { state: 'DONE' });
      const fine = store.create({ agentId: 'bob', state: 'DONE', actor: 'x', trigger: 'api' });
      assert.equal(existsSync(join(dir, `${done.runId}.json.prev`)), false, 'a finished run keeps one file');
      for (const r of [live, done]) writeFileSync(join(dir, `${r.runId}.json`), '{"runId":');
      const again = new FileRunStore(dir);
      assert.equal(again.get(live.runId)?.state, 'QUEUED');
      assert.equal(again.get(done.runId), undefined);
      assert.equal(again.get(fine.runId)?.state, 'DONE');
      again.update(live.runId, { state: 'FAILED' });
      assert.equal(readFileSync(join(dir, `${live.runId}.json`), 'utf8'), '{"runId":', 'not written over');
      assert.ok(readdirSync(dir).every((n) => !n.endsWith('.tmp')));
    } finally {
      error.mock.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('run lists (GAP-515)', () => {
  it('the kept indexes give what a scan of every run gives', () => {
    const store = new MemoryRunStore();
    const states = ['QUEUED', 'WORKING', 'DONE', 'FAILED'] as const;
    let x = 7;
    const next = (n: number) => (x = (x * 1103515245 + 12345) & 0x7fffffff) % n;
    const ids: string[] = [];
    for (let i = 0; i < 2000; i++) {
      if (!ids.length || next(3) === 0) ids.push(store.create({ agentId: `a${next(5)}`, state: states[next(4)], actor: 'x', trigger: 'api' }).runId);
      else store.update(ids[next(ids.length)], { state: states[next(4)] });
    }
    const all = ids.map((id) => store.get(id)!);
    const key = (rs: Array<{ runId: string }>) => rs.map((r) => r.runId).sort();
    for (const agentId of [undefined, 'a0', 'a4', 'none']) {
      for (const active of [false, true]) {
        const want = all.filter((r) => (!agentId || r.agentId === agentId) && (!active || !isTerminal(r.state)));
        const got = store.list({ agentId, active });
        assert.deepEqual(key(got), key(want));
        assert.ok(got.every((r, i) => i === 0 || got[i - 1].createdAt <= r.createdAt), 'oldest first');
      }
    }
  });
});

describe('R1 finished runs are archived, never deleted', () => {
  const T = '2026-12-20T00:00:00.000Z';
  const put = (dir: string, over: Partial<Run>) => {
    const run = { runId: randomUUID(), agentId: 'ada', state: 'DONE', actor: 'x', trigger: 'api', createdAt: T, updatedAt: T, ...over } as Run;
    writeFileSync(join(dir, `${run.runId}.json`), JSON.stringify(run));
    return run;
  };

  it('old finished runs leave the store and can still be read; last month\'s, live and damaged ones stay', async () => {
    const dir = tmp();
    const error = mock.method(console, 'error', () => {});
    try {
      const old = [put(dir, { updatedAt: '2026-10-31T23:00:00.000Z' }), put(dir, { updatedAt: '2026-09-02T00:00:00.000Z', state: 'FAILED' })];
      const stay = [put(dir, { updatedAt: '2026-11-01T00:00:00.000Z' }), put(dir, { updatedAt: '2026-08-01T00:00:00.000Z', state: 'WORKING' }), put(dir, {})];
      writeFileSync(join(dir, 'broken.json'), '{');
      const store = await FileRunStore.open(dir);
      assert.equal(store.list().length, 5);
      assert.equal(await store.archive(new Date(T)), 2);
      assert.equal(await store.archive(new Date(T)), 0);
      for (const s of [store, await FileRunStore.open(dir), new FileRunStore(dir)]) {
        assert.deepEqual(s.list().map((r) => r.runId).sort(), stay.map((r) => r.runId).sort());
        for (const r of [...old, ...stay]) assert.deepEqual(s.get(r.runId), r);
        assert.equal(s.get(randomUUID()), undefined);
        assert.equal(s.get('../../etc/passwd'), undefined);
      }
      assert.equal(readFileSync(join(dir, 'broken.json'), 'utf8'), '{');

      // A move cut short leaves the document beside its archived copy; the next one finishes it.
      writeFileSync(join(dir, `${old[0].runId}.json`), JSON.stringify(old[0]));
      const again = await FileRunStore.open(dir);
      assert.equal(await again.archive(new Date(T)), 1);
      assert.deepEqual(again.get(old[0].runId), old[0]);
      again.update(old[0].runId, { result: 'late' });
      assert.equal((await FileRunStore.open(dir)).get(old[0].runId)?.result, 'late');
    } finally {
      error.mock.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

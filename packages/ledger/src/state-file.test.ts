import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateDir, StateFile, StateFileDamagedError, writeFileAtomic, writeFileOnce } from './state-file.js';

const quiet = { report: () => undefined };
const inDir = async (fn: (dir: string) => void | Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), 'state-file-'));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe('R2 a damaged file is never read as empty', () => {
  it('writes whole, keeps the previous copy and leaves no temporary file', () =>
    inDir((dir) => {
      const f = new StateFile<number[]>(join(dir, 'sub', 'a.json'));
      assert.equal(f.read(), undefined);
      f.write([1]);
      f.write([1, 2]);
      assert.deepEqual(new StateFile(f.path).read(), [1, 2]);
      assert.deepEqual(JSON.parse(readFileSync(`${f.path}.prev`, 'utf8')), [1]);
      assert.deepEqual(readdirSync(join(dir, 'sub')).sort(), ['a.json', 'a.json.prev']);
    }));

  it('damaged: keeps the file, serves the previous copy, reports, and refuses changes', () =>
    inDir((dir) => {
      const path = join(dir, 'a.json');
      const f = new StateFile<number[]>(path);
      f.write([1]);
      f.write([1, 2]);
      writeFileSync(path, '[1,2');
      const said: string[] = [];
      const again = new StateFile<number[]>(path, { report: (m) => said.push(m) });
      assert.deepEqual(again.read(), [1]);
      assert.equal(said.length, 1);
      assert.ok(again.damaged);
      assert.throws(() => again.write([9]), StateFileDamagedError);
      assert.equal(readFileSync(path, 'utf8'), '[1,2', 'the damaged file is untouched');
      assert.deepEqual(JSON.parse(readFileSync(`${path}.prev`, 'utf8')), [1], 'and so is the previous copy');
      again.remove();
      assert.deepEqual(readdirSync(dir), ['a.json.damaged'], 'removing the record still keeps the damaged file');
    }));

  it('damaged with no previous copy, or the wrong shape, is damage too, never empty', () =>
    inDir((dir) => {
      const path = join(dir, 'a.json');
      writeFileSync(path, '');
      const empty = new StateFile(path, quiet);
      assert.equal(empty.read(), undefined);
      assert.throws(() => empty.write([]), StateFileDamagedError);
      writeFileSync(path, '{}');
      const shaped = new StateFile(path, { ...quiet, parse: (raw) => { if (!Array.isArray(raw)) throw new Error('not a list'); return raw; } });
      shaped.read();
      assert.match(shaped.damaged ?? '', /not a list/);
    }));

  it('missing with its previous copy still there is an interrupted write, not an empty store; removed on purpose stays gone', () =>
    inDir((dir) => {
      const path = join(dir, 'a.json');
      const f = new StateFile<number[]>(path, quiet);
      f.write([1]);
      f.write([1, 2]);
      rmSync(path);
      const again = new StateFile<number[]>(path, quiet);
      assert.deepEqual(again.read(), [1]);
      again.write([1, 3]);
      assert.deepEqual(new StateFile<number[]>(path, quiet).read(), [1, 3]);
      again.remove();
      assert.equal(new StateFile<number[]>(path, quiet).read(), undefined);
    }));

  it('a repaired file is accepted when it is read again', () =>
    inDir((dir) => {
      const path = join(dir, 'a.json');
      writeFileSync(path, '[');
      const f = new StateFile<number[]>(path, quiet);
      f.read();
      writeFileSync(path, '[3]');
      assert.deepEqual(f.read(), [3]);
      f.write([4]);
    }));

  it('sets the mode asked for', () =>
    inDir((dir) => {
      writeFileAtomic(join(dir, 'p'), 'x', { mode: 0o600 });
      assert.equal(statSync(join(dir, 'p')).mode & 0o777, 0o600);
    }));

  it('a process killed while writing leaves a whole file', () =>
    inDir(async (dir) => {
      const path = join(dir, 'a.json');
      const src = new URL('./state-file.ts', import.meta.url).href;
      for (let round = 0; round < 4; round++) {
        const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
          `import { StateFile } from ${JSON.stringify(src)}; const f = new StateFile(${JSON.stringify(path)}, { sync: false }); f.read();
           for (let i = 0; ; i++) { f.write(Array(20000).fill(i)); if (i === 3) console.log('go'); }`], { stdio: ['ignore', 'pipe', 'inherit'] });
        await new Promise<void>((r) => child.stdout.once('data', () => r()));
        await new Promise((r) => setTimeout(r, 5 + round * 7));
        const gone = new Promise((r) => child.once('exit', r));
        child.kill('SIGKILL');
        await gone;
        for (const p of [path, `${path}.prev`]) {
          const v = JSON.parse(readFileSync(p, 'utf8')) as number[];
          assert.equal(v.length, 20000);
          assert.ok(v.every((n) => n === v[0]));
        }
      }
    }));
});

describe('R2 a directory of records', () => {
  it('one damaged record reads as its previous copy and refuses changes; the others go on', () =>
    inDir((dir) => {
      const parse = (raw: unknown, name: string) => {
        if ((raw as { id?: unknown })?.id !== name) throw new Error('wrong name');
        return raw as { id: string; n: number };
      };
      const d = new StateDir(join(dir, 'records'), { ...quiet, parse });
      assert.deepEqual(d.load(), new Map(), 'no directory is no records');
      for (const n of [1, 2]) for (const id of ['a', 'b', 'c']) d.write(id, { id, n });
      d.write('new', { id: 'new', n: 1 });
      writeFileSync(join(dir, 'records', 'a.json'), '{');
      writeFileSync(join(dir, 'records', 'b.json'), JSON.stringify({ id: 'other', n: 9 }));
      writeFileSync(join(dir, 'records', 'new.json'), '');
      const again = new StateDir(join(dir, 'records'), { ...quiet, parse });
      const got = again.load();
      assert.deepEqual([...got].map(([k, v]) => [k, v.n]), [['a', 1], ['b', 1], ['c', 2]]);
      assert.deepEqual(again.damaged().sort(), ['a', 'b', 'new']);
      for (const id of ['a', 'b', 'new']) {
        assert.throws(() => again.assertWritable(id), StateFileDamagedError);
        assert.throws(() => again.write(id, { id, n: 3 }), StateFileDamagedError);
      }
      again.write('c', { id: 'c', n: 3 });
      again.remove('a');
      assert.equal(again.isDamaged('a'), false);
      assert.equal(readFileSync(join(dir, 'records', 'a.json.damaged'), 'utf8'), '{', 'removing it keeps the damaged file aside');
      assert.deepEqual([...new StateDir(join(dir, 'records'), { ...quiet, parse }).load().keys()], ['b', 'c']);
    }));

  it('a document that is never replaced is written once, whole, and its permissions reach the previous copy too', () =>
    inDir((dir) => {
      const path = join(dir, 'v', '1.json');
      writeFileOnce(path, 'one');
      assert.throws(() => writeFileOnce(path, 'two'), { code: 'EEXIST' });
      assert.equal(readFileSync(path, 'utf8'), 'one');
      assert.deepEqual(readdirSync(join(dir, 'v')), ['1.json']);
      const f = new StateFile<number>(join(dir, 'private.json'), { mode: 0o600 });
      f.write(1);
      f.write(2);
      for (const p of [f.path, `${f.path}.prev`]) assert.equal(statSync(p).mode & 0o077, 0);
    }));
});

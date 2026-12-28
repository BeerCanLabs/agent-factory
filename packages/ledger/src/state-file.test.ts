import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateFile, StateFileDamagedError, writeFileAtomic } from './state-file.js';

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

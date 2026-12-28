import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { parts } from './run-tests.mjs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const all = parts();
const commands = Object.values(all).flat().map((c) => c.join(' '));

it('§6.7 the parts run every package’s tests once, the split package’s files included', () => {
  const pkgs = readdirSync(new URL('../../packages/', import.meta.url)).flatMap((d) => { try { return [JSON.parse(read(`packages/${d}/package.json`))]; } catch { return []; } }).filter((p) => p.scripts?.test);
  assert.ok(pkgs.length > 10);
  for (const p of pkgs) {
    const whole = commands.filter((c) => c === `npm test -w ${p.name}`).length;
    const files = commands.filter((c) => c.startsWith(`npm exec -w ${p.name} -- tsx --test `)).flatMap((c) => c.split(' tsx --test ')[1].split(' '));
    if (whole) assert.deepEqual([whole, files.length], [1, 0], p.name);
    else assert.deepEqual(files.sort(), p.scripts.test.replace('tsx --test ', '').trim().split(/\s+/).sort(), p.name);
  }
});

it('§6.7 the parts run every other command of `npm test` and every Terraform test file once', () => {
  for (const c of JSON.parse(read('package.json')).scripts.test.split(' && ').slice(2)) assert.equal(commands.filter((x) => x === c).length, 1, c);
  for (const zone of ['aws', 'gcp']) {
    let files = [];
    try { files = readdirSync(new URL(`../../landing-zones/${zone}/tests/`, import.meta.url)).filter((f) => f.endsWith('.tftest.hcl')); } catch { assert.notEqual(zone, 'aws'); }
    for (const f of files) assert.equal(commands.filter((c) => c.startsWith(`terraform -chdir=landing-zones/${zone} test `) && c.split(' ').includes(`-filter=tests/${f}`)).length, 1, f);
    assert.ok(commands.includes(`terraform -chdir=landing-zones/${zone} validate`));
  }
});

it('§6.7 ci.yml runs every part, and the required check waits for all of them', () => {
  const ci = read('.github/workflows/ci.yml');
  const matrix = /part: \[([^\]]+)\]/.exec(ci)[1].split(',').map((s) => s.trim());
  assert.deepEqual(matrix.sort(), Object.keys(all).sort());
  assert.match(ci, /^ {2}test:\n(?: {4}#[^\n]*\n)* {4}if: always\(\)\n {4}needs: \[parts, checks\]$/m);
  assert.match(ci, /needs\.parts\.result.*needs\.checks\.result|PARTS: \$\{\{ needs\.parts\.result \}\}\n\s+CHECKS: \$\{\{ needs\.checks\.result \}\}/);
});

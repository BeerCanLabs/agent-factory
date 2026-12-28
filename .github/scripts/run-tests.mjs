#!/usr/bin/env node
/**
 * Runs one part of the test suite, so CI can run the parts at the same time (DESIGN_AUTHORITY.md §6.7). The parts together
 * are exactly what `npm test` and `terraform test` run: they are worked out from the same package.json scripts and test
 * folders, so a new test joins a part by itself. run-tests.test.mjs checks that nothing is left out or run twice.
 *
 *   node .github/scripts/run-tests.mjs <part>      node .github/scripts/run-tests.mjs --list
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** The package whose tests take longest, and how many parts it is split into. */
const SPLIT = { package: 'control-plane', parts: 2 };
const TERRAFORM = { aws: 2, gcp: 1 };

/** Every part: name -> the commands it runs, each an argument list. */
export function parts(root = ROOT) {
  const out = {};
  const packages = readdirSync(join(root, 'packages')).filter((d) => existsSync(join(root, 'packages', d, 'package.json')))
    .map((dir) => ({ dir, pkg: JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8')) })).filter(({ pkg }) => pkg.scripts?.test);
  for (const { dir, pkg } of packages) {
    if (dir !== SPLIT.package) { (out.packages ??= []).push(['npm', 'test', '-w', pkg.name]); continue; }
    const m = /^tsx --test ((?:[\w./*-]+ ?)+)$/.exec(pkg.scripts.test);
    if (!m) throw new Error(`packages/${dir}: its test script is no longer "tsx --test <files>", so it cannot be split`);
    const files = m[1].trim().split(/\s+/);
    for (let i = 1; i <= SPLIT.parts; i++) out[`${dir}-${i}`] = [['npm', 'exec', '-w', pkg.name, '--', 'tsx', '--test', ...files.filter((_, n) => n % SPLIT.parts === i - 1)]];
  }
  // `npm test` is the build, the packages, and then these.
  const script = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.test;
  const PREFIX = 'npm run build && npm run test --workspaces --if-present && ';
  if (!script.startsWith(PREFIX)) throw new Error('the root test script no longer starts with the build and the packages; update run-tests.mjs');
  out.scripts = script.slice(PREFIX.length).split(' && ').map((c) => c.split(' '));
  // A landing zone is checked even before it has tests.
  for (const [zone, count] of Object.entries(TERRAFORM)) {
    const dir = join(root, 'landing-zones', zone, 'tests');
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.tftest.hcl')).sort() : [];
    for (let i = 1; i <= count; i++) {
      const mine = files.filter((_, n) => n % count === i - 1).map((f) => `-filter=tests/${f}`);
      const tf = ['terraform', `-chdir=landing-zones/${zone}`];
      out[`terraform-${zone}-${i}`] = [[...tf, 'init', '-backend=false', '-input=false'], [...tf, 'validate'], ...(mine.length ? [[...tf, 'test', ...mine]] : [])];
    }
  }
  return out;
}

const run = ([cmd, ...args]) => new Promise((resolve) => {
  console.log(`\n$ ${[cmd, ...args].join(' ').slice(0, 300)}`);
  spawn(cmd, args, { cwd: ROOT, stdio: 'inherit' }).on('error', () => resolve(1)).on('close', (code) => resolve(code ?? 1));
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const all = parts();
  const name = process.argv[2];
  if (name === '--list') { console.log(Object.keys(all).join('\n')); process.exit(0); }
  if (!all[name]) { console.error(`no such part: ${name} (${Object.keys(all).join(', ')})`); process.exit(2); }
  let failed = 0;
  // Every command runs even after one fails, so one run shows every failure.
  for (const command of all[name]) if (await run(command)) failed++;
  if (failed) { console.error(`${failed} of ${all[name].length} commands failed`); process.exit(1); }
}

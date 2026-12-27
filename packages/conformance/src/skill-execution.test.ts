// DESIGN_AUTHORITY.md §6.14 SK1, §6.3.2 S1, GAP-464: the control plane never executes package content.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { localSkillChecker } from '@beercanlabs/factory-registrar';
import { files, read } from './support.js';

/** The packages that hold skill packages in memory or on disk inside the control plane. */
const SCOPE = ['packages/control-plane/src', 'packages/registrar/src', 'packages/contract/src'];
/** Platform command-line tools. None of them runs a file it is given. */
const TOOLS = new Set(['aws', 'gcloud', 'git']);
/** The development checker: it runs a skill's tests on this machine, and refuses to start in a deployed factory (below). */
const LOCAL_CHECKER = 'packages/registrar/src/skill-checks.ts';

const START = /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|execFileAsync|fork)\(\s*([^,)]+)/g;
const IN_PROCESS = /from\s+['"](?:node:)?(?:vm|worker_threads)['"]|import\(\s*(?!['"])[^)]/;

/** What a source file starts that it may not. */
export function startsForbidden(rel: string, src: string): string[] {
  const found: string[] = [];
  if (IN_PROCESS.test(src)) found.push('runs code in this process');
  if (!/['"](?:node:)?child_process['"]/.test(src)) return found;
  for (const [, arg] of src.matchAll(START)) {
    const command = /^['"]([^'"]+)['"]$/.exec(arg.trim())?.[1];
    if (command && TOOLS.has(command)) continue;
    if (rel === LOCAL_CHECKER && (arg.trim() === 'git' || arg.trim() === 'python')) continue;
    found.push(`starts ${arg.trim()}`);
  }
  return found;
}

describe('SK1 S1 the control plane never executes package content (GAP-464)', () => {
  it('SK1 no control-plane source starts anything but the platform command-line tools', () => {
    const sources = SCOPE.flatMap((dir) => files(dir, (rel) => rel.endsWith('.ts') && !rel.endsWith('.test.ts')));
    assert.ok(sources.includes('packages/control-plane/src/skill-builder.ts') && sources.includes(LOCAL_CHECKER), 'the scan covers the skill code');
    assert.deepEqual(sources.flatMap((rel) => startsForbidden(rel, read(rel)).map((what) => `${rel}: ${what}`)), []);
  });

  it('SK1 the scan recognises an interpreter, a computed command and in-process execution', () => {
    const cp = "import { spawn } from 'node:child_process';\n";
    assert.deepEqual(startsForbidden('x.ts', `${cp}spawn('python3', ['-c', code])`), ["starts 'python3'"]);
    assert.deepEqual(startsForbidden('x.ts', `${cp}spawn(process.execPath, [file])`), ['starts process.execPath']);
    assert.deepEqual(startsForbidden('x.ts', `${cp}spawn('aws', args)`), []);
    assert.equal(startsForbidden('x.ts', "import vm from 'node:vm';").length, 1);
    assert.equal(startsForbidden('x.ts', 'await import(entryPath)').length, 1);
    assert.deepEqual(startsForbidden('x.ts', "await import('./aws/skill-checker.js')"), []);
  });

  it('SK1 the local checker refuses to start in a deployed factory', () => {
    for (const env of [{ NODE_ENV: 'production' }, { FACTORY_RUNTIME: 'ecs' }, { FACTORY_RUNTIME: 'cloudrun' }, { FACTORY_RUNTIME: 'docker' }, { FACTORY_DEPLOY_PROVIDER: 'aws' }]) {
      assert.throws(() => localSkillChecker({ env }), /development/, JSON.stringify(env));
    }
    assert.equal(localSkillChecker({ env: {} }).name, 'local');
  });
});

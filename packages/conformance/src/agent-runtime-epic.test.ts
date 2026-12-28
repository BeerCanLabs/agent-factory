// DESIGN_AUTHORITY.md §6.18 RT3 to RT8 and §6.6 AM6, AM7: agents ride through restarts, keep their memory and start faster.
// The shared runtime is Python, so its own tests are run from here; the rest is checked where it is built.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { files, read, repoRoot } from './support.js';

const runtime = join(repoRoot, 'runtimes/agent-runtime');
function runtimeTests(name: string): void {
  const out = spawnSync('python3', ['-m', 'unittest', name], { cwd: runtime, env: { ...process.env, PYTHONPATH: 'tests' }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(out.status, 0, out.stderr.slice(-2000));
  assert.doesNotMatch(out.stderr, /skipped/);
}

describe('the shared runtime', () => {
  it('RT3 rides through a control-plane restart, and never repeats a reply or a model call', () => runtimeTests('test_restart'));
  it('RT5 sends the same opening on every turn, and only the factory can write its note', () => runtimeTests('test_stable_prompt'));
  it('RT6 says a turn is under way until it ends', () => runtimeTests('test_turn_heartbeat'));
  it('RT8 runs together only the tools a manifest marks', () => runtimeTests('test_parallel_tools'));

  it('a turn is delivered whole or refused with the limit, which is one number in the runtime and the factory (GAP-543, GAP-544)', () => {
    runtimeTests('test_helpers');
    const runtimeLimit = read('runtimes/agent-runtime/runtime/loop.py').match(/^MAX_USER_CHARS = (\d+)$/m)?.[1];
    const factoryLimit = read('packages/control-plane/src/turn-limits.ts').match(/MAX_TURN_CHARS = ([\d_]+);/)?.[1].replaceAll('_', '');
    assert.ok(runtimeLimit);
    assert.equal(runtimeLimit, factoryLimit);
  });

  it('RT5 nothing that changes each turn is part of the system prompt', () => {
    const loop = read('runtimes/agent-runtime/runtime/loop.py');
    const prompt = loop.slice(loop.indexOf('def system_prompt('), loop.indexOf('_APPROVED_STATUSES'));
    assert.ok(prompt.length > 500);
    assert.doesNotMatch(prompt, /clock_line|datetime\.|banner|pending/);
  });
});

describe('a mind in the store', () => {
  it('AM6 is written by one module only, and never with a plain copy', () => {
    const sources = files('packages', (p) => /\/src\/.*\.ts$/.test(p) && !p.endsWith('.test.ts')).filter((p) => !p.startsWith('packages/hydrate/'));
    const copies = sources.filter((p) => /\bpushMind\b/.test(read(p)));
    assert.deepEqual(copies, []);
    const puts = files('packages/hydrate/src', (p) => p.endsWith('.ts') && !p.endsWith('.test.ts')).filter((p) => /\.put\(/.test(read(p)));
    assert.deepEqual(puts, ['packages/hydrate/src/mind.ts']);
    assert.match(read('packages/hydrate/src/mind.ts'), /put\(SNAPSHOT_KEY, body, \{ ifVersion: this\.version/);
  });
});

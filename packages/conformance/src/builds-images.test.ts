// DESIGN_AUTHORITY.md §6.21 BR2: factory images are repeatable and never run as root, and production dependencies are checked.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { files, read } from './support.js';

/** Every Dockerfile the factory ships. */
const dockerfiles = ['packages', 'runtimes', 'agents'].flatMap((d) => files(d, (rel) => /(^|[./])Dockerfile$/.test(rel)));

describe('BR2 factory images are repeatable', () => {
  it('BR2 the scan finds every shipped Dockerfile', () => {
    assert.deepEqual(dockerfiles.sort(), [
      'agents/examples/starter-python/Dockerfile',
      'packages/console/Dockerfile',
      'packages/control-plane/Dockerfile',
      'packages/gatekeeper/Dockerfile',
      'packages/gatekeeper/ingress.Dockerfile',
      'runtimes/agent-runtime/Dockerfile',
      'runtimes/generic/Dockerfile',
      'runtimes/python-staff/Dockerfile',
      'runtimes/workspace/Dockerfile',
    ]);
  });

  for (const file of dockerfiles) {
    const text = read(file).replace(/^\s*#.*$/gm, '');
    it(`BR2 ${file}: exact installs, pinned bases, another user than root`, () => {
      assert.doesNotMatch(text, /npm (?:install|i|add)\b/, 'npm ci installs exactly the lockfile');
      assert.doesNotMatch(text, /npm ci\b[^\n]*\s(?:-g|--global)\b/, 'nothing is installed outside the lockfile');
      const bases = [...text.matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1]);
      assert.ok(bases.length > 0);
      for (const base of bases) assert.match(base, /^[a-z0-9./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/, `${base} is pinned by digest, with its tag for the updater`);
      const last = `\n${text}`.slice(`\n${text}`.lastIndexOf('\nFROM '));
      const user = [...last.matchAll(/^USER\s+(\S+)/gm)].at(-1)?.[1];
      // BR1's one exception: a workspace's image starts as root, and only through the program that leaves root behind.
      if (file === 'runtimes/workspace/Dockerfile') {
        assert.equal(user, 'root');
        assert.match(last, /^ENTRYPOINT \["\/opt\/factory\/workspace\/as-builder", "--launch", "\/opt\/factory\/workspace\/entry\.sh"\]$/m);
        return;
      }
      assert.ok(user && !/^(?:root|0)(?::|$)/.test(user), `the image runs as ${user ?? 'root'}`);
    });
  }

  it('BR2 one base image has one digest in every Dockerfile', () => {
    const seen = new Map<string, Set<string>>();
    for (const f of dockerfiles) for (const [, tag, digest] of read(f).matchAll(/^FROM\s+(\S+?)@(sha256:[0-9a-f]{64})/gm)) seen.set(tag, (seen.get(tag) ?? new Set()).add(digest));
    for (const [tag, digests] of seen) assert.equal(digests.size, 1, tag);
  });

  it('BR2 an updater proposes new digests and dependency versions for every shipped Dockerfile', () => {
    const config = read('.github/dependabot.yml');
    for (const f of dockerfiles) assert.ok(config.includes(`- "/${f.replace(/\/[^/]+$/, '')}"`), f);
    assert.match(config, /package-ecosystem: npm/);
    assert.match(config, /package-ecosystem: github-actions/);
  });
});

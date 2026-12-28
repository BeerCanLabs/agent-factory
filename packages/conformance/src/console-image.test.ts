import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { read, repoRoot } from './support.js';

describe('console image carries everything server.ts imports at run time (#925)', () => {
  const docker = read('packages/console/Dockerfile');
  const bundle = /^RUN npx --no-install esbuild (packages\/console\/server\.ts .*) --outfile=packages\/console\/server\.js$/m.exec(docker)?.[1];

  it('the image runs one bundled file, and copies it', () => {
    assert.ok(bundle, 'the builder stage bundles server.ts');
    assert.match(docker, /^COPY --from=builder \/app\/packages\/console\/server\.js \.\/server\.js$/m);
    assert.match(docker, /^CMD \["node", "server\.js"\]$/m);
  });

  it('BR2 the bundle, made with the image’s own command, imports nothing but Node itself', () => {
    const out = execFileSync(join(repoRoot, 'node_modules/.bin/esbuild'), bundle!.split(/\s+/), { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const imports = [...out.matchAll(/^import\b[^;]*?from\s+"([^"]+)";/gm)].map((m) => m[1]);
    assert.ok(imports.length > 0);
    assert.ok(out.includes('PORTAL_COLORS'), 'the setup page’s Portal tokens are in it');
    assert.deepEqual(imports.filter((i) => !i.startsWith('node:')), [], 'the image crashed with ERR_MODULE_NOT_FOUND when an import was missing from it');
  });
});

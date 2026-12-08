import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

describe('console image carries every source file server.ts imports at run time (#925)', () => {
  it("the runtime stage COPYs each './src/*.js' import of packages/console/server.ts", () => {
    const server = read('packages/console/server.ts');
    const docker = read('packages/console/Dockerfile');
    const imports = [...server.matchAll(/from '\.\/(src\/[^']+)\.js'/g)].map((m) => `${m[1]}.ts`);
    assert.ok(imports.length > 0, 'server.ts imports at least one local source file');
    for (const f of imports) {
      assert.ok(
        docker.includes(`COPY packages/console/${f} ./packages/console/${f}`),
        `packages/console/Dockerfile must COPY packages/console/${f}: server.ts imports it and tsx runs it from source (the image crashed with ERR_MODULE_NOT_FOUND without it)`,
      );
    }
  });
});

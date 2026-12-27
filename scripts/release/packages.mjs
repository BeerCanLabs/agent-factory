#!/usr/bin/env node
// packages.mjs <version> <dir> : prints { platform: { file, sha256 } } for the CLI packages in <dir>, as feed.mjs reads it.
// Every platform must be there, and no other factory-*.tar.gz: the signing stage signs exactly what it expects (BR3).
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { PLATFORMS } from '../../packages/release-feed/src/index.mjs';

const [version, dir] = process.argv.slice(2);
if (!dir) { console.error('usage: packages.mjs <version> <dir>'); process.exit(2); }
const want = Object.fromEntries(PLATFORMS.map((p) => [`factory-${version}-${p}.tar.gz`, p]));
const have = readdirSync(dir).filter((f) => /^factory-.*\.tar\.gz$/.test(f));
const wrong = [...have.filter((f) => !want[f]).map((f) => `unexpected ${f}`), ...Object.keys(want).filter((f) => !have.includes(f)).map((f) => `missing ${f}`)];
if (wrong.length) throw new Error(`CLI packages: ${wrong.join(', ')}`);
process.stdout.write(JSON.stringify(Object.fromEntries(have.map((f) => {
  const file = resolve(join(dir, f));
  return [want[f], { file, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') }];
})), null, 2));

#!/usr/bin/env node
// pack-landing-zone.mjs <version> <commit> <outfile>
// Archives the installable AWS landing zone for a factory release. CI terraform tests stay in git:
// their fixtures use the documentation example account id in private ECR URIs and ARNs, which
// scripts/release/check-assets.mjs refuses in a public release asset.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const [version, commit, outArg] = process.argv.slice(2);
if (!version || !commit || !outArg) {
  console.error('usage: pack-landing-zone.mjs <version> <commit> <outfile>');
  process.exit(2);
}

const root = resolve(import.meta.dirname, '../..');
execFileSync('git', [
  'archive',
  '--format=tar.gz',
  `--prefix=agent-factory-${version}/`,
  '-o', resolve(outArg),
  commit,
  'landing-zones/aws',
  ':(exclude)landing-zones/aws/tests',
], { cwd: root, stdio: 'inherit' });

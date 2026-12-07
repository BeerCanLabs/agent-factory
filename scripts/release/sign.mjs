#!/usr/bin/env node
// sign.mjs <file>... : writes <file>.minisig for each file. Secret key from FACTORY_RELEASE_SIGNING_KEY (never printed).
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { signMinisign } from '../../packages/release-feed/src/index.mjs';
const key = process.env.FACTORY_RELEASE_SIGNING_KEY;
if (!key) { console.error('FACTORY_RELEASE_SIGNING_KEY is not set'); process.exit(2); }
for (const f of process.argv.slice(2)) {
  writeFileSync(`${f}.minisig`, signMinisign(readFileSync(f), key, `timestamp:${Math.floor(Date.now() / 1000)}\tfile:${basename(f)}`));
  console.log(`signed ${basename(f)}`);
}

#!/usr/bin/env node
import { openMind } from './index.js';

const [cmd] = process.argv.slice(2);
const root = process.env.MEMORY_STORE_DIR ?? '';
const uri = process.env.MEMORY_STORE_URI;
const prefix = process.env.MEMORY_PREFIX;
const dest = process.env.MEMORY_DIR;

if ((!root && !uri) || !prefix || !dest) {
  console.error('MEMORY_STORE_DIR or MEMORY_STORE_URI, MEMORY_PREFIX, and MEMORY_DIR are required');
  process.exit(1);
}
// There is no push: a save replaces only the version it was loaded from, so it belongs to the run that loaded it (AM6).
if (cmd !== 'pull') {
  console.error('usage: factory-hydrate pull');
  process.exit(1);
}
await openMind({ root, uri }, prefix, dest);

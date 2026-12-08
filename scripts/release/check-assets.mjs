#!/usr/bin/env node
// check-assets.mjs <dir>: fails when any release asset (including the inside of .tar.gz files) carries an AWS account id
// or a private ECR registry host, so a public release never leaks the publisher's account.
// Matches: <12 digits>.dkr.ecr.<region>..., and arn:aws...:<region?>:<12 digits>:. FACTORY_FORBIDDEN_ACCOUNT_IDS
// (comma separated) adds ids to look for literally.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const PATTERNS = [/\b\d{12}\.dkr\.ecr(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com/, /arn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:\d{12}:/];

export function findAccountIds(text, extra = []) {
  const hits = PATTERNS.filter((re) => re.test(text)).map(String);
  for (const id of extra) if (id && text.includes(id)) hits.push(`literal account id (${id.length} digits)`);
  return hits;
}

export function scanDir(dir, extra = []) {
  const problems = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      let buf = readFileSync(p);
      if (name.endsWith('.gz')) { try { buf = gunzipSync(buf); } catch { /* scan the raw bytes */ } }
      for (const h of findAccountIds(buf.toString('latin1'), extra)) problems.push(`${p}: ${h}`);
    }
  };
  walk(dir);
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2];
  if (!dir) { console.error('usage: check-assets.mjs <dir>'); process.exit(2); }
  const problems = scanDir(dir, (process.env.FACTORY_FORBIDDEN_ACCOUNT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));
  if (problems.length) { console.error(`release assets must not carry an account id:\n  ${problems.join('\n  ')}`); process.exit(1); }
  console.log('release assets: no account id');
}

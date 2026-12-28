#!/usr/bin/env node
/**
 * DESIGN_AUTHORITY.md §6.21 BR2: fails when a production dependency has a high or critical advisory. Reads the lockfile only.
 * An exception names one advisory of one package and the gap that owns fixing it; it needs the owner's approval, and it
 * fails here once the advisory is gone, so it cannot outlive its reason.
 */
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const EXCEPTIONS = [
  // The fix is a major version, in packages the update has to be made across (the owner's decision, 2026-12-27).
  { package: 'zod', advisory: 'GHSA-mrhx-c7xc-m3w5', gap: 'GAP-503' },
];

const FAILS = new Set(['high', 'critical']);

/** The high and critical advisories in an `npm audit --json` report that no exception covers, and exceptions that cover none. */
export function auditProblems(report, exceptions = EXCEPTIONS) {
  if (!report?.vulnerabilities || !report?.metadata) throw new Error('npm audit gave no report');
  const found = new Map();
  for (const v of Object.values(report.vulnerabilities)) {
    for (const a of v.via) {
      if (typeof a !== 'object' || !FAILS.has(a.severity)) continue;
      const id = String(a.url ?? a.source).split('/').pop();
      found.set(`${a.name} ${id}`, `${a.name}: ${a.severity}: ${a.title} (${id})`);
    }
  }
  const covered = new Set(exceptions.map((e) => `${e.package} ${e.advisory}`));
  return {
    advisories: [...found].filter(([key]) => !covered.has(key)).map(([, text]) => text),
    unused: [...covered].filter((key) => !found.has(key)),
  };
}

function report() {
  const args = ['audit', '--omit=dev', '--package-lock-only', '--json'];
  try {
    return JSON.parse(execFileSync('npm', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  } catch (err) {
    // npm exits 1 when it finds anything; the report is still on stdout.
    if (err.stdout) return JSON.parse(err.stdout);
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { advisories, unused } = auditProblems(report());
  for (const a of advisories) console.error(`production dependency: ${a}`);
  for (const u of unused) console.error(`exception no longer needed, remove it: ${u}`);
  if (advisories.length || unused.length) process.exit(1);
  console.log(`no unlisted high or critical advisory in production dependencies (${EXCEPTIONS.length} listed exception)`);
}

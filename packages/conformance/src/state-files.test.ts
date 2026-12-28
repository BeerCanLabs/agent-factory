// DESIGN_AUTHORITY.md R2: the factory replaces its state files whole and keeps the previous copy. One helper does that
// (packages/ledger/src/state-file.ts), so a store that writes a file by itself is a store the rule does not cover.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { files, read } from './support.js';

const HELPER = 'packages/ledger/src/state-file.ts';

/** Every write in this file is something other than the factory's own state, or is safe for the reason given. */
const NOT_STATE: Record<string, [writes: number, reason: string]> = {
  'packages/bench/src/cli.ts': [1, 'the report file the operator asked for'],
  'packages/bouncer/src/principals.ts': [2, 'temporary files handed to the object-store CLI; the stored object is replaced whole by the provider'],
  'packages/cli/src/config.ts': [1, "the CLI's own settings on the operator's machine"],
  'packages/cli/src/credentials.ts': [2, "the CLI's own sign-in on the operator's machine"],
  'packages/cli/src/main.ts': [1, 'the download the operator asked for'],
  'packages/contract/src/package.ts': [1, 'unpacks a package into an empty folder'],
  'packages/control-plane/src/aws/sdk-cli.ts': [2, 'downloads an object to the path its caller names'],
  'packages/gatekeeper/src/policy/index.ts': [2, 'moves a removed agent policy to the archive, whole'],
  'packages/hydrate/src/mind.ts': [4, "an agent's own memory, copied under a staged name and then renamed; and the copy that lost, kept for its next run"],
  'packages/hydrate/src/objects.ts': [2, 'object storage on a local disk: a part file, then a rename'],
  'packages/hydrate/src/shim.ts': [3, "marker and input files inside a run's own container"],
  'packages/hydrate/src/skill-packages.ts': [3, "approved skills unpacked inside a run's own container"],
  'packages/inspector/src/events.ts': [1, 'an append-only event log'],
  'packages/inspector/src/traces.ts': [1, 'one new file per trace, never replaced'],
  'packages/installer/src/cloudflare-edge.mjs': [1, "a temporary file on the operator's machine"],
  'packages/installer/src/config.mjs': [1, "the installer's record on the operator's machine"],
  'packages/installer/src/mirror.mjs': [1, "a download on the operator's machine"],
  'packages/installer/src/service-keys.mjs': [1, "a temporary file on the operator's machine"],
  'packages/installer/src/setup-code.mjs': [1, "a temporary file on the operator's machine"],
  'packages/installer/src/terraform.mjs': [7, "downloads and deployment files on the operator's machine"],
  'packages/installer/src/update.mjs': [10, "the installer's own releases on the operator's machine"],
  'packages/ledger/src/checkpoints.ts': [5, 'checkpoints are created once and never replaced; the rest are temporary files'],
  'packages/ledger/src/index.ts': [1, 'the ledger, append-only and hash-chained'],
  'packages/ledger/src/lease.ts': [2, 'the lease heartbeat: a temporary file, then a rename; its last value is all that matters'],
  'packages/ledger/src/segment.ts': [3, 'moves a full ledger segment to the archive, whole'],
  'packages/property-manager/src/runs.ts': [2, 'the append-only run history'],
  'packages/property-manager/src/runtime.ts': [1, "appends to a local agent's own inbox"],
  'packages/registrar/src/config-store.ts': [4, "temporary files for the object store, and moving a removed agent's folder whole"],
  'packages/registrar/src/package-store.ts': [4, 'packages are named by their content hash and never replaced; the rest are temporary files'],
  'packages/registrar/src/skill-checks.ts': [1, 'a temporary script'],
};

const WRITES = 'writeFile|appendFile|rename|copyFile|cp|link|symlink|write|createWriteStream|truncate|ftruncate|open';
const FS = String.raw`['"](?:node:)?fs(?:/promises)?['"]`;

/** Calls in `source` that write, move or copy a file with Node's own file functions, however they were imported. */
export function directWrites(source: string): string[] {
  const isWrite = (name: string) => new RegExp(`^(?:${WRITES})(?:Sync)?$`).test(name);
  const out: string[] = [];
  const calls = (local: string, name: string) => {
    for (const m of source.matchAll(new RegExp(String.raw`(?<![\w.$])${local.replace(/[.$]/g, '\\$&')}\(([^\n]*)`, 'g'))) {
      // Opening a file to read it is not a write.
      if (/^(promises\.)?open/.test(name) && /^[^,()]*(?:\([^()]*\))?[^,()]*(?:\)|,\s*['"]r['"])/.test(m[1])) continue;
      out.push(name);
    }
  };
  const named = [
    ...source.matchAll(new RegExp(String.raw`import\s*(?:type\s*)?(?:\w+\s*,\s*)?\{([^}]*)\}\s*from\s*${FS}`, 'g')),
    ...source.matchAll(new RegExp(String.raw`\{([^{}]*)\}\s*=\s*(?:await\s+import|require)\(\s*${FS}\s*\)`, 'g')),
  ];
  for (const m of named) {
    for (const part of m[1].split(',')) {
      const [name, local = name] = part.trim().split(/\s+as\s+|\s*:\s*/);
      if (isWrite(name)) calls(local, name);
      if (name === 'promises') for (const w of WRITES.split('|')) calls(`${local}.${w}`, w);
    }
  }
  const whole = [
    ...source.matchAll(new RegExp(String.raw`import\s*(?:\*\s*as\s+)?(\w+)\s*(?:,\s*\{[^}]*\}\s*)?from\s*${FS}`, 'g')),
    ...source.matchAll(new RegExp(String.raw`(\w+)\s*=\s*(?:await\s+import|require)\(\s*${FS}\s*\)`, 'g')),
  ];
  for (const m of whole) {
    for (const w of WRITES.split('|')) for (const name of [w, `${w}Sync`, `promises.${w}`]) calls(`${m[1]}.${name}`, name);
  }
  for (const m of source.matchAll(new RegExp(String.raw`(?:import|require)\(\s*${FS}\s*\)\)?\.(?:promises\.)?(\w+)\(`, 'g'))) if (isWrite(m[1])) out.push(m[1]);
  return out;
}

describe('R2 the factory writes its state files only through the state-file helper', () => {
  const sources = files('packages', (p) => /^packages\/.*\/src\/.*\.(ts|tsx|mjs|js)$/.test(p) && !/\.(test|spec)\.\w+$|\.d\.ts$/.test(p));

  it('R2 no package source writes a file of its own outside the helper, except the ones listed with a reason', () => {
    const found = Object.fromEntries(sources.filter((f) => f !== HELPER).map((f) => [f, directWrites(read(f)).length] as const).filter(([, n]) => n > 0));
    assert.deepEqual(
      found,
      Object.fromEntries(Object.entries(NOT_STATE).map(([f, [n]]) => [f, n])),
      `a state file is written through ${HELPER} (StateFile, StateDir, writeFileAtomic, writeFileOnce); a file that is not state is listed here with its reason`,
    );
    for (const [f, [, reason]] of Object.entries(NOT_STATE)) assert.ok(reason.length > 10, `${f} needs a reason`);
  });

  it('R2 the check sees a store that writes by itself, whatever it imports', () => {
    const store = (imports: string, call: string) => `${imports}\nexport const save = (p: string, v: unknown) => ${call};\n`;
    for (const [imports, call] of [
      ["import { writeFileSync } from 'node:fs';", 'writeFileSync(p, JSON.stringify(v))'],
      ["import { readFileSync,\n  renameSync as move } from 'fs';", "move(p + '.tmp', p)"],
      ["import * as fs from 'node:fs';", 'fs.writeFileSync(p, String(v))'],
      ["import fs from 'node:fs';", 'fs.promises.writeFile(p, String(v))'],
      ["import { promises as disk } from 'node:fs';", 'disk.writeFile(p, String(v))'],
      ["import { writeFile } from 'node:fs/promises';", 'writeFile(p, String(v))'],
      ["import { openSync } from 'node:fs';", "openSync(p, 'w')"],
      ["const { writeFileSync: put } = await import('node:fs');", 'put(p, String(v))'],
      ['', "(await import('node:fs')).writeFileSync(p, String(v))"],
    ]) assert.equal(directWrites(store(imports, call)).length, 1, `${imports} ${call}`);
    assert.deepEqual(directWrites(store("import { openSync, readFileSync } from 'node:fs';", "openSync(p, 'r')")), []);
    assert.deepEqual(directWrites(store("import { writeFileAtomic } from '@beercanlabs/factory-ledger';", 'writeFileAtomic(p, String(v))')), []);
  });
});

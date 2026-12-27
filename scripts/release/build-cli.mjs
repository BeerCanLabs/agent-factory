#!/usr/bin/env node
// build-cli.mjs <version> <outdir> : per-platform factory CLI packages (darwin-arm64, darwin-x64, linux-x64, win-x64).
// Each is a tarball with the CLI, the installer and the release-feed module, their production dependencies, and a
// launcher (bin/factory, bin/factory.cmd). Needs Node >= 22 on the target. Prints a JSON map platform -> {file, sha256}.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, cpSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { PLATFORMS } from '../../packages/release-feed/src/index.mjs';

const [version, outArg] = process.argv.slice(2);
if (!version || !outArg) { console.error('usage: build-cli.mjs <version> <outdir>'); process.exit(2); }
const root = resolve(import.meta.dirname, '../..');
const out = resolve(outArg);
mkdirSync(out, { recursive: true });
const sh = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });

// Pack the CLI and every workspace package it needs, then install them (production only) into one tree.
const work = mkdtempSync(join(tmpdir(), 'factory-cli-'));
// Every @beercanlabs workspace package the CLI reaches (transitively), each built first.
import { readdirSync, existsSync } from 'node:fs';
const byName = Object.fromEntries(readdirSync(join(root, 'packages')).filter((d) => existsSync(join(root, 'packages', d, 'package.json')))
  .map((d) => [JSON.parse(readFileSync(join(root, 'packages', d, 'package.json'), 'utf8')).name, d]));
const need = [];
const visit = (name) => {
  const dir = byName[name];
  if (!dir || need.includes(dir)) return;
  need.push(dir);
  const pj = JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8'));
  for (const dep of Object.keys(pj.dependencies || {})) visit(dep);
};
visit('@beercanlabs/factory-cli');
sh('npm', ['run', 'build']);
const tarballs = need.map((p) => join(work, sh('npm', ['pack', '--silent', '--pack-destination', work], join(root, 'packages', p)).trim().split('\n').pop()));
const app = join(work, 'app');
mkdirSync(app);
// The bundle installs exactly what the lockfile has: each third-party package at its locked version, and nothing it does not hold.
const locked = new Map(); // name -> Map(version -> integrity)
const nameOf = (path) => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
for (const [path, p] of Object.entries(JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages)) {
  if (!path.includes('node_modules/') || p.link) continue;
  locked.set(nameOf(path), (locked.get(nameOf(path)) ?? new Map()).set(p.version, p.integrity));
}
const overrides = Object.fromEntries([...locked].filter(([, versions]) => versions.size === 1).map(([name, versions]) => [name, [...versions.keys()][0]]));
writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'factory-cli-bundle', private: true, version, overrides }));
sh('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts', ...tarballs], app);
for (const [path, p] of Object.entries(JSON.parse(readFileSync(join(app, 'package-lock.json'), 'utf8')).packages)) {
  const name = path && nameOf(path);
  if (!name || name.startsWith('@beercanlabs/')) continue;
  if (locked.get(name)?.get(p.version) !== p.integrity) throw new Error(`the CLI bundle would hold ${name}@${p.version}, which is not in the lockfile`);
}
writeFileSync(join(app, 'VERSION'), version);

const result = {};
for (const platform of PLATFORMS) {
  const stage = join(work, platform, 'factory');
  mkdirSync(join(stage, 'bin'), { recursive: true });
  cpSync(join(app, 'node_modules'), join(stage, 'node_modules'), { recursive: true });
  cpSync(join(app, 'VERSION'), join(stage, 'VERSION'));
  writeFileSync(join(stage, 'PLATFORM'), platform);
  const entry = 'node_modules/@beercanlabs/factory-cli/dist/main.js';
  writeFileSync(join(stage, 'bin', 'factory'), `#!/bin/sh\n# factory ${version} (${platform})\nd=$(cd "$(dirname "$0")/.." && pwd -P)\nexec node "$d/${entry}" "$@"\n`);
  chmodSync(join(stage, 'bin', 'factory'), 0o755);
  writeFileSync(join(stage, 'bin', 'factory.cmd'), `@echo off\r\nnode "%~dp0\\..\\${entry.replace(/\//g, '\\')}" %*\r\n`);
  const file = join(out, `factory-${version}-${platform}.tar.gz`);
  sh('tar', ['-czf', file, '-C', join(work, platform, 'factory'), '.']);
  result[platform] = { file, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') };
}
rmSync(work, { recursive: true, force: true });
process.stdout.write(JSON.stringify(result, null, 2));

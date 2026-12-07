#!/usr/bin/env node
// manifest.mjs <version> <module-url> <module.tar.gz> <images.json> <out> : the factory release manifest that
// `factory upgrade --release` consumes (signed with sign.mjs). images.json: { control_plane_image: "repo@sha256:...", ... }
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const [version, moduleUrl, tgz, images, out] = process.argv.slice(2);
if (!out) { console.error('usage: manifest.mjs <version> <module-url> <module.tar.gz> <images.json> <out>'); process.exit(2); }
const imgs = JSON.parse(readFileSync(images, 'utf8'));
for (const [k, v] of Object.entries(imgs)) if (typeof v === 'string' && !/@sha256:[0-9a-f]{64}$/.test(v) && !/commit|repo|shared_runtime_image/.test(k)) throw new Error(`${k} is not pinned by digest`);
writeFileSync(out, JSON.stringify({ schema: 1, version, module_url: moduleUrl, module_sha256: createHash('sha256').update(readFileSync(tgz)).digest('hex'), module_path: 'landing-zones/aws', config_schema: 1, images: imgs }, null, 2) + '\n');
console.log(`manifest ${version}`);

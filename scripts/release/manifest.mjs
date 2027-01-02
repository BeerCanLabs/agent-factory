#!/usr/bin/env node
// manifest.mjs <version> <module-url> <module.tar.gz> <images.json> <out> : the factory release manifest that
// `factory upgrade --release` consumes (signed with sign.mjs). images.json: { control_plane_image: "repo@sha256:...", ... }
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const [version, moduleUrl, tgz, images, out] = process.argv.slice(2);
if (!out) { console.error('usage: manifest.mjs <version> <module-url> <module.tar.gz> <images.json> <out>'); process.exit(2); }
const imgs = JSON.parse(readFileSync(images, 'utf8'));
// BR4, RT1: every platform image by digest. The shared runtime is named by its commit tag, with its digest beside it.
// Old releases stay on public.ecr.aws. New images are named at a public Artifact Registry repository.
const PUBLIC = /^(?:public\.ecr\.aws\/[a-z0-9-]+|[a-z0-9-]+-docker\.pkg\.dev\/[a-z0-9-]+\/[a-z0-9._-]+)\//;
for (const k of ['control_plane_image', 'gatekeeper_egress_image', 'gatekeeper_ingress_image', 'console_image', 'workspace_image']) {
  if (!PUBLIC.test(imgs[k]) || !/@sha256:[0-9a-f]{64}$/.test(imgs[k])) throw new Error(`${k} is not a public image pinned by digest`);
}
if (!PUBLIC.test(imgs.shared_runtime_image) || !/:[0-9a-f]{7,40}$/.test(imgs.shared_runtime_image)) throw new Error('shared_runtime_image is not a public image with its commit tag');
if (!/^sha256:[0-9a-f]{64}$/.test(imgs.shared_runtime_digest)) throw new Error('shared_runtime_digest is not a digest');
const known = new Set(['control_plane_image', 'gatekeeper_egress_image', 'gatekeeper_ingress_image', 'console_image', 'workspace_image', 'shared_runtime_image', 'shared_runtime_digest', 'shared_runtime_commit', 'shared_runtime_repo']);
for (const k of Object.keys(imgs)) if (!known.has(k)) throw new Error(`${k} is not a release image`);
writeFileSync(out, JSON.stringify({ schema: 1, version, module_url: moduleUrl, module_sha256: createHash('sha256').update(readFileSync(tgz)).digest('hex'), module_path: 'landing-zones/aws', config_schema: 1, images: imgs }, null, 2) + '\n');
console.log(`manifest ${version}`);

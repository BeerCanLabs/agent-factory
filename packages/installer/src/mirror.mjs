// AWS image mirroring (#864 follow-up). A release names its images at public.ecr.aws/<alias>/... by digest. The factory's
// private network has no internet route for its tasks, so before an apply the installer copies each image, by digest,
// into the adopter's own private ECR, and the task definitions reference only that registry (pulled over the existing
// ecr.api / ecr.dkr interface endpoints and the S3 gateway endpoints). Same idea as the GCP target's mirrorImages.
//
// Where the copy runs: the installer host, with `crane` (a single static binary; no Docker daemon is needed, which is
// the point on an operator laptop without Docker). It copies registry to registry, so an image's manifest, and therefore
// its digest, is unchanged. A CodeBuild copy step in the adopter's account would need a project, a role and Docker there
// before the first install; the installer host needs nothing the operator does not already have (AWS credentials).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { HOME } from './config.mjs';
import { run } from './exec.mjs';
import { awsEnv } from './aws.mjs';

/** Record image key -> private repository name. Every other image setting is passed through unchanged. */
export const MIRRORED = {
  control_plane_image: 'factory-control-plane',
  gatekeeper_egress_image: 'factory-gatekeeper-egress',
  gatekeeper_ingress_image: 'factory-gatekeeper-ingress',
  console_image: 'factory-console',
  shared_runtime_image: 'factory-agent-runtime',
  workspace_image: 'factory-agent-runtime', // RT10: the runtime with a workspace, beside it in the same repository
  otel_collector_image: 'factory-otel-collector',
};

/** Must equal the landing zone's default for var.otel_collector_image (a test checks it). */
export const DEFAULT_OTEL_COLLECTOR = 'public.ecr.aws/aws-observability/aws-otel-collector@sha256:8aa9ea5f67b8d318f7d6af24677e3c70f7098bc0631147cb5fa91addbe980b06'; // v0.43.3

export const CRANE_VERSION = 'v0.22.1';
// sha256 of go-containerregistry_<OS>_<arch>.tar.gz from the v0.22.1 release (checksums.txt), pinned here so the
// download is verified against a value that does not come from the same host.
export const CRANE_SHA256 = {
  Darwin_arm64: '2231fc8df8806d20d680ff1225db44e095a55dd6ac1ae8eced4faf4b278b78fb',
  Darwin_x86_64: '6fedd06a648c11335f0e8b9547e4783002c30e9336047fec292942cd518bb799',
  Linux_arm64: '898c0cff975f898a33e8c4580bdafb0e7c02c7faa33374e946762f97c4ab7110',
  Linux_x86_64: '0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0',
  Windows_arm64: 'bec68b29b18d3f0fb1938739e241006960168c748166d0370111bdc730979584',
  Windows_x86_64: '0e073ea8192c3b8442ec8aaf44d53c1050a09084669fae3a6ceb0f2026cf8b21',
};

export const privateRegistry = (rec) => `${rec.aws.account_id}.dkr.ecr.${rec.aws.region}.amazonaws.com`;
export const isPrivate = (rec, ref) => typeof ref === 'string' && ref.startsWith(`${privateRegistry(rec)}/`);

/** <host>/<path>@sha256:<hex> or <host>/<path>:<tag>. */
export function parseRef(ref) {
  const m = /^([^/\s]+)\/([^@\s]+?)(?:@(sha256:[0-9a-f]{64})|:([A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))$/.exec(ref || '');
  if (!m) throw new Error(`image reference ${JSON.stringify(ref)} must be <registry>/<repository>@sha256:<digest> or <registry>/<repository>:<tag>`);
  return { host: m[1], path: m[2], digest: m[3], tag: m[4] };
}

/** One image: where it comes from, where the task definition will find it, and whether a copy is needed. */
export function mirrorTarget(rec, key) {
  const src = rec.images?.[key] || (key === 'otel_collector_image' ? DEFAULT_OTEL_COLLECTOR : undefined);
  if (!src) return undefined;
  if (isPrivate(rec, src)) return { key, src, dst: src, mirrored: false };
  const p = parseRef(src);
  const repo = MIRRORED[key];
  const dst = p.digest ? `${privateRegistry(rec)}/${repo}@${p.digest}` : `${privateRegistry(rec)}/${repo}:${p.tag}`;
  // RT1: the runtime keeps its commit tag in the private registry, and is copied by the digest the signed release names.
  if (key === 'shared_runtime_image' && !p.digest) {
    const digest = rec.images?.shared_runtime_digest;
    return { key, src: digest ? `${p.host}/${p.path}@${digest}` : src, dst, repo, tag: p.tag, want: digest, mirrored: true };
  }
  return { key, src, dst, repo, digest: p.digest, tag: p.tag, want: p.digest, mirrored: true };
}

export const mirrorTargets = (rec) => Object.keys(MIRRORED).map((k) => mirrorTarget(rec, k)).filter(Boolean);

/** The reference the landing zone's task definitions get for an image key (private registry, same digest or tag). */
export const privateImageRef = (rec, key) => mirrorTarget(rec, key)?.dst;

/** crane on PATH, else the pinned release downloaded into the installer home and checked against CRANE_SHA256. */
export async function ensureCrane({ say = console.log, fetchImpl = globalThis.fetch, runImpl = run, home = HOME, platform = process.platform, arch = process.arch, sha256 = CRANE_SHA256 } = {}) {
  const exe = platform === 'win32' ? 'crane.exe' : 'crane';
  for (const bin of ['crane', join(home, 'bin', exe)]) {
    try { runImpl(bin, ['version']); return bin; } catch { /* not there */ }
  }
  const os = { darwin: 'Darwin', linux: 'Linux', win32: 'Windows' }[platform];
  const cpu = { x64: 'x86_64', arm64: 'arm64' }[arch];
  const key = `${os}_${cpu}`;
  if (!os || !cpu || !sha256[key]) throw new Error(`no pinned crane build for ${platform}/${arch}; install crane (github.com/google/go-containerregistry) and put it on PATH`);
  const name = `go-containerregistry_${key}.tar.gz`;
  say(`installing crane ${CRANE_VERSION} into ${join(home, 'bin')} (copies images registry to registry; no Docker needed)`);
  const res = await fetchImpl(`https://github.com/google/go-containerregistry/releases/download/${CRANE_VERSION}/${name}`);
  if (!res.ok) throw new Error(`could not download crane: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (createHash('sha256').update(buf).digest('hex') !== sha256[key]) throw new Error('crane download failed its pinned sha256 check');
  mkdirSync(join(home, 'bin'), { recursive: true });
  const tgz = join(home, 'bin', name);
  writeFileSync(tgz, buf);
  runImpl('tar', ['-xzf', tgz, '-C', join(home, 'bin'), exe]);
  rmSync(tgz, { force: true });
  const bin = join(home, 'bin', exe);
  chmodSync(bin, 0o755);
  return bin;
}

const ecrJson = (rec, args, runImpl) => {
  const r = runImpl('aws', ['ecr', ...args, '--output', 'json'], { env: awsEnv(rec), allowFail: true });
  if (r.code !== 0) return undefined;
  try { return JSON.parse(r.out); } catch { return undefined; }
};

/** The digest a target already has in the private registry, or undefined. */
export function existingDigest(rec, t, runImpl = run) {
  const id = t.digest ? `imageDigest=${t.digest}` : `imageTag=${t.tag}`;
  return ecrJson(rec, ['describe-images', '--repository-name', t.repo, '--image-ids', id], runImpl)?.imageDetails?.[0]?.imageDigest;
}

/** Repositories among `names` that exist in this account. */
export function existingRepos(rec, names, runImpl = run) {
  const have = [];
  for (const n of names) if (ecrJson(rec, ['describe-repositories', '--repository-names', n], runImpl)?.repositories?.length) have.push(n);
  return have;
}

/** Create the private repositories the mirror needs (same settings as the landing zone's), skipping ones that exist. */
export function ensureRepos(rec, names, runImpl = run) {
  const have = new Set(existingRepos(rec, names, runImpl));
  const created = [];
  for (const n of names) {
    if (have.has(n)) continue;
    runImpl('aws', ['ecr', 'create-repository', '--repository-name', n, '--image-tag-mutability', 'MUTABLE', '--image-scanning-configuration', 'scanOnPush=true', '--output', 'json'], { env: awsEnv(rec) });
    created.push(n);
  }
  return created;
}

const repoAddr = (name) => `aws_ecr_repository.repo["${name.replace(/^factory-/, '')}"]`;

/** Platform repositories (all are in the landing zone's aws_ecr_repository.repo) that exist in AWS but not yet in its Terraform state: ones this installer just created, and hand-made ones in older deployments. */
export function unmanagedRepos(rec, { tf, dir, tfEnv, names = [...new Set(Object.values(MIRRORED))], runImpl = run }) {
  const state = runImpl(tf, ['state', 'list'], { cwd: dir, env: tfEnv, allowFail: true }).out || '';
  const inState = new Set(state.split('\n').map((l) => l.trim()).filter(Boolean));
  return existingRepos(rec, names, runImpl).filter((n) => !inState.has(repoAddr(n)));
}

/** terraform import for repositories that exist but are not in state, so the apply does not fail on "already exists". */
export function adoptRepos(rec, names, { tf, dir, tfEnv, runImpl = run }) {
  for (const n of names) runImpl(tf, ['import', '-input=false', repoAddr(n), n], { cwd: dir, env: tfEnv });
}

/**
 * Copy every image the release names (and the OTel collector) into the private registry, by digest, idempotently.
 * An image already present with the same digest is skipped; a copy is verified by reading the digest back.
 * ECR credentials live in a throwaway Docker config that is removed afterwards.
 */
export async function mirrorImages(rec, { say = console.log, runImpl = run, crane } = {}) {
  const todo = mirrorTargets(rec).filter((t) => t.mirrored);
  const out = { copied: [], skipped: [] };
  if (!todo.length) return out;
  const unnamed = todo.find((t) => t.key === 'shared_runtime_image' && !t.want);
  if (unnamed) throw new Error('images.shared_runtime_digest is missing: the release does not say which runtime image it was signed with; nothing was applied');
  const bin = crane || (await ensureCrane({ say, runImpl }));
  const cfg = mkdtempSync(join(tmpdir(), 'factory-mirror-'));
  const env = { DOCKER_CONFIG: cfg };
  try {
    const pw = runImpl('aws', ['ecr', 'get-login-password'], { env: awsEnv(rec) }).out.trim();
    runImpl(bin, ['auth', 'login', privateRegistry(rec), '-u', 'AWS', '--password-stdin'], { env, input: pw });
    for (const t of todo) {
      const want = t.want || runImpl(bin, ['digest', t.src], { env }).out.trim();
      if (existingDigest(rec, t, runImpl) === want) { out.skipped.push(t.key); say(`  mirror ${t.key}: already in ${t.repo} (${want.slice(0, 19)}...)`); continue; }
      say(`  mirror ${t.key}: ${t.src} -> ${t.repo}`);
      runImpl(bin, ['copy', t.src, t.dst], { env });
      const got = existingDigest(rec, t, runImpl);
      if (got !== want) throw new Error(`mirror of ${t.key} did not land with the expected digest (wanted ${want}, got ${got || 'nothing'}); nothing was applied`);
      out.copied.push(t.key);
    }
  } finally {
    rmSync(cfg, { recursive: true, force: true });
  }
  return out;
}

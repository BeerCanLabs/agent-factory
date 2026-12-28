import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, chmodSync, cpSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { HOME } from './config.mjs';
import { run, stream } from './exec.mjs';
import { awsEnv, stateBucket } from './aws.mjs';

export const MIN_TERRAFORM = '1.10.0';
export const PINNED_TERRAFORM = '1.10.5';

/**
 * sha256 of terraform_<version>_<os>_<arch>.zip, from HashiCorp's SHA256SUMS for this version, whose signature was checked
 * when these were written. Pinned here so a download is not verified by the site it came from (BR4).
 */
export const TERRAFORM_SHA256 = {
  darwin_amd64: '4164db242076c7e99ac6aec67bc42b366925b97267e3883edaca4e4e408b082e',
  darwin_arm64: '51910553dae21dab7f5f55912129602fd902e68a6b6d84b326a556a3e140b98b',
  linux_amd64: '0566a24f5332098b15716ebc394be503f4094acba5ba529bf5eb0698ed5e2a90',
  linux_arm64: '0ca5d6977c7c46bfa4bbe030030b911e897cf0cb72bff5525fb76c10f1c3409a',
  windows_amd64: '4e2c6b7232aa30026baf9fe575f1bf4006c2a0cbbcdcbd244573dc188b439239',
};

/** Resource types whose destroy or replace loses data. A plan touching one of these is refused. */
export const STATEFUL_TYPES = new Set([
  'aws_efs_file_system', 'aws_efs_access_point', 'aws_efs_mount_target',
  'aws_s3_bucket', 'aws_s3_bucket_versioning', 'aws_s3_bucket_object_lock_configuration',
  'aws_secretsmanager_secret', 'aws_ecr_repository', 'aws_dynamodb_table',
  'aws_db_instance', 'aws_rds_cluster', 'aws_kms_key', 'aws_backup_vault',
  'google_storage_bucket', 'google_secret_manager_secret', 'google_filestore_instance', 'google_sql_database_instance',
]);

/** Data-bearing types for teardown: mount targets and access points are entry points, recreated on rebuild. */
export const DATA_TYPES = new Set([...STATEFUL_TYPES].filter((t) => t !== 'aws_efs_mount_target' && t !== 'aws_efs_access_point'));
const KEEP_ON_TEARDOWN = /^(aws_s3_bucket|aws_efs_|aws_secretsmanager_|aws_ecr_|aws_dynamodb_|aws_kms_|aws_backup_|google_storage_|google_secret_)/;

const ver = (s) => s.split('.').map(Number);
const geq = (a, b) => { const x = ver(a), y = ver(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return true; };

/** Terraform on PATH (>= 1.10), else a pinned build downloaded from releases.hashicorp.com and checked against TERRAFORM_SHA256. */
export async function ensureTerraform({ say = console.log, fetchImpl = globalThis.fetch, runImpl = run, platform = process.platform, arch: cpu = process.arch, sha256 = TERRAFORM_SHA256, chmod = chmodSync } = {}) {
  for (const bin of ['terraform', join(HOME, 'bin', 'terraform')]) {
    try {
      const v = JSON.parse(runImpl(bin, ['version', '-json']).out).terraform_version;
      if (geq(v, MIN_TERRAFORM)) return bin;
      say(`terraform ${v} at ${bin} is older than ${MIN_TERRAFORM}`);
    } catch { /* not there */ }
  }
  const os = platform === 'win32' ? 'windows' : platform;
  const arch = cpu === 'x64' ? 'amd64' : cpu;
  const want = sha256[`${os}_${arch}`];
  if (!want) throw new Error(`no pinned terraform build for ${os}/${arch}; install terraform ${MIN_TERRAFORM} or newer and put it on PATH`);
  const name = `terraform_${PINNED_TERRAFORM}_${os}_${arch}.zip`;
  say(`installing terraform ${PINNED_TERRAFORM} into ${join(HOME, 'bin')}`);
  const zip = await fetchImpl(`https://releases.hashicorp.com/terraform/${PINNED_TERRAFORM}/${name}`);
  if (!zip.ok) throw new Error(`could not download terraform: HTTP ${zip.status}`);
  const buf = Buffer.from(await zip.arrayBuffer());
  if (createHash('sha256').update(buf).digest('hex') !== want) throw new Error('terraform download failed its pinned sha256 check');
  mkdirSync(join(HOME, 'bin'), { recursive: true });
  const z = join(HOME, 'bin', name);
  writeFileSync(z, buf);
  runImpl('unzip', ['-o', '-q', z, 'terraform', '-d', join(HOME, 'bin')]);
  rmSync(z);
  const bin = join(HOME, 'bin', platform === 'win32' ? 'terraform.exe' : 'terraform');
  chmod(bin, 0o755);
  return bin;
}

export const workDir = (id) => join(HOME, 'work', id);

const MODULE_COPY_FILTER = (p) => !p.includes(`${'/'}.terraform`) && !p.endsWith('.tfstate');

/** Landing-zone module that ships next to this installer checkout, if present. */
export function bundledModuleDir(cloud = 'aws') {
  const rel = cloud === 'gcp' ? join('landing-zones', 'gcp') : join('landing-zones', 'aws');
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, '..', '..', '..', rel),
    join(process.cwd(), rel),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'main.tf'))) return dir;
  }
  return undefined;
}

function copyModule(src, dest) {
  cpSync(src, dest, { recursive: true, filter: MODULE_COPY_FILTER });
}

/** Fetch the published module (tarball URL, sha256-checked) or copy a local module dir, into a fresh work dir. */
export async function fetchModule(rec, { moduleDir } = {}) {
  const dir = join(workDir(rec.deployment_id), 'module');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (moduleDir) {
    copyModule(moduleDir, dir);
    return dir;
  }
  const r = rec.release || {};
  if (!r.module_url) {
    const bundled = bundledModuleDir(rec.cloud);
    if (bundled) {
      copyModule(bundled, dir);
      return dir;
    }
    throw new Error('No release module is available. Name a published release, pass --module-dir, or run this command from a factory checkout that includes the landing-zone module.');
  }
  if (!/^https:\/\//.test(r.module_url)) throw new Error('release.module_url must be https');
  const res = await fetch(r.module_url);
  if (!res.ok) throw new Error(`module download failed: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const sum = createHash('sha256').update(buf).digest('hex');
  if (r.module_sha256 && sum !== r.module_sha256) throw new Error(`module sha256 mismatch: expected ${r.module_sha256}, got ${sum}`);
  const tgz = join(workDir(rec.deployment_id), 'module.tar.gz');
  writeFileSync(tgz, buf);
  const stage = join(workDir(rec.deployment_id), 'stage');
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage);
  run('tar', ['-xzf', tgz, '-C', stage]);
  const top = readdirSync(stage).length === 1 ? join(stage, readdirSync(stage)[0]) : stage;
  const src = join(top, r.module_path || 'landing-zones/aws');
  if (!existsSync(join(src, 'main.tf'))) throw new Error(`no module at ${r.module_path || 'landing-zones/aws'} in the release tarball`);
  cpSync(src, dir, { recursive: true });
  rmSync(stage, { recursive: true, force: true });
  return dir;
}

export function tfEnv(rec) {
  mkdirSync(join(HOME, 'plugin-cache'), { recursive: true });
  return { ...awsEnv(rec), TF_IN_AUTOMATION: '1', TF_PLUGIN_CACHE_DIR: join(HOME, 'plugin-cache'), TF_INPUT: '0' };
}

export function writeTfvars(dir, tfvars) {
  const p = join(dir, 'deployment.auto.tfvars.json');
  writeFileSync(p, JSON.stringify(tfvars, null, 2), { mode: 0o600 });
  return p;
}

/** Force local state for a dry run. `-backend=false` leaves a declared GCS/S3 backend uninitialized, so plan then fails. */
export function useLocalBackend(moduleDir) {
  writeFileSync(join(moduleDir, 'backend_override.tf'), 'terraform {\n  backend "local" {}\n}\n');
}

export async function init(tf, rec, dir, { localState = false } = {}) {
  if (localState) useLocalBackend(dir);
  const args = localState
    ? ['init', '-input=false', '-reconfigure']
    : ['init', '-input=false', '-reconfigure',
      `-backend-config=bucket=${stateBucket(rec)}`, `-backend-config=key=${rec.aws.state_key || 'agent-factory/landing-zone.tfstate'}`,
      `-backend-config=region=${rec.aws.region}`, '-backend-config=use_lockfile=true', '-backend-config=encrypt=true'];
  const code = await stream(tf, args, { cwd: dir, env: tfEnv(rec), planOnly: localState });
  if (code !== 0) throw new Error('terraform init failed');
}

/** Pure: stateful resources a plan would delete or replace. */
export function statefulDestroys(planJson, guard = STATEFUL_TYPES) {
  return (planJson.resource_changes || [])
    .filter((c) => guard.has(c.type) && (c.change?.actions || []).includes('delete'))
    .map((c) => `${c.address} (${c.change.actions.join('/')})`);
}

export function summarize(planJson) {
  const n = { create: 0, update: 0, delete: 0, replace: 0 };
  for (const c of planJson.resource_changes || []) {
    const a = c.change?.actions || [];
    if (a.includes('delete') && a.includes('create')) n.replace++;
    else if (a.includes('delete')) n.delete++;
    else if (a.includes('create')) n.create++;
    else if (a.includes('update')) n.update++;
  }
  return n;
}

/** terraform plan -> plan file; refuses (throws) if any stateful resource would be destroyed or replaced. */
export async function plan(tf, rec, dir, { extra = [], lock = true, guard = STATEFUL_TYPES, planOnly = false } = {}) {
  const out = join(dir, 'factory.tfplan');
  const code = await stream(tf, ['plan', '-input=false', `-lock=${lock}`, `-out=${out}`, ...extra], { cwd: dir, env: tfEnv(rec), planOnly });
  if (code !== 0) throw new Error('terraform plan failed');
  const json = JSON.parse(run(tf, ['show', '-json', out], { cwd: dir, env: tfEnv(rec) }).out);
  const bad = statefulDestroys(json, guard);
  if (bad.length) {
    const err = new Error(`REFUSED: this plan would destroy or replace stateful resources:\n  ${bad.join('\n  ')}\nNothing was applied.`);
    err.code = 'STATEFUL_DESTROY';
    throw err;
  }
  return { file: out, summary: summarize(json), json };
}

export async function apply(tf, rec, dir, planFile) {
  const code = await stream(tf, ['apply', '-input=false', planFile], { cwd: dir, env: tfEnv(rec) });
  if (code !== 0) throw new Error('terraform apply failed');
}

/** Teardown: every non-stateful managed resource; stateful ones stay (and dependents of them make the plan fail). */
export function teardownTargets(stateList) {
  return stateList.split('\n').map((s) => s.trim()).filter(Boolean)
    .filter((a) => !a.startsWith('data.') && !/^module\./.test(a) || /^module\.[^.]+\.(?!data\.)/.test(a))
    .filter((a) => !KEEP_ON_TEARDOWN.test(a.replace(/^module\.[^.]+\./, '').split('.')[0]))
    .map((a) => a.replace(/\[.*\]$/, ''))
    .filter((a, i, all) => all.indexOf(a) === i);
}

/** Only for --destroy-data: drop prevent_destroy from the work copy so Terraform can delete stateful resources. */
export function stripPreventDestroy(dir) {
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.tf'))) {
    const p = join(dir, f);
    writeFileSync(p, readFileSync(p, 'utf8').replace(/prevent_destroy\s*=\s*true/g, 'prevent_destroy = false'));
  }
}

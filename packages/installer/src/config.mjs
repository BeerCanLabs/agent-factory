// Deployment config store. Local by default (outside any git checkout, mode 600); optional SSM mirror.
import { normalizeIngress, validateIngress } from './ingress.mjs';
import { MIRRORED, privateImageRef } from './mirror.mjs';
import { bootstrapTfvars } from './first-admin.mjs';
import { awsTierTfvars, validateTierFields } from './tiers.mjs';
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const SCHEMA_VERSION = 1;
export const HOME = process.env.FACTORY_INSTALLER_HOME || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'beercanlabs-factory');
export const deploymentsDir = () => join(HOME, 'deployments');
export const recordPath = (id) => join(deploymentsDir(), `${id}.json`);

export function listRecords() {
  return existsSync(deploymentsDir()) ? readdirSync(deploymentsDir()).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)) : [];
}

export function loadRecord(id) {
  const p = recordPath(id);
  if (!existsSync(p)) throw new Error(`no deployment record ${id} (${p}); run install first`);
  return migrateRecord(JSON.parse(readFileSync(p, 'utf8')));
}

/** Schema migrations, oldest first: MIGRATIONS[n] turns a schema-n record into schema n+1. `factory update` backs the
 * store up before a release with a newer schema runs these. */
export const MIGRATIONS = {};
export function migrateRecord(rec) {
  while (rec.schema_version < SCHEMA_VERSION) {
    const m = MIGRATIONS[rec.schema_version];
    if (!m) throw new Error(`no migration from config schema ${rec.schema_version}`);
    rec = { ...m(rec), schema_version: rec.schema_version + 1 };
  }
  if (rec.schema_version > SCHEMA_VERSION) throw new Error(`record schema ${rec.schema_version} is newer than this CLI (${SCHEMA_VERSION}); run factory update`);
  return rec;
}

export function saveRecord(rec) {
  const errs = validate(rec);
  if (errs.length) throw new Error(`deployment record invalid:\n  ${errs.join('\n  ')}`);
  mkdirSync(deploymentsDir(), { recursive: true, mode: 0o700 });
  chmodSync(HOME, 0o700);
  const p = recordPath(rec.deployment_id);
  writeFileSync(p, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
  chmodSync(p, 0o600);
  return p;
}

/** Lowercase letters, digits and dashes; 2–63 characters (schema v1). */
export const DEPLOYMENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;

export function isDeploymentId(id) {
  return DEPLOYMENT_ID_PATTERN.test(id || '');
}

/** Turn a human installation name into a deployment_id slug. */
export function slugifyDeploymentId(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const SECRETISH = /(token|password|secret|private_key|api_key|client_secret)/i;
const SAFE_SUFFIX = /(_names|_arn|_arns|_hosts|_ids)$/;
const LOOKS_SECRET = /(-----BEGIN|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[abp]-|sk-[A-Za-z0-9]{20,})/;

/** Structural validation against schema v1 plus the private-network and no-secrets rules. Returns error strings. */
export function validate(rec) {
  const e = [];
  const req = (cond, msg) => { if (!cond) e.push(msg); };
  req(rec && typeof rec === 'object', 'record must be an object');
  if (!rec || typeof rec !== 'object') return e;
  req(rec.schema_version === SCHEMA_VERSION, `schema_version must be ${SCHEMA_VERSION}`);
  req(isDeploymentId(rec.deployment_id), 'deployment_id must be lowercase letters, digits and dashes');
  if (rec.aws?.service_keys !== undefined) req(['existing', 'installer'].includes(rec.aws.service_keys), 'aws.service_keys must be existing or installer');
  req(['aws', 'gcp'].includes(rec.cloud), 'cloud must be aws or gcp');
  for (const err of validateTierFields(rec)) req(false, err);
  if (rec.cloud === 'aws') {
    req(/^[0-9]{12}$/.test(rec.aws?.account_id || ''), 'aws.account_id must be 12 digits');
    req(!!rec.aws?.region, 'aws.region is required');
  }
  const n = rec.network || {};
  req(['dual_homed', 'nat', 'none'].includes(n.egress_mode), 'network.egress_mode must be dual_homed, nat or none');
  if (n.egress_mode === 'none') req(n.acknowledge_no_egress === true, 'network.egress_mode=none needs network.acknowledge_no_egress=true (flagged by validation and CI)');
  const host = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
  req(host.test(n.auth_hostname || ''), 'network.auth_hostname must be a hostname');
  req(host.test(n.api_hostname || ''), 'network.api_hostname must be a hostname');
  for (const e of validateIngress(normalizeIngress(n))) req(false, e);
  for (const k of ['extra_public_hostnames', 'control_plane_hostnames']) if (n[k] !== undefined) req(Array.isArray(n[k]) && n[k].every((h) => host.test(h)), `network.${k} must be hostnames`);
  const fa = rec.identity?.first_admin;
  if (fa !== undefined) {
    req(fa && typeof fa === 'object' && ['pending', 'done'].includes(fa.state), 'identity.first_admin.state must be pending or done');
    req(!fa || !Object.keys(fa).some((k) => /^(token|secret|password)$/i.test(k)), 'identity.first_admin must not hold a token; only its sha256 and expiry');
    if (fa?.state === 'pending') req(/^[0-9a-f]{64}$/.test(fa.digest_sha256 || '') && !Number.isNaN(Date.parse(fa.expires_at || '')), 'identity.first_admin pending needs digest_sha256 (hex) and expires_at');
  }
  req(Array.isArray(rec.identity?.admin_emails) && rec.identity.admin_emails.length > 0 && rec.identity.admin_emails.every((m) => /^[^@\s]+@[^@\s]+$/.test(m)), 'identity.admin_emails: at least one email (the first admin)');
  if (rec.cloud === 'gcp') {
    req(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(rec.gcp?.project_id || ''), 'gcp.project_id must be a valid 6-30 character project id');
    if (rec.dns?.provider === 'clouddns') req(!!rec.dns.managed_zone, 'dns.managed_zone (an existing Cloud DNS public zone) is required when dns.provider is clouddns');
  }
  for (const [k, v] of Object.entries(rec.secrets || {})) {
    if (rec.cloud === 'gcp') req(/^(sm|gcpsm):\/\/|^projects\/[^/]+\/secrets\//.test(v), `secrets.${k} must be a Secret Manager reference (sm://name or projects/<p>/secrets/<name>), never a value`);
    else req(/^arn:aws:secretsmanager:/.test(v), `secrets.${k} must be a Secrets Manager ARN, never a value`);
  }
  for (const [k, v] of Object.entries(rec.images || {})) if (typeof v === 'string' && !['shared_runtime_commit', 'shared_runtime_repo', 'shared_runtime_image', 'shared_runtime_digest'].includes(k) && v) req(/@sha256:[0-9a-f]{64}$/.test(v), `images.${k} must be pinned by digest (repo@sha256:...)`);
  // The release manifest signs the shared runtime's digest beside its commit tag; the landing zone keeps the tag (RT1).
  if (rec.images?.shared_runtime_digest) req(/^sha256:[0-9a-f]{64}$/.test(rec.images.shared_runtime_digest), 'images.shared_runtime_digest must be sha256:<64 hex>');
  for (const [k, a] of Object.entries(rec.images?.agents || {})) req(/@sha256:[0-9a-f]{64}$/.test(a?.image || ''), `images.agents.${k}.image must be pinned by digest`);
  // RT1: the shared runtime is pinned by a tag naming its commit (never a digest or :latest).
  if (rec.images?.shared_runtime_image) req(/\/factory-agent-runtime:(?!latest$)[A-Za-z0-9_.-]+$/.test(rec.images.shared_runtime_image), 'images.shared_runtime_image must be <registry>/factory-agent-runtime:<commit tag>');
  walk(rec, '', (path, key, v) => {
    if (typeof v === 'string' && LOOKS_SECRET.test(v)) e.push(`${path}: looks like a secret value; store a Secrets Manager ARN instead`);
    if (key && SECRETISH.test(key) && !SAFE_SUFFIX.test(key) && !path.startsWith('secrets.') && typeof v === 'string' && v && !v.startsWith('arn:') && !/^[A-Z0-9_]+$/.test(v)) e.push(`${path}: secret-like setting must be a Secrets Manager ARN`);
  });
  return e;
}

function walk(o, path, fn) {
  if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) {
    const p = path ? `${path}.${k}` : k;
    fn(p, Array.isArray(o) ? '' : k, v);
    walk(v, p, fn);
  }
}

/**
 * The console host the installer routes itself (gap 4): on AWS with the factory (web) console head, a console_hostname
 * the record does not already route some other way. It joins the load balancer's front door, the certificate request
 * and the DNS records. A console host the operator already listed (extra_public_hostnames, control_plane_hostnames) is
 * theirs: nothing about it changes, so an existing deployment's routing, certificate and DNS stay as they are.
 */
export function installerConsoleHost(rec) {
  const n = rec?.network || {};
  const h = n.console_hostname;
  if (rec?.cloud === 'gcp' || !h || (n.console_head || 'factory') !== 'factory') return undefined;
  const routed = [n.auth_hostname, n.api_hostname, ...(n.extra_public_hostnames || []), ...(n.control_plane_hostnames || [])];
  return routed.includes(h) ? undefined : h;
}

/** Names the installer's ACM request covers: the sign-in and api hosts, plus the console host it routes. */
export function certificateNames(rec) {
  const n = rec.network;
  return [n.auth_hostname, n.api_hostname, installerConsoleHost(rec)].filter(Boolean);
}

/** DNS names ACM has published on a certificate. Empty while DescribeCertificate is still catching up. */
export function certificateDnsNames(cert) {
  const names = [];
  if (Array.isArray(cert?.SubjectAlternativeNames)) {
    for (const s of cert.SubjectAlternativeNames) if (typeof s === 'string' && s) names.push(s);
  }
  if (!names.length && typeof cert?.DomainName === 'string' && cert.DomainName) names.push(cert.DomainName);
  return names;
}

/** True when the certificate covers `host`, including a `*.example.com` SAN. Missing names never throw. */
export function certificateCoversHost(cert, host) {
  if (typeof host !== 'string' || !host) return false;
  return certificateDnsNames(cert).some((s) => s === host || (s.startsWith('*.') && host.split('.').slice(1).join('.') === s.slice(2)));
}

/** Stand-in certificate ARN for a plan-only run before the certificate exists (gap 1). Never applied. */
export const planOnlyCertificateArn = (rec) => `arn:aws:acm:${rec.aws?.region || 'us-east-1'}:${rec.aws?.account_id || '000000000000'}:certificate/plan-only-not-requested-yet`;

const PLAN_ONLY_IMAGE_DIGEST = `sha256:${'0'.repeat(64)}`;
const PLAN_ONLY_AWS_IMAGES = ['control_plane_image', 'gatekeeper_ingress_image', 'gatekeeper_egress_image', 'console_image'];

/** Stand-in digest-pinned image for a plan-only Terraform plan. Never written to the deployment record. */
export function planOnlyAwsImage(rec, key) {
  const repo = MIRRORED[key] || key.replace(/_image$/, '').replace(/_/g, '-');
  const host = rec.aws?.account_id
    ? `${rec.aws.account_id}.dkr.ecr.${rec.aws.region || 'us-east-1'}.amazonaws.com`
    : 'plan-only.invalid';
  return `${host}/${repo}@${PLAN_ONLY_IMAGE_DIGEST}`;
}

export const SERVICE_KEY_NAMES = ['GATEKEEPER_INGRESS', 'GATEKEEPER_EGRESS'];
export const serviceKeySecretName = (rec, k) => `factory/${rec.environment || 'prod'}/FACTORY_KEY_${k}`;

/** K7: the platform's own keys. The installer makes them before the apply; the landing zone gets only their ARNs. */
export const PLATFORM_KEY_NAMES = ['FACTORY_TOKEN', 'GATEKEEPER_INGRESS_TOKEN', 'FACTORY_RUN_TOKEN_KEY', 'FACTORY_CALLBACK_SIGNING_KEY', 'FACTORY_AS_SIGNING_KEY', 'ECHO_WEBHOOK_SECRET'];
export const platformKeySecretName = (rec, k) => `factory/${rec.environment || 'prod'}/${k}`;

/**
 * Gap 2: who owns the gatekeepers' service-key secrets. Decided once and kept in the record (aws.service_keys):
 * - `existing`: both secrets already exist (an S8-imported deployment). The landing zone looks them up by name and
 *   nothing about them changes.
 * - `installer`: neither exists (a fresh install). The installer creates them before the apply (never in Terraform, K5),
 *   records their ARNs in `secrets`, and the control plane registers them at startup.
 * One without the other is an error. A later run that finds both (say the record was lost) reads `existing`, which is
 * also correct: the control plane already holds their hashes.
 */
export function decideServiceKeys(rec, { exists = {} } = {}) {
  if (rec.aws?.service_keys) return rec.aws.service_keys;
  const have = SERVICE_KEY_NAMES.filter((k) => exists[k]);
  if (have.length === SERVICE_KEY_NAMES.length) return 'existing';
  if (have.length === 0) return 'installer';
  throw new Error(`only ${have.map((k) => serviceKeySecretName(rec, k)).join(', ')} exists; a deployment needs both gatekeeper service keys or neither (fresh install)`);
}

/** Stand-in service-key ARN for a plan-only run before the installer has created the secret. Never applied. */
const planOnlyServiceKeyArn = (rec, k) => `arn:aws:secretsmanager:${rec.aws?.region || 'us-east-1'}:${rec.aws?.account_id || '000000000000'}:secret:${serviceKeySecretName(rec, k)}-planonly`;

/** Landing-zone variables for this record: pass-through tfvars first, then the record's typed fields win. */
export function toTfvars(rec, { planOnly = false } = {}) {
  const n = rec.network, id = rec.identity || {}, img = rec.images || {};
  const v = { ...(rec.tfvars || {}) };
  const set = (k, val) => { if (val !== undefined && val !== null && val !== '') v[k] = val; };
  set('account_id', rec.aws?.account_id);
  set('aws_region', rec.aws?.region);
  set('environment', rec.environment || 'prod');
  set('egress_mode', n.egress_mode);
  set('acknowledge_no_egress', n.acknowledge_no_egress === true);
  set('egress_instance_type', n.egress_instance_type);
  if (rec.tier) {
    for (const [k, val] of Object.entries(awsTierTfvars(rec, { planOnly }))) set(k, val);
    if (v.enable_cloudflare_tunnel && !v.cloudflare_tunnel_token_secret_arn && !planOnly) {
      throw new Error('Cloudflare Free edge needs cloudflare_tunnel_token_secret_arn (Secrets Manager reference, never the token)');
    }
  }
  const ing = normalizeIngress(n);
  set('ingress_mode', ing.mode);
  set('ingress_cidrs', ing.mode === 'open' ? [] : ing.cidrs);
  set('auth_hostname', n.auth_hostname);
  set('api_hostname', n.api_hostname);
  const consoleHost = installerConsoleHost(rec);
  set('extra_public_hostnames', consoleHost ? [...(n.extra_public_hostnames || []), consoleHost] : n.extra_public_hostnames);
  set('control_plane_hostnames', n.control_plane_hostnames);
  // console_hostname is not a module input; installerConsoleHost() adds it to the front door when the installer routes it.
  set('garrison_hostname', n.garrison_hostname);
  set('admin_emails', (id.admin_emails || []).join(','));
  for (const [k, val] of Object.entries(bootstrapTfvars(rec))) set(k, val);
  set('certificate_arn', id.certificate_arn || (planOnly && rec.cloud !== 'gcp' ? planOnlyCertificateArn(rec) : undefined));
  if (rec.aws?.service_keys === 'installer') {
    v.seed_service_keys = true;
    v.service_key_secret_arns = Object.fromEntries(SERVICE_KEY_NAMES.map((k) => [k, rec.secrets?.[`FACTORY_KEY_${k}`] || (planOnly ? planOnlyServiceKeyArn(rec, k) : undefined)]));
    const missing = SERVICE_KEY_NAMES.filter((k) => !v.service_key_secret_arns[k]);
    if (missing.length) throw new Error(`service keys ${missing.join(', ')} are not created yet; run factory install`);
  }
  // K7: ARNs only. A record from before the installer made these names none, and the landing zone looks them up by name.
  const platformKeys = Object.fromEntries(PLATFORM_KEY_NAMES.map((k) => [k, rec.secrets?.[k] || (planOnly ? `arn:aws:secretsmanager:${rec.aws?.region || 'us-east-1'}:${rec.aws?.account_id || '000000000000'}:secret:${platformKeySecretName(rec, k)}-planonly` : undefined)]));
  if (rec.cloud !== 'gcp' && Object.values(platformKeys).every(Boolean)) v.platform_key_secret_arns = platformKeys;
  set('access_team_domain', id.access_team_domain);
  set('access_aud', id.access_aud);
  set('factory_public_base_url', id.public_base_url || `https://${n.api_hostname}`);
  set('factory_login_base_url', id.login_base_url || `https://${n.auth_hostname}`);
  set('factory_login_allowed_origins', id.login_allowed_origins || [`https://${n.auth_hostname}`, ...(n.console_hostname ? [`https://${n.console_hostname}`] : [])]);
  // Platform images: the task definitions get the adopter's private ECR copy (same digest or tag), never the release's
  // public URI, because the factory's tasks have no route to the internet (src/mirror.mjs copies them before the apply).
  for (const k of Object.keys(MIRRORED)) set(k, rec.aws?.account_id ? privateImageRef(rec, k) : img[k]);
  if (planOnly) {
    for (const k of PLAN_ONLY_AWS_IMAGES) if (!v[k]) v[k] = planOnlyAwsImage(rec, k);
  }
  for (const k of ['garrison_image', 'shared_runtime_commit', 'shared_runtime_repo']) set(k, img[k]);
  if (img.agents && typeof img.agents === 'object') v.agents = img.agents;
  for (const [name, arn] of Object.entries(rec.secrets || {})) {
    if (name === 'AGENT_SOURCE_GIT_TOKEN') v.agent_source_token_secret_arn = arn;
    if (name === 'BUZZ_INVITE_CODE') v.buzz_invite_code_secret_arn = arn;
  }
  return v;
}

/** SSM layout: /factory/<id>/<section> (String, Intelligent-Tiering), never secret values. */
export function ssmParams(rec) {
  const out = {};
  for (const [k, val] of Object.entries(rec)) out[`/factory/${rec.deployment_id}/${k}`] = JSON.stringify(val);
  return out;
}

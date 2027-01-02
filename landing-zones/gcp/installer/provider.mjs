#!/usr/bin/env node
// GCP provider for the factory installer. Runs LOCALLY on the adopter's machine, as the adopter
// (gcloud user credentials / ADC). Reads the deployment record from the local config store
// (~/.config/beercanlabs-factory/deployments/<id>.json, mode 600, secrets only as references),
// never from git. The installer CLI calls these exports; `node provider.mjs` is a standalone fallback.
//
//   node provider.mjs plan  --deployment acme-gcp-dev [--module <dir>]
//   node provider.mjs apply --deployment acme-gcp-dev [--module <dir>] [--yes]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, randomBytes } from 'node:crypto';

export const EGRESS_MODES = ['dual_homed', 'nat', 'none'];
export const INGRESS_MODES = ['cloudflare', 'cidrs', 'open'];
export const GENERATED_SECRETS = [
  'FACTORY_TOKEN', 'FACTORY_CALLBACK_SIGNING_KEY', 'FACTORY_GATEKEEPER_EGRESS_TOKEN',
  'GATEKEEPER_INGRESS_TOKEN', 'GATEKEEPER_INGRESS_OPERATOR_TOKEN',
];
// P-256 private keys, made once like the tokens above. Only the control plane may read them (S1).
export const GENERATED_SIGNING_KEYS = ['FACTORY_AS_SIGNING_KEY'];
// The gatekeepers sign in to the control plane with these as machine keys (service:gatekeeper-egress / -ingress). The
// control plane registers their hashes at start (FACTORY_SEED_KEY_*, packages/control-plane/src/service-key-seed.ts),
// which only accepts `fk_` + 32 or more characters. A secret carries the label key-format=fk once its value has that
// shape, so an install made before this existed is upgraded without anyone reading a secret value.
export const SERVICE_KEY_SECRETS = ['FACTORY_GATEKEEPER_EGRESS_TOKEN', 'GATEKEEPER_INGRESS_OPERATOR_TOKEN'];
export const SERVICE_KEY_LABEL = 'key-format=fk';
export const PLATFORM_IMAGES = ['control_plane', 'gatekeeper_ingress', 'gatekeeper_egress', 'console'];
export const REQUIRED_APIS = [
  'cloudresourcemanager.googleapis.com', 'serviceusage.googleapis.com', 'cloudbilling.googleapis.com',
  'compute.googleapis.com', 'run.googleapis.com', 'artifactregistry.googleapis.com', 'secretmanager.googleapis.com',
  'storage.googleapis.com', 'iam.googleapis.com', 'dns.googleapis.com', 'certificatemanager.googleapis.com',
];
// Tier settings this module implements, by variable name. The installer refuses any other choice (gcp.mjs).
export const TIER_SETTINGS = ['gatekeeper_egress_machine_type', 'ledger_retention_days', 'log_retention_days', 'console_min_instances'];
// Resource types whose deletion or replacement loses agent data or identity. A plan touching them fails.
export const STATEFUL_TYPES = new Set([
  'google_storage_bucket', 'google_artifact_registry_repository', 'google_secret_manager_secret',
  'google_filestore_instance', 'google_sql_database_instance', 'google_firestore_database',
  'google_bigquery_dataset', 'google_compute_disk', 'google_kms_crypto_key', 'google_pubsub_topic',
]);

export const configPath = (id, home = homedir()) => join(home, '.config', 'beercanlabs-factory', 'deployments', `${id}.json`);

export function loadDeployment(id, home = homedir()) {
  const p = configPath(id, home);
  const mode = statSync(p).mode & 0o777;
  if (mode & 0o077) throw new Error(`${p} must be chmod 600 (is ${mode.toString(8)})`);
  return JSON.parse(readFileSync(p, 'utf8'));
}

const SECRETY = /(token|secret|password|private_?key|api_?key|credential)/i;
const isRef = (v) => typeof v === 'string' && /^(sm|gcpsm|arn|op|vault):\/\//.test(v);

// Callers (the installer CLI or the standalone runner) name the deployment as cfg.id or cfg.deployment_id.
export function deploymentId(cfg) {
  const id = cfg.id ?? cfg.deployment_id;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id ?? '')) throw new Error('deployment id (cfg.id or cfg.deployment_id) is required: lowercase letters, digits and dashes');
  return id;
}

/** The project for agent identities (S1). When the record names none: the factory project's id plus "-agents", within 30 characters. */
export function identityProject(cfg) {
  const g = cfg.gcp ?? {};
  return g.agent_identity_project_id || `${String(g.project_id ?? '').slice(0, 23).replace(/-+$/, '')}-agents`;
}

export function validate(cfg) {
  const errs = [];
  try { deploymentId(cfg); } catch (e) { errs.push(e.message); }
  const g = cfg.gcp ?? {};
  if (cfg.cloud !== 'gcp') errs.push('cloud must be "gcp"');
  if (Boolean(cfg.oidc?.issuer) !== Boolean(cfg.oidc?.audience)) errs.push('oidc.issuer and oidc.audience go together: set both for an external IdP, or neither');
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(g.project_id ?? '')) errs.push('gcp.project_id must be a valid 6-30 char project id');
  // S1: the control plane administers agent accounts in this project, so it must hold nothing else.
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(identityProject(cfg))) errs.push('gcp.agent_identity_project_id must be a valid 6-30 char project id (a project that holds only agent identities)');
  else if (identityProject(cfg) === g.project_id) errs.push('gcp.agent_identity_project_id must not be the factory\'s own project');
  if (g.lock_ledger_retention === true && g.acknowledge_permanent_ledger_lock !== true) errs.push('gcp.lock_ledger_retention can never be undone; it requires acknowledge_permanent_ledger_lock: true');
  if (g.perimeter && !(/^[0-9]+$/.test(String(g.perimeter.access_policy_id ?? '')) && ['dry_run', 'enforced'].includes(g.perimeter.mode ?? 'dry_run') && g.perimeter.operators?.length)) errs.push('gcp.perimeter needs a numeric access_policy_id, mode dry_run or enforced, and at least one operator identity');
  if (g.create_project && !/^[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$/.test(g.billing_account ?? '')) errs.push('gcp.billing_account is required to create a project');
  if (!cfg.base_domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(cfg.base_domain)) errs.push('base_domain is required');
  for (const [k, h] of Object.entries(cfg.hostnames ?? {}).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x, i) => [`${k}[${i}]`, x]) : [[k, v]]))) {
    if (h && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h)) errs.push(`hostnames.${k} is not a valid hostname`);
  }
  if (cfg.dns?.provider === 'cloud_dns' && !cfg.dns.managed_zone) errs.push('dns.managed_zone is required when dns.provider is cloud_dns');
  const mode = cfg.egress_mode ?? 'dual_homed';
  if (!EGRESS_MODES.includes(mode)) errs.push(`egress_mode must be one of ${EGRESS_MODES.join(', ')}`);
  if (mode === 'none' && cfg.acknowledge_no_egress !== true) errs.push('egress_mode "none" requires acknowledge_no_egress: true (agents and gatekeeper-egress get no internet)');
  // Who may reach the load balancer is the adopter's choice: cloudflare (published ranges pinned in ingress_cidrs), cidrs
  // (their own list) or open (any source). Like the Terraform variable, ingress_mode has no silent default: a record
  // without it is accepted only when it carries the earlier explicit ingress_cidrs list (legacy meaning: mode cidrs).
  const cidrs = cfg.ingress_cidrs ?? [];
  const legacyList = cfg.ingress_mode === undefined && cidrs.length > 0;
  const imode = legacyList ? 'cidrs' : cfg.ingress_mode;
  if (imode === undefined) errs.push('ingress_mode is required: cloudflare, cidrs or open (who may reach the load balancer is a deployment choice)');
  else if (!INGRESS_MODES.includes(imode)) errs.push(`ingress_mode must be one of ${INGRESS_MODES.join(', ')}`);
  else if (imode === 'open') { if (cidrs.length) errs.push('ingress_cidrs must be empty when ingress_mode is open'); }
  else if (!cidrs.length || cidrs.some((c) => /\/0$/.test(c))) errs.push('ingress_cidrs must be non-empty and may not contain /0 (use ingress_mode "open" to allow any source)');
  for (const n of PLATFORM_IMAGES.filter((n) => n !== 'console')) {
    if (!/@sha256:[0-9a-f]{64}$/.test(cfg.release?.images?.[n] ?? '')) errs.push(`release.images.${n} must be pinned by digest`);
  }
  // RT1, L4: the runtime is copied by the digest the release was signed with, and an agent record names its commit.
  const rt = cfg.release?.shared_runtime;
  if (rt) {
    if (!/^[^\s@]+$/.test(rt.image ?? '')) errs.push('release.shared_runtime.image (shared_runtime_image) must be an image reference with its commit tag');
    if (!/^sha256:[0-9a-f]{64}$/.test(rt.digest ?? '')) errs.push('release.shared_runtime.digest (shared_runtime_digest) is missing: the release does not say which runtime image it was signed with');
    if (!/^[0-9a-f]{40}$/.test(rt.commit ?? '')) errs.push('release.shared_runtime.commit (shared_runtime_commit) must be the full commit the runtime was built from');
  }
  if (cfg.release?.workspace && !/@sha256:[0-9a-f]{64}$/.test(cfg.release.workspace)) errs.push('release.workspace (workspace_image) must be pinned by digest');
  (function walk(o, path) {
    for (const [k, v] of Object.entries(o ?? {})) {
      if (v && typeof v === 'object') walk(v, `${path}${k}.`);
      else if (SECRETY.test(k) && v !== '' && typeof v === 'string' && !isRef(v)) errs.push(`${path}${k} looks like a secret value; store a reference (sm://...) instead`);
    }
  })(cfg, '');
  return errs;
}

/** What the operator should know before applying. None of these stops an install. */
export function warnings(cfg) {
  const out = [];
  const p = cfg.gcp?.perimeter;
  if (!p) out.push('No service perimeter: agents can reach Google-hosted services outside this factory (E6). It needs a Google Cloud organization; set gcp.perimeter (see the module README).');
  else if ((p.mode ?? 'dry_run') === 'dry_run') out.push('The service perimeter is in dry_run mode: it logs violations and blocks nothing. Set gcp.perimeter.mode to enforced once the log is clean (E6).');
  if (cfg.gcp?.lock_ledger_retention) out.push('The ledger bucket\'s retention will be locked permanently. Nobody can undo this, and the project cannot be deleted until every ledger object has aged out.');
  return out;
}

export function registry(cfg) {
  const env = cfg.environment ?? 'dev';
  return `${cfg.gcp.region ?? 'us-central1'}-docker.pkg.dev/${cfg.gcp.project_id}/factory-${env}-platform`;
}

// Image refs Terraform deploys: the mirrored copy in the deployment's own Artifact Registry, same digest.
export function mirroredImage(cfg, name) {
  const src = cfg.release?.images?.[name];
  if (!src) return '';
  const digest = src.slice(src.indexOf('@'));
  return `${registry(cfg)}/${name.replace(/_/g, '-')}${digest}`;
}

const RUNTIME_REPOSITORY = 'factory-agent-runtime';

/** Every image the deployment runs: its name in the deployment's registry, where the release published it, and its digest. */
export function mirrorPlan(cfg) {
  const out = PLATFORM_IMAGES.filter((n) => cfg.release?.images?.[n]).map((n) => {
    const source = cfg.release.images[n];
    return { name: n.replace(/_/g, '-'), source, digest: source.slice(source.indexOf('@') + 1) };
  });
  const rt = cfg.release?.shared_runtime;
  if (rt) out.push({ name: RUNTIME_REPOSITORY, source: `${rt.image.replace(/:[^:/]+$/, '')}@${rt.digest}`, digest: rt.digest });
  // RT10: the runtime with a workspace, beside it in the same repository.
  const ws = cfg.release?.workspace;
  if (ws) out.push({ name: RUNTIME_REPOSITORY, source: ws, digest: ws.slice(ws.indexOf('@') + 1) });
  return out;
}

export function toTfvars(cfg) {
  const rt = cfg.release?.shared_runtime;
  const g = cfg.gcp;
  return {
    project_id: g.project_id,
    region: g.region ?? 'us-central1',
    zone_suffix: g.zone_suffix ?? '',
    environment: cfg.environment ?? 'dev',
    base_domain: cfg.base_domain,
    // Hostnames come only from the config store (installer proposes auth./api./factory.<base>; adopter may rename).
    auth_hostname: cfg.hostnames?.auth ?? '',
    api_hostname: cfg.hostnames?.api ?? '',
    console_hostname: cfg.hostnames?.console ?? '',
    enable_console: Boolean(cfg.hostnames?.console),
    extra_public_hostnames: cfg.hostnames?.extra ?? [],
    dns_provider: cfg.dns?.provider === 'cloud_dns' ? 'cloud_dns' : 'external',
    dns_managed_zone: cfg.dns?.managed_zone ?? '',
    dns_project_id: cfg.dns?.project_id ?? '',
    egress_mode: cfg.egress_mode ?? 'dual_homed',
    acknowledge_no_egress: cfg.acknowledge_no_egress === true,
    agent_identity_project_id: identityProject(cfg),
    shared_runtime_image: rt ? `${registry(cfg)}/${RUNTIME_REPOSITORY}@${rt.digest}` : '',
    workspace_image: cfg.release?.workspace ? `${registry(cfg)}/${RUNTIME_REPOSITORY}${cfg.release.workspace.slice(cfg.release.workspace.indexOf('@'))}` : '',
    shared_runtime_commit: rt?.commit ?? '',
    shared_runtime_repo: rt?.repo ?? '',
    lock_ledger_retention: g.lock_ledger_retention === true,
    gatekeeper_private_hosts: g.gatekeeper_private_hosts ?? [],
    enforce_declared_actions: g.enforce_declared_actions !== false,
    ...(g.perimeter ? { perimeter: { access_policy_id: String(g.perimeter.access_policy_id), mode: g.perimeter.mode ?? 'dry_run', operators: g.perimeter.operators } } : {}),
    // Tier settings. Left out when the record has no tier, so the module's own defaults apply.
    ...Object.fromEntries(TIER_SETTINGS.filter((k) => cfg[k] !== undefined).map((k) => [k, cfg[k]])),
    ingress_mode: cfg.ingress_mode ?? ((cfg.ingress_cidrs ?? []).length ? 'cidrs' : undefined),
    ingress_cidrs: cfg.ingress_mode === 'open' ? [] : (cfg.ingress_cidrs ?? []),
    admin_emails: (cfg.admin_emails ?? []).join(','),
    bootstrap_token_sha256: cfg.bootstrap_token_sha256 ?? '',
    bootstrap_token_expires_at: cfg.bootstrap_token_expires_at ?? '',
    oidc_issuer: cfg.oidc?.issuer ?? '',
    oidc_audience: cfg.oidc?.audience ?? '',
    control_plane_image: mirroredImage(cfg, 'control_plane'),
    gatekeeper_ingress_image: mirroredImage(cfg, 'gatekeeper_ingress'),
    gatekeeper_egress_image: mirroredImage(cfg, 'gatekeeper_egress'),
    console_image: mirroredImage(cfg, 'console'),
  };
}

export const stateBucket = (cfg) => `factory-tfstate-${cfg.gcp.project_id}`;

// Returns every planned delete or replace of a stateful resource. Terraform encodes a replace as ['delete','create']
// or ['create','delete'], so checking for 'delete' covers both. Non-empty means: refuse to apply.
export function statefulDestroys(planJson) {
  return (planJson.resource_changes ?? [])
    .filter((rc) => STATEFUL_TYPES.has(rc.type) && (rc.change?.actions ?? []).includes('delete'))
    .map((rc) => `${rc.address} (${rc.change.actions.join('+')})`);
}

// ---- standalone runner -----------------------------------------------------------------------
function planOnlyEnv() {
  return { ...process.env, PYTHONWARNINGS: 'ignore', GRPC_VERBOSITY: 'ERROR' };
}

function cleanPlanOnlyOutput(text) {
  return String(text || '')
    .split('\n')
    .filter((line) => !/InsecureRequestWarning|FutureWarning|warnings\.warn|terraform apply|To perform exactly these actions|Note: You didn't use the -out option|Backend initialization required|please run "terraform init"|Initial configuration of the requested backend/i.test(line))
    .join('\n');
}

function run(cmd, args, opts = {}) {
  // `input` needs a piped stdin: with an inherited stdin spawnSync silently drops it (an empty secret payload).
  const stdin = opts.input !== undefined ? 'pipe' : opts.capture ? 'ignore' : 'inherit';
  const env = opts.planOnly ? planOnlyEnv() : process.env;
  const capture = Boolean(opts.capture || opts.planOnly);
  const r = spawnSync(cmd, args, { stdio: capture ? [stdin, 'pipe', 'pipe'] : [stdin, 'inherit', 'inherit'], encoding: 'utf8', input: opts.input, cwd: opts.cwd, env });
  if (opts.planOnly && !opts.capture) {
    const out = cleanPlanOnlyOutput(`${r.stdout || ''}${r.stderr || ''}`);
    if (out) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
  }
  if (r.status !== 0 && !opts.allowFail) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')} … failed (exit ${r.status})`);
  return r;
}
const ok = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;

const which = (bin) => String(spawnSync('which', [bin], { encoding: 'utf8' }).stdout ?? '').trim().split('\n')[0];

/** crane signs in through docker-credential-gcloud, which is installed beside gcloud and often is not on PATH. */
function findCredentialHelper() {
  if (which('docker-credential-gcloud') || !which('gcloud')) return;
  const dir = dirname(realpathSync(which('gcloud')));
  if (existsSync(join(dir, 'docker-credential-gcloud'))) process.env.PATH = `${process.env.PATH ?? ''}${delimiter}${dir}`;
}

/**
 * Cloud Run works as an agent account of the project. A teardown can leave that account deleted, and then every new
 * service is refused. Creates it again when the project has no live one.
 */
export function ensureCloudRunServiceAgent(project) {
  const policy = run('gcloud', ['projects', 'get-iam-policy', project, '--format=json'], { capture: true, allowFail: true });
  let bindings;
  try { bindings = JSON.parse(policy.stdout).bindings ?? []; } catch { return; } // not ours to read: Terraform reports what is missing
  const live = /^serviceAccount:service-\d+@serverless-robot-prod\.iam\.gserviceaccount\.com$/;
  if (bindings.some((b) => b.role === 'roles/run.serviceAgent' && b.members?.some((m) => live.test(m)))) return;
  console.log('Cloud Run has no live service agent in this project: creating it.');
  run('gcloud', ['beta', 'services', 'identity', 'create', '--service=run.googleapis.com', `--project=${project}`], { allowFail: true });
}

const newSigningKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });

/** The project that holds only agent identities (S1). Created with the factory project; it runs nothing, so it needs no billing. */
function ensureIdentityProject(cfg) {
  const p = identityProject(cfg);
  if (!ok('gcloud', ['projects', 'describe', p])) {
    if (!cfg.gcp.create_project) throw new Error(`Agent identity project ${p} not found and gcp.create_project is false. Create it, or name an existing empty project in gcp.agent_identity_project_id`);
    run('gcloud', ['projects', 'create', p, '--name=Agent Factory agents']);
  }
  run('gcloud', ['services', 'enable', 'iam.googleapis.com', `--project=${p}`]);
  // Unset means enforced: Google blocks use of an account from another project by default.
  const policy = run('gcloud', ['resource-manager', 'org-policies', 'describe', 'iam.disableCrossProjectServiceAccountUsage', '--effective', `--project=${p}`, '--format=json'], { capture: true, allowFail: true });
  let allowed = false;
  try { const b = JSON.parse(policy.stdout).booleanPolicy; allowed = Boolean(b) && b.enforced !== true; } catch { /* unreadable: warn below */ }
  if (!allowed) console.warn(`WARNING: ${p} may not allow its accounts to be used from another project, and agents would not start. An organization policy administrator must run:\n  gcloud resource-manager org-policies disable-enforce iam.disableCrossProjectServiceAccountUsage --project=${p}`);
}

export function preflight(cfg, { planOnly = false } = {}) {
  const bins = planOnly ? ['gcloud', 'terraform'] : ['gcloud', 'terraform', 'crane'];
  for (const bin of bins) if (!ok('which', [bin])) throw new Error(`${bin} not found on PATH (brew install --cask google-cloud-sdk; brew install terraform crane)`);
  const acct = run('gcloud', ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)'], { capture: true, planOnly }).stdout.trim();
  if (!acct) throw new Error('No active gcloud account: run `gcloud auth login` and `gcloud auth application-default login`');
  // GOOGLE_OAUTH_ACCESS_TOKEN (a short-lived user or workload token) stands in for ADC on headless hosts; Terraform's
  // Google provider reads the same variable. It is never logged or written to disk.
  if (!process.env.GOOGLE_OAUTH_ACCESS_TOKEN && !ok('gcloud', ['auth', 'application-default', 'print-access-token'])) throw new Error('No ADC: run `gcloud auth application-default login` (or set GOOGLE_OAUTH_ACCESS_TOKEN on a headless host)');
  const p = cfg.gcp.project_id;
  if (!ok('gcloud', ['projects', 'describe', p])) {
    if (planOnly) return;
    if (!cfg.gcp.create_project) throw new Error(`Project ${p} not found and gcp.create_project is false`);
    run('gcloud', ['projects', 'create', p, `--name=${cfg.gcp.project_name ?? 'Agent Factory'}`]);
    run('gcloud', ['billing', 'projects', 'link', p, `--billing-account=${cfg.gcp.billing_account}`]);
  }
  if (planOnly) return;
  ensureIdentityProject(cfg);
  run('gcloud', ['services', 'enable', ...REQUIRED_APIS, `--project=${p}`]);
  ensureCloudRunServiceAgent(p);
  const b = stateBucket(cfg);
  if (!ok('gcloud', ['storage', 'buckets', 'describe', `gs://${b}`, `--project=${p}`])) {
    run('gcloud', ['storage', 'buckets', 'create', `gs://${b}`, `--project=${p}`, `--location=${cfg.gcp.region ?? 'us-central1'}`, '--uniform-bucket-level-access', '--public-access-prevention']);
    run('gcloud', ['storage', 'buckets', 'update', `gs://${b}`, '--versioning']);
  }
  // Generated platform secrets: created once, value never printed or written to disk.
  const prefix = `factory-${cfg.environment ?? 'dev'}-`;
  for (const s of [...GENERATED_SECRETS, ...GENERATED_SIGNING_KEYS]) {
    const id = prefix + s;
    const isKey = SERVICE_KEY_SECRETS.includes(s);
    // Seeded once: skip only when an enabled version exists, so a run that created the secret but failed before
    // adding its value is completed on the next run. An existing value is never replaced.
    let hasValue = false;
    if (ok('gcloud', ['secrets', 'describe', id, `--project=${p}`])) {
      const v = run('gcloud', ['secrets', 'versions', 'list', id, `--project=${p}`, '--filter=state:ENABLED', '--limit=1', '--format=value(name)'], { capture: true });
      hasValue = Boolean(v.stdout.trim());
    } else run('gcloud', ['secrets', 'create', id, `--project=${p}`, '--replication-policy=automatic']);
    if (hasValue && !isKey) continue;
    if (hasValue) {
      // A service key made before keys needed the fk_ shape: its label is missing. Give it a new fk_ version (the old
      // value is never read), then mark it. Callers pick the new version up when they restart (see rollEgressIfStale).
      const l = run('gcloud', ['secrets', 'describe', id, `--project=${p}`, '--format=value(labels.key-format)'], { capture: true });
      if (l.stdout.trim() === 'fk') continue;
    }
    run('gcloud', ['secrets', 'versions', 'add', id, `--project=${p}`, '--data-file=-'], { input: GENERATED_SIGNING_KEYS.includes(s) ? newSigningKey() : (isKey ? 'fk_' : '') + randomBytes(32).toString('base64url') });
    if (isKey) run('gcloud', ['secrets', 'update', id, `--project=${p}`, `--update-labels=${SERVICE_KEY_LABEL}`]);
  }
}

/**
 * The egress VM reads its service key once, at boot (cloud-init), and Terraform updates a VM's metadata in place
 * without restarting it. So after a service key gets a newer version than the VM's last start, restart the VM: it
 * boots, reads the current key and presents it to the control plane. Idempotent; metadata only, no secret value is
 * read. Returns the VM name when it reset it. Run after apply.
 */
export function rollEgressIfStale(cfg) {
  const p = cfg.gcp.project_id;
  const env = cfg.environment ?? 'dev';
  const name = `factory-${env}-gatekeeper-egress`;
  const vm = run('gcloud', ['compute', 'instances', 'list', `--project=${p}`, `--filter=name=${name}`, '--format=value(name,zone.basename(),lastStartTimestamp)'], { capture: true, allowFail: true }).stdout.trim().split('\n')[0];
  if (!vm) return undefined;
  const [, zone, started] = vm.split(/\s+/);
  const since = Date.parse(started);
  // createTime is asked for in UTC with an explicit Z: gcloud's default value() drops the zone, which Date.parse would read as local time.
  const newest = SERVICE_KEY_SECRETS.map((s) => run('gcloud', ['secrets', 'versions', 'list', `factory-${env}-${s}`, `--project=${p}`, '--limit=1', "--format=value(createTime.date('%Y-%m-%dT%H:%M:%SZ', tz=UTC))"], { capture: true, allowFail: true }).stdout.trim()).map((t) => Date.parse(t)).filter((t) => !Number.isNaN(t));
  if (!newest.length || !(Math.max(...newest) > since)) return undefined;
  // Stop and start, not reset: a reset does not move lastStartTimestamp, so every later run would reset it again.
  console.log(`Service key is newer than ${name}'s last start: restarting the VM so it reads it.`);
  run('gcloud', ['compute', 'instances', 'stop', name, `--zone=${zone}`, `--project=${p}`]);
  run('gcloud', ['compute', 'instances', 'start', name, `--zone=${zone}`, `--project=${p}`]);
  return name;
}

export function mirrorImages(cfg) {
  // The platform repo itself is Terraform-owned (google_artifact_registry_repository.platform).
  const region = cfg.gcp.region ?? 'us-central1';
  run('gcloud', ['auth', 'configure-docker', `${region}-docker.pkg.dev`, '--quiet']);
  findCredentialHelper();
  for (const { name, source, digest } of mirrorPlan(cfg)) {
    const have = run('gcloud', ['artifacts', 'docker', 'images', 'describe', `${registry(cfg)}/${name}@${digest}`, `--project=${cfg.gcp.project_id}`, '--format=value(image_summary.digest)'], { capture: true, allowFail: true });
    if (have.status === 0 && String(have.stdout).includes(digest)) { console.log(`${name}: already in the registry`); continue; }
    run('crane', ['copy', source, `${registry(cfg)}/${name}:${cfg.release.version ?? 'mirror'}-${digest.slice(-12)}`]);
  }
}

// True when the platform Artifact Registry already exists (a re-run or upgrade), so images can be mirrored before any apply.
export function platformRegistryExists(cfg) {
  const env = cfg.environment ?? 'dev';
  return ok('gcloud', ['artifacts', 'repositories', 'describe', `factory-${env}-platform`, `--location=${cfg.gcp.region ?? 'us-central1'}`, `--project=${cfg.gcp.project_id}`]);
}

export function terraform(cfg, action, moduleDir, yes = false, { planOnly = false } = {}) {
  const id = deploymentId(cfg);
  const work = join(homedir(), '.config', 'beercanlabs-factory', 'work', id);
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const vars = join(work, 'gcp.auto.tfvars.json');
  writeFileSync(vars, JSON.stringify(toTfvars(cfg), null, 2), { mode: 0o600 });
  const tf = (args, o) => run('terraform', [`-chdir=${moduleDir}`, ...args], { ...o, planOnly });
  if (planOnly) {
    writeFileSync(join(moduleDir, 'backend_override.tf'), 'terraform {\n  backend "local" {}\n}\n');
    tf(['init', '-input=false', '-reconfigure']);
  } else tf(['init', '-input=false', '-reconfigure', `-backend-config=bucket=${stateBucket(cfg)}`, `-backend-config=prefix=factory/${id}`]);
  const planFile = join(work, 'gcp.tfplan');
  for (const w of warnings(cfg)) console.warn(`WARNING: ${w}`);
  const guardedPlan = () => {
    tf(['plan', '-input=false', `-var-file=${vars}`, `-out=${planFile}`]);
    const destroys = statefulDestroys(JSON.parse(tf(['show', '-json', planFile], { capture: true }).stdout));
    if (destroys.length) throw new Error(`Plan would destroy or replace stateful resources; refusing (nothing applied):\n  ${destroys.join('\n  ')}`);
  };
  if (action === 'apply') {
    if (!yes) throw new Error('Re-run with --yes to apply (run plan first and review it)');
    // Guard the FULL plan before anything is applied, so a refused plan never leaves a half-applied bootstrap.
    guardedPlan();
    // Bootstrap only what the image mirror needs, then mirror release digests before the full plan.
    // When the registry already exists, mirror first, so a failed mirror applies nothing at all.
    const mirroredFirst = platformRegistryExists(cfg);
    if (mirroredFirst) mirrorImages(cfg);
    const boot = join(work, 'gcp-bootstrap.tfplan');
    tf(['plan', '-input=false', `-var-file=${vars}`, '-target=google_project_service.apis', '-target=google_artifact_registry_repository.platform', `-out=${boot}`]);
    const bd = statefulDestroys(JSON.parse(tf(['show', '-json', boot], { capture: true }).stdout));
    if (bd.length) throw new Error(`Bootstrap plan would destroy stateful resources; refusing:\n  ${bd.join('\n  ')}`);
    tf(['apply', '-input=false', boot]);
    try {
      if (!mirroredFirst) mirrorImages(cfg);
    } catch (e) {
      // The bootstrap only enables APIs and creates the platform Artifact Registry; both are idempotent, and a re-run retries the mirror.
      throw new Error(`Image mirror failed after the bootstrap (APIs and the platform Artifact Registry) was applied; nothing else was applied. Fix the cause and re-run apply to retry the mirror.\n  ${e.message}`);
    }
  }
  // Re-plan after the bootstrap and image mirror (the guard runs again on the plan that is applied).
  guardedPlan();
  console.log('Plan guard: no stateful resource is deleted or replaced.');
  if (action !== 'apply') return [];
  tf(['apply', '-input=false', planFile]);
  const records = JSON.parse(tf(['output', '-json', 'dns_records'], { capture: true }).stdout || '[]');
  for (const r of records) console.log(`DNS: ${r.type} ${r.name} -> ${r.value}`);
  return records;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  const action = argv[0];
  const arg = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const id = arg('--deployment');
  const moduleDir = arg('--module') ?? join(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    if (!['plan', 'apply', 'validate'].includes(action) || !id) throw new Error('usage: provider.mjs <validate|plan|apply> --deployment <id> [--module <dir>] [--yes]');
    const cfg = { id, ...loadDeployment(id) };
    const errs = validate(cfg);
    if (errs.length) throw new Error(`Invalid deployment ${id}:\n  ${errs.join('\n  ')}`);
    if (action === 'validate') { console.log(`${id}: valid`); process.exit(0); }
    preflight(cfg);
    terraform(cfg, action, moduleDir, argv.includes('--yes'));
  } catch (e) {
    console.error(String(e.message ?? e));
    process.exit(1);
  }
}

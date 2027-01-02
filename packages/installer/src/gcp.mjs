// GCP target for `factory install | plan | upgrade | status | teardown`. It is an equal target to AWS: the same
// prompts, the same deployment record (~/.config/beercanlabs-factory/deployments/<id>.json, mode 600, outside git),
// the same endpoint renaming and DNS automation, and the same stateful-destroy plan guard.
// The GCP landing-zone module ships its own provider (landing-zones/gcp/installer/provider.mjs). This adapter maps
// the shared record onto it and loads it from the fetched module, so the provider always matches the module version.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { run as exec } from './exec.mjs';
import { normalizeIngress } from './ingress.mjs';
import { bootstrapTfvars } from './first-admin.mjs';
import { gcpTierVars, isTier, resolveGcpKnobs, resolveWafChoice } from './tiers.mjs';

export const GCP_MODULE_PATH = 'landing-zones/gcp';

const IMAGE_KEYS = { control_plane: 'control_plane_image', gatekeeper_ingress: 'gatekeeper_ingress_image', gatekeeper_egress: 'gatekeeper_egress_image', console: 'console_image' };
const PLAN_ONLY_IMAGE_DIGEST = `sha256:${'0'.repeat(64)}`;

/** Stand-in digest-pinned image for a plan-only Terraform plan. Never written to the deployment record. */
export function planOnlyGcpImage(name) {
  return `plan-only.invalid/factory-${String(name).replace(/_/g, '-')}@${PLAN_ONLY_IMAGE_DIGEST}`;
}

/**
 * What the module always deploys. A tier or override that asks for something else is refused (undeliverableGcpChoices).
 * The load balancer with Cloud Armor is the only way in (A1), and gatekeeper-ingress holds connections between requests.
 */
export const GCP_ALWAYS = { enable_load_balancer: true, enable_cloud_armor: true, ingress_cpu_idle: false, enable_cloudflare_tunnel: false };

/** Choices in the record that the Google Cloud module cannot deliver, in words. Empty: the record can be installed. */
export function undeliverableGcpChoices(rec) {
  if (!isTier(rec.tier)) return [];
  const out = [];
  const o = rec.tier_overrides || {};
  const knobs = resolveGcpKnobs(rec);
  if (rec.tier === 'starter') out.push('the Starter tier (choose standard or enterprise)');
  if (resolveWafChoice(rec) === 'cloudflare') out.push('the Cloudflare tunnel (choose waf_provider cloud_native)');
  if (rec.tier !== 'starter' && resolveWafChoice(rec) !== 'cloudflare' && (!knobs.enable_load_balancer || !knobs.enable_cloud_armor)) out.push('an install without the load balancer and Cloud Armor (they are the only way in)');
  if (o.ingress_cpu_idle === true || o.ingressAlwaysCpu === false) out.push('gatekeeper-ingress billed only per request (it holds connections between requests)');
  return out;
}

/** Settings the tier resolves that the shared tier variables do not carry. */
function gcpTierExtras(rec) {
  return isTier(rec.tier) ? { log_retention_days: resolveGcpKnobs(rec).logging === 'deep' ? 365 : 30 } : {};
}

/** Shared deployment record -> the GCP provider's config. No secret values: secrets stay references. */
export function toProviderConfig(rec, { planOnly = false } = {}) {
  const n = rec.network || {}, g = rec.gcp || {}, id = rec.identity || {}, img = rec.images || {};
  const ingress = normalizeIngress(n) || { mode: 'cidrs', cidrs: [] };
  const images = {};
  for (const [k, v] of Object.entries(IMAGE_KEYS)) {
    if (img[v]) images[k] = img[v];
    else if (planOnly) images[k] = planOnlyGcpImage(k);
  }
  return {
    id: rec.deployment_id,
    cloud: 'gcp',
    environment: rec.environment || 'prod',
    gcp: {
      project_id: g.project_id,
      region: g.region || 'us-central1',
      zone_suffix: g.zone_suffix || '',
      create_project: g.create_project === true,
      ...(g.agent_identity_project_id ? { agent_identity_project_id: g.agent_identity_project_id } : {}),
      lock_ledger_retention: g.lock_ledger_retention === true,
      acknowledge_permanent_ledger_lock: g.acknowledge_permanent_ledger_lock === true,
      ...(g.gatekeeper_private_hosts ? { gatekeeper_private_hosts: g.gatekeeper_private_hosts } : {}),
      ...(g.enforce_declared_actions === false ? { enforce_declared_actions: false } : {}),
      ...(g.perimeter ? { perimeter: g.perimeter } : {}),
      ...(g.billing_account ? { billing_account: g.billing_account } : {}),
      ...(g.project_name ? { project_name: g.project_name } : {}),
    },
    base_domain: n.base_domain,
    hostnames: { auth: n.auth_hostname, api: n.api_hostname, console: n.console_hostname || '', extra: n.extra_public_hostnames || [] },
    // clouddns: the module creates the records in an existing public zone (shown in the plan). Anything else: the
    // installer creates them at the adopter's DNS host from the module's dns_records output.
    dns: rec.dns?.provider === 'clouddns'
      ? { provider: 'cloud_dns', managed_zone: rec.dns.managed_zone || '', project_id: rec.dns.project_id || '' }
      : { provider: 'external' },
    egress_mode: n.egress_mode || 'dual_homed',
    acknowledge_no_egress: n.acknowledge_no_egress === true,
    ingress_mode: ingress.mode,
    ingress_cidrs: ingress.mode === 'open' ? [] : ingress.cidrs,
    admin_emails: id.admin_emails || [],
    ...bootstrapTfvars(rec),
    // External OIDC is opt-in and needs both values (the control plane refuses to start with only one). A fresh
    // install signs in through the factory's own auth host and the first-run setup code, same as AWS.
    oidc: { issuer: id.oidc_issuer || '', audience: id.oidc_audience || '' },
    release: {
      version: rec.release?.version || 'mirror',
      images,
      ...(img.shared_runtime_image ? { shared_runtime: { image: img.shared_runtime_image, digest: img.shared_runtime_digest, commit: img.shared_runtime_commit, repo: img.shared_runtime_repo } } : {}),
      ...(img.workspace_image ? { workspace: img.workspace_image } : {}), // RT10
    },
    secrets: rec.secrets || {},
    ...gcpTierVars(rec),
    ...gcpTierExtras(rec),
  };
}

/** The module's dns_records output -> the installer's desired-record shape. Cloudflare proxies the A records (the
 *  LB's Cloud Armor allows only the proxy edge); certificate DNS-authorization CNAMEs are never proxied. */
export function desiredFromOutput(records, provider) {
  return (records || []).map((r) => ({
    name: r.name.replace(/\.$/, ''),
    type: r.type,
    content: String(r.value).replace(/\.$/, ''),
    ...(provider === 'cloudflare' ? { proxied: r.type === 'A' } : {}),
  }));
}

export async function loadProvider(moduleDir) {
  return import(pathToFileURL(join(moduleDir, 'installer', 'provider.mjs')).href);
}

function gcloudTry(runImpl, args) {
  try { return runImpl('gcloud', args, { allowFail: true }); }
  catch { return { code: 1, out: '', err: '' }; }
}

/** Projects the signed-in gcloud user can see. Empty when gcloud is missing or not signed in. */
export function listGcpProjects({ runImpl = exec } = {}) {
  const r = gcloudTry(runImpl, ['projects', 'list', '--format=json']);
  if (r.code !== 0) return [];
  try {
    const rows = JSON.parse(r.out || '[]');
    return (Array.isArray(rows) ? rows : []).map((p) => ({
      projectId: p.projectId || p.project_id || '',
      name: p.name || p.projectId || '',
    })).filter((p) => p.projectId);
  } catch {
    return [];
  }
}

export function activeGcpProject({ runImpl = exec } = {}) {
  const r = gcloudTry(runImpl, ['config', 'get-value', 'project']);
  if (r.code !== 0) return '';
  const v = String(r.out || '').trim();
  return !v || v === '(unset)' ? '' : v;
}

/** Existing Cloud DNS public zones in the project. Empty when gcloud cannot list them. */
export function listManagedZones(project, { runImpl = exec } = {}) {
  if (!project) return [];
  const r = gcloudTry(runImpl, ['dns', 'managed-zones', 'list', `--project=${project}`, '--format=json']);
  if (r.code !== 0) return [];
  try {
    const rows = JSON.parse(r.out || '[]');
    return (Array.isArray(rows) ? rows : [])
      .filter((z) => (z.visibility || 'public') === 'public')
      .map((z) => ({ name: z.name || '', dnsName: String(z.dnsName || '').replace(/\.$/, '') }))
      .filter((z) => z.name);
  } catch {
    return [];
  }
}

/** Signed-in check for the adopter's own gcloud user and ADC (Terraform uses ADC). Never prints a token. */
export function gcloudConnected() {
  const acct = exec('gcloud', ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)'], { allowFail: true });
  if (acct.missing) throw new Error('gcloud: not installed');
  // Headless hosts (CI, a remote operator box) may pass a short-lived token instead of ADC: Terraform's Google
  // provider and the installer both honor GOOGLE_OAUTH_ACCESS_TOKEN (e.g. `$(gcloud auth print-access-token)`).
  const token = Boolean(process.env.GOOGLE_OAUTH_ACCESS_TOKEN);
  const adc = token ? { code: 0 } : exec('gcloud', ['auth', 'application-default', 'print-access-token'], { allowFail: true });
  if (adc.missing) throw new Error('gcloud: not installed');
  return { account: acct.code === 0 ? String(acct.out || '').trim() : '', adc: adc.code === 0, via: token ? 'access-token' : 'adc' };
}

/** plan (action 'plan') or apply (action 'apply'). Throws STATEFUL_DESTROY-style errors from the provider guard. */
export async function gcpTerraform(rec, moduleDir, { action, yes, planOnly = false }) {
  const undeliverable = undeliverableGcpChoices(rec);
  if (undeliverable.length) {
    const why = `This deployment asks for something not available on Google Cloud:\n  ${undeliverable.join('\n  ')}`;
    // A preview creates nothing, so it goes on and says so; anything that can lead to an install stops here.
    if (!planOnly) throw new Error(why);
    console.warn(`WARNING: ${why}\n  This preview shows the module without it. An install will be refused.`);
  }
  const p = await loadProvider(moduleDir);
  const cfg = toProviderConfig(rec, { planOnly });
  const errs = p.validate(cfg);
  if (errs.length) throw new Error(`GCP deployment record invalid:\n  ${errs.join('\n  ')}`);
  p.preflight(cfg, { planOnly });
  const records = p.terraform(cfg, action, moduleDir, yes, { planOnly });
  if (action !== 'apply') return [];
  if (!Array.isArray(records)) throw new Error('GCP apply did not return the dns_records list from the module');
  // A rotated service key reaches the egress VM only when it restarts (older provider modules lack this step).
  p.rollEgressIfStale?.(cfg);
  return records;
}

/** Read-only post-install checks of the private-network design, as the adopter (gcloud). */
export function verifyGcp(rec, { gcloud = (args) => JSON.parse(exec('gcloud', [...args, `--project=${rec.gcp.project_id}`, '--format=json']).out || '[]') } = {}) {
  const results = [];
  const check = (name, fn) => {
    try { const detail = fn(); results.push({ name, ok: true, detail: detail || '' }); }
    catch (e) { results.push({ name, ok: false, detail: e.message }); }
  };
  check('no external IP on any VM except the gatekeeper-egress edge NIC', () => {
    const bad = [];
    for (const vm of gcloud(['compute', 'instances', 'list'])) {
      for (const nic of vm.networkInterfaces || []) {
        if (!(nic.accessConfigs || []).length) continue;
        const edge = /gatekeeper-egress|-gw/.test(vm.name) && /edge/.test(nic.network || '');
        if (!edge) bad.push(`${vm.name}/${nic.name}`);
      }
    }
    if (bad.length) throw new Error(bad.join(', '));
  });
  check('no Cloud Run service accepts direct internet traffic', () => {
    const bad = gcloud(['run', 'services', 'list']).filter((s) => {
      const ing = s.metadata?.annotations?.['run.googleapis.com/ingress'] || s.ingress || '';
      return /^(all|INGRESS_TRAFFIC_ALL)$/.test(ing);
    }).map((s) => s.metadata?.name || s.name);
    if (bad.length) throw new Error(bad.join(', '));
  });
  check('load balancer answers unknown hosts with 404', () => {
    const maps = gcloud(['compute', 'url-maps', 'list']).filter((m) => /front-door/.test(m.name));
    if (!maps.length) throw new Error('no front-door URL map');
    for (const m of maps) if (m.defaultRouteAction?.faultInjectionPolicy?.abort?.httpStatus !== 404) throw new Error(`${m.name} default is not a 404`);
  });
  return results;
}

// `factory` infrastructure subcommands: install, plan, upgrade, status, teardown, config (--deployment), images, update.
// They use the adopter's own cloud credentials and run Terraform locally. Agent management stays on the factory's
// api/MCP neck (the rest of the `factory` CLI).
import { readFileSync, existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { SCHEMA_VERSION, validate, loadRecord, saveRecord, recordPath, toTfvars, ssmParams, listRecords, certificateNames, certificateDnsNames, certificateCoversHost, installerConsoleHost, slugifyDeploymentId, isDeploymentId } from './config.mjs';
import { ensureServiceKeys } from './service-keys.mjs';
import { createHash } from 'node:crypto';
import { whoami, ensureStateBucket, imagesFromRunning, syncToSsm, loadFromSsm, aws, awsEnv } from './aws.mjs';
import { ensureTerraform, fetchModule, writeTfvars, init, plan, apply, teardownTargets, stripPreventDestroy, tfEnv, DATA_TYPES } from './terraform.mjs';
import { verify } from './verify.mjs';
import { GCP_MODULE_PATH, gcpTerraform, gcloudConnected, desiredFromOutput, verifyGcp, listGcpProjects, activeGcpProject, listManagedZones } from './gcp.mjs';
import { proposeEndpoints, renameEndpoints, validateEndpoints, confirmScreen, zoneFor } from './endpoints.mjs';
import { cloudflareRanges, defaultIngressMode, normalizeIngress, validateIngress } from './ingress.mjs';
import { detectProvider, cloudflare, route53, clouddns, desiredRecords, syncDns, formatChanges } from './dns.mjs';
import { storeSecret, readSecret } from './keychain.mjs';
import { adoptRepos, ensureRepos, mirrorImages, mirrorTargets, unmanagedRepos } from './mirror.mjs';
import { firstAdminState, needsSetupCode, recordDone, recordMinted, setupPageUrl, statusLines } from './first-admin.mjs';
import { mintInstallerCode, readSetupCode, recordSetupCode, setupCodeReadCommands, setupCodeTtlHours, writeSetupCode, SETUP_CODE_TTL_MAX_HOURS, SETUP_CODE_TTL_MIN_HOURS } from './setup-code.mjs';
import { checkForUpdate, installUpdate, rollback } from './update.mjs';
import { run as exec, stream } from './exec.mjs';
import { verifyMinisign } from '@beercanlabs/factory-release-feed';
import { RELEASE_PUBLIC_KEYS } from './update.mjs';
import { applyTierToRecord, formatCostScreen, formatTechnicalDetails, isTier, parseTier, parseWafProvider, resolveAwsKnobs, resolveGcpKnobs, resolveWafChoice, tiersFor, validateTierFields, CLOUDFLARE_LABEL, tierChoiceLabel, overrideChoices } from './tiers.mjs';
import { storeTunnelToken, takeCloudflareSecretsFromAnswers, TUNNEL_TOKEN_ENV, rememberTunnelId, tunnelCnameTarget, configureTunnelRouting, tunnelIngressConfig, verifyTunnelEditToken, tunnelEditTokenMissingError, TUNNEL_EDIT_TOKEN_HINT } from './cloudflare-edge.mjs';
import { createPrompter } from './prompt.mjs';
import { ensureInstallRelease } from './release.mjs';

const PLAN_ONLY_GCP_PROJECT = 'planonly-gcp';
const PLAN_ONLY_MANAGED_ZONE = 'planonly-zone';
const PLAN_ONLY_TUNNEL_TOKEN = 'plan-only-placeholder';

export const INFRA_COMMANDS = new Set(['install', 'plan', 'upgrade', 'status', 'teardown', 'images', 'update', 'setup']);

export const USAGE = `Infrastructure (your cloud credentials, Terraform runs on this machine):
  factory install  [--deployment <id>] [--answers <file.json>] [--yes] [--plan-only] [--refresh-ingress] [--skip-first-admin] [--images-from-running] [--module-dir <dir>] [--sync-ssm]
                   --answers is a machine-generated schema_version 1 payload, not a hand-authored file
  factory plan     --deployment <id> [--module-dir <dir>] [--no-lock]   fails if a stateful resource would be destroyed/replaced
  factory upgrade  --deployment <id> --release <manifest.json|https URL> [--yes]
  factory status   --deployment <id>                                    private-network conformance + data-intact checks
  factory teardown --deployment <id> [--yes] [--destroy-data]           keeps EFS, secrets, ECR, buckets, tfstate unless --destroy-data
  factory config show|validate|set <key.path> <json|string>|sync-ssm|pull-ssm --deployment <id>
  factory images   --deployment <id> --from-running                     pin what runs today, by digest
  factory setup    code|reissue --deployment <id> [--ttl-hours <1-168>]   read the first-run setup code, or issue a fresh one
  factory update   [--check] [--rollback] [--channel stable|beta]       self-update (never redeploys infrastructure)
`;

const OPTS = {
  deployment: { type: 'string' }, answers: { type: 'string' }, yes: { type: 'boolean' }, 'plan-only': { type: 'boolean' },
  'images-from-running': { type: 'boolean' }, 'from-running': { type: 'boolean' }, 'module-dir': { type: 'string' },
  'sync-ssm': { type: 'boolean' }, 'no-lock': { type: 'boolean' }, release: { type: 'string' }, 'destroy-data': { type: 'boolean' },
  'ttl-hours': { type: 'string' },
  'refresh-ingress': { type: 'boolean' }, 'skip-first-admin': { type: 'boolean' }, check: { type: 'boolean' }, rollback: { type: 'boolean' }, channel: { type: 'string' }, help: { type: 'boolean', short: 'h' },
};

export async function run(argv, { stdout = process.stdout, stderr = process.stderr, version = '0.0.0', stdin = process.stdin, fetchImpl = globalThis.fetch, resolveNs, bootstrapRetry = {} } = {}) {
  const say = (t) => stdout.write(`${t}\n`);
  const [cmd, ...rest] = argv;
  const { values: o, positionals: pos } = parseArgs({ args: rest, options: OPTS, allowPositionals: true, strict: true });
  if (o.help) { say(USAGE); return 0; }
  const prompt = createPrompter({ stdin, stdout, yes: o.yes });
  const interactive = prompt.interactive;
  const ask = prompt.ask;
  const confirm = async (q) => prompt.confirm(q, { defaultYes: false });
  const needId = () => { if (!o.deployment) throw new Error('--deployment <id> is required'); return o.deployment; };
  const cfPending = { tunnelToken: '', apiToken: '' };
  const askSecret = async (q, opts) => {
    if (!interactive) throw new Error(`missing answer: ${q} (set ${TUNNEL_TOKEN_ENV} or pass a secret reference in --answers)`);
    return prompt.askSecret(q, opts);
  };

  switch (cmd) {
    case 'install': return install();
    case 'plan': {
      const rec = loadRecord(needId());
      if (rec.cloud === 'gcp') return gcpDeploy(rec, { planOnly: true });
      const prepared = await prepare(rec);
      return prepared.skipped ? 1 : 0;
    }
    case 'upgrade': return upgrade();
    case 'status': return status();
    case 'teardown': return teardown();
    case 'images': {
      const rec = loadRecord(needId());
      if (!o['from-running']) throw new Error('usage: factory images --deployment <id> --from-running');
      whoami(rec);
      rec.images = { ...(rec.images || {}), ...imagesFromRunning(rec) };
      say(`pinned ${Object.keys(rec.images).length} images by digest in ${saveRecord(rec)}`);
      return 0;
    }
    case 'config': return config();
    case 'update': return update();
    case 'setup': return setup();
    default: say(USAGE); return 1;
  }

  async function askInstallationName() {
    for (;;) {
      const typed = String(await ask('Name for this installation (e.g. prod, dev)', 'prod') ?? '').trim();
      const slug = slugifyDeploymentId(typed);
      if (!isDeploymentId(slug)) {
        say('Use a short name with letters or digits, for example prod or demo-4.');
        continue;
      }
      if (slug !== typed) say(`Using installation name "${slug}"`);
      return slug;
    }
  }

  async function collect() {
    let rec = {};
    if (o.answers) rec = JSON.parse(readFileSync(o.answers, 'utf8')); // machine-generated schema_version 1 payload
    else if (o.deployment && existsSync(recordPath(o.deployment))) rec = loadRecord(o.deployment);
    Object.assign(cfPending, takeCloudflareSecretsFromAnswers(rec));
    rec.schema_version ??= SCHEMA_VERSION;
    rec.deployment_id ??= o.deployment || (await askInstallationName());
    rec.cloud ??= interactive
      ? await prompt.select('Cloud', [
        { value: 'aws', label: 'AWS' },
        { value: 'gcp', label: 'GCP' },
      ], 'aws')
      : 'aws';
    await chooseTier(rec);
    // The installation name is the environment: secrets, the ECS cluster and buckets are factory/<environment>/.
    // A saved record that already has environment keeps it, so a re-run does not rename existing cloud resources.
    rec.environment ??= rec.deployment_id || 'prod';
    if (rec.cloud === 'gcp') {
      rec.gcp ??= {};
      rec.gcp.project_id ??= await chooseGcpProject();
      rec.gcp.region ??= await ask('GCP region', 'us-central1');
      rec.release ??= {};
      rec.release.module_path ??= GCP_MODULE_PATH;
    } else {
      rec.aws ??= {};
      rec.aws.account_id ??= await ask('AWS account id (12 digits)');
      rec.aws.region ??= await ask('AWS region', 'us-east-1');
      rec.aws.profile ??= await ask('Local AWS profile (from aws login / aws configure sso)', process.env.AWS_PROFILE || 'default');
    }
    rec.network ??= {};
    const n = rec.network;
    n.base_domain ??= await ask('Base domain (e.g. example.com)');
    if (rec.cloudflare_free_edge) await collectCloudflareTunnelToken(rec);
    n.console_head ??= 'factory';
    await chooseEndpoints(rec);
    if (isTier(rec.tier)) applyTierToRecord(rec);
    n.egress_mode ??= await ask(rec.cloud === 'gcp'
      ? 'Egress mode: dual_homed (default: gatekeeper-egress VM, second NIC in an edge VPC + static IP) | nat (enterprise: Cloud NAT on the gatekeeper subnet only) | none'
      : 'Egress mode: dual_homed (default: gatekeeper-egress EC2 host + Elastic IP) | nat (enterprise: dedicated NAT gateway) | none', 'dual_homed');
    if (n.egress_mode === 'none' && n.acknowledge_no_egress !== true) {
      n.acknowledge_no_egress = /^yes$/i.test(await ask('egress none: providers, Discord and model APIs become unreachable. Type yes to acknowledge', 'no'));
    }
    await chooseIngress(rec);
    rec.identity ??= {};
    if (!rec.identity.admin_emails) rec.identity.admin_emails = (await ask('First admin email(s)')).split(/[\s,]+/).filter(Boolean);
    // GCP issues Google-managed certificates (Certificate Manager DNS authorization) in the module itself.
    // Blank (and every non-interactive run without one): the installer requests the certificate with DNS validation.
    if (rec.cloud !== 'gcp' && !rec.identity.certificate_arn) {
      const arn = (await ask('ACM certificate ARN covering the hostnames (blank: request one with DNS validation)', '')).trim();
      if (arn) rec.identity.certificate_arn = arn;
    }
    if (isTier(rec.tier)) await reviewTierCost(rec);
    await ensureDnsProvider(rec);
    return rec;
  }

  async function chooseGcpProject() {
    const planOnly = Boolean(o['plan-only']);
    if (!interactive) {
      if (planOnly) return PLAN_ONLY_GCP_PROJECT;
      throw new Error('missing answer: GCP project id (pass --answers or run interactively)');
    }
    let connected = { account: '' };
    try { connected = gcloudConnected(); } catch { connected = { account: '' }; }
    const projects = connected.account ? listGcpProjects() : [];
    const active = connected.account ? activeGcpProject() : '';
    const options = [
      ...projects.map((p) => ({
        value: p.projectId,
        label: p.projectId === active ? `${p.projectId} (active)` : p.projectId,
        hint: p.name && p.name !== p.projectId ? p.name : '',
      })),
      { value: '__manual__', label: 'Enter a project ID manually' },
      { value: '__none__', label: "I don't have one yet (create in Google Cloud Console: https://console.cloud.google.com/projectcreate)" },
    ];
    if (planOnly) options.push({ value: '__skip__', label: 'Skip for now (plan-only preview)' });
    const listed = (active && projects.some((p) => p.projectId === active) ? active : projects[0]?.projectId);
    const def = planOnly
      ? (listed || '__skip__')
      : (listed || '__manual__');
    for (;;) {
      const picked = await prompt.select('GCP project', options, def, {
        hint: connected.account ? `Signed in as ${connected.account}.` : 'gcloud is not signed in yet. You can still type a project ID.',
      });
      if (picked === '__skip__' || (planOnly && picked === '__none__')) {
        if (listed) {
          say(`GCP project: plan-only preview using ${listed}. Nothing will be created.`);
          return listed;
        }
        say(`GCP project: using plan-only placeholder ${PLAN_ONLY_GCP_PROJECT}.`);
        return PLAN_ONLY_GCP_PROJECT;
      }
      if (picked === '__none__') {
        say('Create a project at https://console.cloud.google.com/projectcreate then run factory install again.');
        continue;
      }
      if (picked === '__manual__') {
        const typed = (await ask('GCP project id', planOnly ? PLAN_ONLY_GCP_PROJECT : undefined) || '').trim();
        if (typed) return typed;
        if (planOnly) return PLAN_ONLY_GCP_PROJECT;
        continue;
      }
      if (picked) return picked;
    }
  }

  async function chooseTier(rec) {
    if (rec.tier !== undefined && rec.tier !== null && rec.tier !== '') rec.tier = parseTier(rec.tier);
    if (!isTier(rec.tier) && interactive) {
      rec.tier = parseTier(await prompt.select('Install tier', tiersFor(rec.cloud).map((tier) => ({
        value: tier,
        label: tierChoiceLabel(rec.cloud, tier, false),
      })), tiersFor(rec.cloud)[0]));
    } else if (!isTier(rec.tier)) {
      delete rec.tier;
    }
    if (!isTier(rec.tier)) {
      rec.cloudflare_free_edge = rec.cloudflare_free_edge === true;
      return;
    }
    if (rec.cloud === 'gcp') {
      // Google Cloud has one way in, the load balancer with Cloud Armor, so there is no WAF or tunnel to choose.
      const wrong = validateTierFields(rec);
      if (wrong.length) throw new Error(wrong.join('\n'));
      say('\nA tier is a t-shirt-size preset: it bulk-selects defaults. Traffic enters through the load balancer with Cloud Armor.');
      rec.waf_provider = 'cloud_native';
      rec.cloudflare_free_edge = false;
      return;
    }
    say('\nA tier is a t-shirt-size preset: it bulk-selects defaults. Every option, including WAF, stays independently overridable.');
    if (rec.waf_provider === undefined && rec.cloudflare_free_edge === undefined && interactive) {
      const enable = await prompt.confirm('Enable WAF?', { defaultYes: true });
      if (!enable) rec.waf_provider = 'none';
      else {
        rec.waf_provider = parseWafProvider(await prompt.select('WAF provider', [
          { value: 'cloudflare', label: `Cloudflare Free Edge (${CLOUDFLARE_LABEL})` },
          { value: 'cloud_native', label: 'AWS WAF' },
        ], 'cloudflare'));
        if (rec.waf_provider === 'cloudflare' && rec.tier === 'enterprise') {
          say('Enterprise can keep cloud-native WAF alongside Cloudflare Free for defense in depth.');
          const keep = await prompt.confirm('Keep cloud-native WAF as well?', { defaultYes: true });
          if (!keep) {
            rec.tier_overrides ??= {};
            rec.tier_overrides.enable_waf = false;
          }
        }
      }
    }
    rec.waf_provider = resolveWafChoice(rec);
    rec.cloudflare_free_edge = rec.waf_provider === 'cloudflare';
  }

  async function collectCloudflareTunnelToken(rec) {
    say(`\nCloudflare Free edge (${CLOUDFLARE_LABEL})`);
    say('Copy the tunnel token from https://one.dash.cloudflare.com/  (Networks → Tunnels → Create a tunnel).');
    say('The installer stores that token in AWS Secrets Manager or GCP Secret Manager. It is never written to terraform.tfvars or the deployment record.');
    if (cfPending.tunnelToken || rec.secrets?.CLOUDFLARE_TUNNEL_TOKEN) {
      rememberTunnelId(rec, cfPending.tunnelToken);
      say('Cloudflare tunnel token: using the value from the environment or a secret reference (not shown).');
      return;
    }
    if (!interactive) {
      if (o['plan-only']) {
        cfPending.tunnelToken = PLAN_ONLY_TUNNEL_TOKEN;
        say('Cloudflare tunnel token: plan-only placeholder (nothing is stored).');
        return;
      }
      throw new Error(`Cloudflare Free edge needs ${TUNNEL_TOKEN_ENV}, answers.cloudflare_tunnel_token, or secrets.CLOUDFLARE_TUNNEL_TOKEN as a secret reference`);
    }
    const hint = o['plan-only'] ? 'Cloudflare Tunnel token (hidden; press Enter to skip in plan-only)' : 'Cloudflare Tunnel token (hidden)';
    cfPending.tunnelToken = await askSecret(hint, { allowEmpty: Boolean(o['plan-only']) });
    if (!cfPending.tunnelToken && o['plan-only']) {
      cfPending.tunnelToken = PLAN_ONLY_TUNNEL_TOKEN;
      say('Cloudflare tunnel token: plan-only placeholder (nothing is stored).');
      return;
    }
    if (!cfPending.tunnelToken) throw new Error('Cloudflare Tunnel token is required when Cloudflare Free edge is enabled');
    rememberTunnelId(rec, cfPending.tunnelToken);
  }

  async function applyOverride(rec, action) {
    rec.tier_overrides ??= {};
    if ((action === 'waf' || action === 'waf_provider' || action === 'cloudflare') && rec.cloud !== 'gcp') {
      const enable = await prompt.confirm('Enable WAF?', { defaultYes: resolveWafChoice(rec) !== 'none' });
      if (!enable) rec.waf_provider = 'none';
      else rec.waf_provider = parseWafProvider(await prompt.select('WAF provider', [
        { value: 'cloudflare', label: `Cloudflare Free Edge (${CLOUDFLARE_LABEL})` },
        { value: 'cloud_native', label: 'AWS WAF' },
      ], resolveWafChoice(rec) === 'cloudflare' ? 'cloudflare' : 'cloud_native'));
      rec.cloudflare_free_edge = rec.waf_provider === 'cloudflare';
      if (rec.cloudflare_free_edge) await collectCloudflareTunnelToken(rec);
    } else if (action === 'az_count' && rec.cloud !== 'gcp') {
      rec.tier_overrides.az_count = Number(await prompt.select('Availability zones', [
        { value: '1', label: '1 zone' },
        { value: '2', label: '2 zones' },
        { value: '3', label: '3 zones' },
      ], String(resolveAwsKnobs(rec).az_count)));
    } else if (action === 'egress_mode') {
      rec.tier_overrides.egress_mode = await prompt.select('Egress mode', [
        { value: 'dual_homed', label: 'dual_homed' },
        { value: 'nat', label: 'nat' },
        { value: 'none', label: 'none' },
      ], rec.network.egress_mode || 'dual_homed');
    } else if (action === 'vpc_endpoints_mode' && rec.cloud !== 'gcp') {
      rec.tier_overrides.vpc_endpoints_mode = await prompt.select('Private interface endpoints', [
        { value: 'minimal', label: 'minimal (what agents need to start)' },
        { value: 'all', label: 'all' },
      ], resolveAwsKnobs(rec).vpc_endpoints_mode);
    } else if (action === 'observability') {
      rec.tier_overrides.observability = await prompt.confirm('Turn observability on?', { defaultYes: true });
    } else say(`unknown override ${action}`);
    applyTierToRecord(rec);
  }

  async function reviewTierCost(rec) {
    applyTierToRecord(rec);
    if (!interactive) {
      say(formatCostScreen(rec));
      return;
    }
    for (;;) {
      say(formatCostScreen(rec));
      const action = await prompt.select('Next', [
        { value: 'continue', label: 'Continue' },
        { value: 'customize', label: 'Customize options' },
        { value: 'details', label: 'Show technical details' },
        { value: 'cancel', label: 'Cancel' },
      ], 'continue');
      if (action === 'continue' || action === '') return;
      if (action === 'cancel') throw new Error('install cancelled before provisioning');
      if (action === 'details') {
        say(formatTechnicalDetails(rec));
        continue;
      }
      if (action === 'customize') {
        for (;;) {
          const knob = await prompt.select('Customize options', overrideChoices(rec.cloud), 'done');
          if (!knob || knob === 'done') break;
          await applyOverride(rec, knob);
          say(formatCostScreen(rec));
        }
      }
    }
  }

  async function ensureCloudflareTunnel(rec, { apply }) {
    if (resolveWafChoice(rec) !== 'cloudflare' && rec.cloudflare_free_edge !== true) return;
    rememberTunnelId(rec, cfPending.tunnelToken || process.env[TUNNEL_TOKEN_ENV] || '');
    if (rec.secrets?.CLOUDFLARE_TUNNEL_TOKEN) {
      if (!rec.network?.cloudflare_tunnel_id || !rec.network?.cloudflare_tunnel_account_id) {
        try {
          const stored = rec.cloud === 'gcp'
            ? ''
            : aws(rec, ['secretsmanager', 'get-secret-value', '--secret-id', rec.secrets.CLOUDFLARE_TUNNEL_TOKEN]).SecretString;
          rememberTunnelId(rec, stored);
        } catch { /* upgrade can still route if the ids were saved earlier */ }
      }
      if (rec.network?.cloudflare_tunnel_id) saveRecord(rec);
      return;
    }
    if (!apply) {
      say('Cloudflare tunnel token: would be stored in the cloud secret store before apply (plan-only writes nothing).');
      return;
    }
    if (!cfPending.tunnelToken) throw new Error('Cloudflare Free edge needs the tunnel token before it can be stored');
    rememberTunnelId(rec, cfPending.tunnelToken);
    const ref = storeTunnelToken(rec, cfPending.tunnelToken, { env: rec.cloud === 'gcp' ? undefined : awsEnv(rec) });
    cfPending.tunnelToken = '';
    saveRecord(rec);
    say(`Cloudflare tunnel token stored as ${ref} (the value is not written to terraform.tfvars or the deployment record).`);
  }

  async function ensureManagedZone(rec) {
    rec.dns ??= {};
    if (rec.dns.managed_zone) return rec.dns.managed_zone;
    const planOnly = Boolean(o['plan-only']);
    const zones = rec.cloud === 'gcp' ? listManagedZones(rec.gcp?.project_id) : [];
    if (!interactive) {
      if (planOnly) {
        rec.dns.managed_zone = PLAN_ONLY_MANAGED_ZONE;
        say(`DNS: plan-only placeholder managed zone ${PLAN_ONLY_MANAGED_ZONE}.`);
        return rec.dns.managed_zone;
      }
      throw new Error('dns.managed_zone (an existing Cloud DNS public zone) is required when dns.provider is clouddns');
    }
    const options = [
      ...zones.map((z) => ({ value: z.name, label: z.dnsName ? `${z.name} (${z.dnsName})` : z.name })),
      { value: '__manual__', label: 'Enter a managed zone name manually' },
    ];
    if (planOnly) options.push({ value: '__skip__', label: 'Skip for now (plan-only preview)' });
    const picked = await prompt.select('Cloud DNS public zone', options, zones[0]?.name || (planOnly ? '__skip__' : '__manual__'));
    if (picked === '__skip__') {
      rec.dns.managed_zone = PLAN_ONLY_MANAGED_ZONE;
      return rec.dns.managed_zone;
    }
    if (picked === '__manual__' || !picked) {
      const typed = (await ask('Cloud DNS managed zone name', planOnly ? PLAN_ONLY_MANAGED_ZONE : undefined) || '').trim();
      rec.dns.managed_zone = typed || (planOnly ? PLAN_ONLY_MANAGED_ZONE : '');
    } else rec.dns.managed_zone = picked;
    if (!rec.dns.managed_zone) throw new Error('dns.managed_zone (an existing Cloud DNS public zone) is required when dns.provider is clouddns');
    return rec.dns.managed_zone;
  }

  /** Detect the DNS provider once (NS records); later steps reuse it. */
  async function ensureDnsProvider(rec) {
    rec.dns ??= {};
    const cloudflareEdge = resolveWafChoice(rec) === 'cloudflare' || rec.cloudflare_free_edge === true;
    if (rec.dns.provider && rec.dns.provider !== 'auto') {
      if (cloudflareEdge && rec.dns.provider === 'clouddns') rec.dns.provider = 'manual';
      if (rec.dns.provider === 'clouddns') await ensureManagedZone(rec);
      return rec.dns.provider;
    }
    const d = await detectProvider(rec.network.base_domain, resolveNs);
    let provider = d.provider;
    if (cloudflareEdge && provider === 'clouddns') provider = 'manual';
    if (cloudflareEdge && provider === 'unknown') provider = 'manual';
    rec.dns.provider = provider;
    say(`DNS for ${rec.network.base_domain}: ${provider}${d.nameservers.length ? ` (${d.nameservers.join(', ')})` : ''}`);
    if (provider === 'clouddns') await ensureManagedZone(rec);
    return provider;
  }

  /** Who may reach the load balancer: cloudflare | cidrs | open. Interactive installs derive this from the WAF choice. */
  async function chooseIngress(rec) {
    const n = rec.network;
    const provider = await ensureDnsProvider(rec);
    let ing = normalizeIngress(n);
    if (!ing) {
      let mode;
      if (interactive) {
        const waf = isTier(rec.tier) ? resolveWafChoice(rec) : 'none';
        if (waf === 'cloudflare') {
          mode = 'cloudflare';
          say('\ningress: locked to Cloudflare / tunnel.');
        } else if (waf === 'cloud_native') {
          mode = 'open';
          say(`\ningress: traffic enters through ${rec.cloud === 'gcp' ? 'Cloud Armor' : 'AWS WAF'}.`);
        } else {
          mode = 'open';
          say('\ningress: open (direct to the factory).');
        }
      } else {
        mode = defaultIngressMode(provider);
        say(`ingress: mode ${mode} (default for DNS provider ${provider}; set network.ingress_sources to choose)`);
      }
      ing = { mode, cidrs: [] };
    }
    if (ing.mode === 'cloudflare' && (!ing.cidrs.length || o['refresh-ingress'])) {
      const r = await cloudflareRanges(fetchImpl);
      ing.cidrs = r.cidrs;
      say(`ingress: ${r.cidrs.length} Cloudflare IPv4 ranges from ${r.source}, pinned in the record`);
    }
    if (ing.mode === 'cidrs' && !ing.cidrs.length) ing.cidrs = (await ask('CIDRs allowed to reach the load balancer (IPv4, space separated)')).split(/[\s,]+/).filter(Boolean);
    if (ing.mode === 'open') ing.cidrs = [];
    const errs = validateIngress(ing);
    if (errs.length) throw new Error(errs.join('\n'));
    if (ing.mode === 'open' && resolveWafChoice(rec) !== 'cloud_native') say('ingress: OPEN. Any source can reach the load balancer; there is no CDN or WAF in front of the origin.');
    n.ingress_sources = ing;
    delete n.ingress_cidrs;
  }

  /** Propose api./auth./factory. under the base domain, show the summary, and customize only when asked. */
  async function chooseEndpoints(rec) {
    const n = rec.network;
    rec.dns ??= {};
    const proposed = proposeEndpoints(n.base_domain, n.console_head || 'factory');
    let ep = renameEndpoints(proposed, { api: n.api_hostname, auth: n.auth_hostname, console: n.console_hostname });
    const alreadyNamed = Boolean(n.api_hostname && n.auth_hostname && n.console_hostname);
    for (;;) {
      const outside = Object.values(ep).filter((h) => !zoneFor(h, [n.base_domain, ...(rec.dns.zones || [])]));
      if (outside.length && interactive) {
        const z = await ask(`  ${outside.join(', ')} is outside ${n.base_domain}. Zone(s) your DNS provider also controls (space separated, empty to rename)`, '');
        rec.dns.zones = [...new Set([...(rec.dns.zones || []), ...z.split(/[\s,]+/).filter(Boolean)])];
      }
      const errs = validateEndpoints(ep, { base: n.base_domain, zones: rec.dns.zones || [] });
      if (!errs.length) break;
      if (!interactive) throw new Error(`endpoint names invalid:\n  ${errs.join('\n  ')}`);
      say(errs.map((e) => `  ! ${e}`).join('\n'));
      ep = renameEndpoints(ep, {
        auth: await ask('  sign-in', ep.auth),
        api: await ask('  api/mcp', ep.api),
        console: await ask('  console', ep.console),
      });
    }
    n.auth_hostname = ep.auth;
    n.api_hostname = ep.api;
    n.console_hostname = ep.console;
    say(confirmScreen(ep, { base: n.base_domain, provider: rec.dns.provider, egress: n.egress_mode }));
    if (!interactive || alreadyNamed) return;
    const choice = await prompt.select('Use these default addresses?', [
      { value: 'yes', label: 'Yes (default)' },
      { value: 'customize', label: 'Customize addresses' },
    ], 'yes');
    if (choice === 'yes' || choice === '') return;
    ep = renameEndpoints(ep, {
      auth: await ask('  sign-in', ep.auth),
      api: await ask('  api/mcp', ep.api),
      console: await ask('  console', ep.console),
    });
    n.auth_hostname = ep.auth;
    n.api_hostname = ep.api;
    n.console_hostname = ep.console;
    const again = validateEndpoints(ep, { base: n.base_domain, zones: rec.dns.zones || [] });
    if (again.length) {
      say(again.map((e) => `  ! ${e}`).join('\n'));
      n.auth_hostname = n.api_hostname = n.console_hostname = undefined;
      return chooseEndpoints(rec);
    }
    say(confirmScreen(ep, { base: n.base_domain, provider: rec.dns.provider, egress: n.egress_mode }));
  }

  /** DNS provider (detected from NS) and its admin credential (keychain / cloud secret store; only a reference kept). */
  async function dnsClient(rec) {
    rec.dns ??= {};
    await ensureDnsProvider(rec);
    const zones = [rec.network.base_domain, ...(rec.dns.zones || [])];
    const zoneOf = (h) => zoneFor(h, zones);
    if (rec.dns.provider === 'cloudflare') {
      let token = readSecret(rec, rec.dns.credential_ref);
      if (!token) {
        token = process.env.FACTORY_DNS_TOKEN || (interactive ? await ask('Cloudflare API token (Zone:DNS:Edit on these zones; stored in your keychain, never in the config file)') : '');
        if (!token) throw new Error('Cloudflare DNS needs a zone-scoped API token: set FACTORY_DNS_TOKEN or run interactively');
        rec.dns.credential_ref = storeSecret(rec, `${rec.deployment_id}-cloudflare-dns`, token);
        saveRecord(rec);
      }
      return { client: cloudflare(token), zoneOf };
    }
    if (rec.dns.provider === 'route53') return { client: route53(rec), zoneOf };
    if (rec.dns.provider === 'clouddns') return { client: clouddns(rec.gcp?.project_id), zoneOf };
    if (rec.dns.provider === 'manual') return undefined;
    throw new Error(`DNS provider for ${rec.network.base_domain} is ${rec.dns.provider}; set dns.provider to cloudflare, route53, clouddns or manual`);
  }

  /** ACM certificate for the endpoints, validated through DNS. Returns validation records (pending or not). */
  async function ensureCertificate(rec, dns, { write }) {
    const n = rec.network;
    if (!rec.identity.certificate_arn) {
      const names = certificateNames(rec);
      if (!write) { say(`  certificate: would request an ACM certificate for ${names.join(', ')} (DNS validation); this plan uses a stand-in ARN`); return []; }
      // The token changes with the names, so adding the console host requests a new certificate instead of reusing one without it.
      const token = (rec.deployment_id.replace(/-/g, '').slice(0, 20) + createHash('sha256').update(names.join(',')).digest('hex')).slice(0, 32);
      rec.identity.certificate_arn = aws(rec, ['acm', 'request-certificate', '--domain-name', names[0], '--subject-alternative-names', ...names.slice(1), '--validation-method', 'DNS', '--idempotency-token', token]).CertificateArn;
      saveRecord(rec);
    }
    let opts = [];
    let checkedCoverage = false;
    for (let i = 0; i < 20; i++) {
      const c = aws(rec, ['acm', 'describe-certificate', '--certificate-arn', rec.identity.certificate_arn]).Certificate;
      // ACM is eventually consistent: the first DescribeCertificate after RequestCertificate can omit DomainName and SANs.
      if (!c) {
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      if (!checkedCoverage && certificateDnsNames(c).length) {
        checkedCoverage = true;
        const missing = certificateNames(rec).filter((h) => !certificateCoversHost(c, h));
        if (missing.length) say(`  certificate: ${rec.identity.certificate_arn} does not cover ${missing.join(', ')}; HTTPS to those hosts will fail. Remove identity.certificate_arn to request one that does.`);
      }
      if (c.Status === 'ISSUED') return [];
      opts = (c.DomainValidationOptions || []).filter((o) => o.ResourceRecord);
      if (opts.length === (c.DomainValidationOptions || []).length && opts.length) break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    const validation = opts.map((o) => ({ name: o.ResourceRecord.Name, value: o.ResourceRecord.Value }));
    if (dns && validation.length) {
      const ch = await syncDns({ client: dns.client, zoneOf: dns.zoneOf, desired: desiredRecords({ provider: rec.dns.provider, endpoints: {}, validation }), apply: write });
      say(formatChanges(ch));
      if (write) { say('waiting for the certificate to validate...'); exec('aws', ['acm', 'wait', 'certificate-validated', '--certificate-arn', rec.identity.certificate_arn], { env: awsEnv(rec) }); }
    } else if (validation.length) say(validation.map((v) => `  add CNAME ${v.name} -> ${v.value}`).join('\n'));
    return validation;
  }

  function lbTarget(rec) {
    try {
      const lb = aws(rec, ['elbv2', 'describe-load-balancers', '--names', `factory-${rec.environment || 'prod'}`]).LoadBalancers[0];
      return { lbDns: lb.DNSName, lbZoneId: lb.CanonicalHostedZoneId };
    } catch { return {}; }
  }

  function tunnelReplacesLoadBalancer(rec) {
    const knobs = rec.cloud === 'gcp' ? resolveGcpKnobs(rec) : resolveAwsKnobs(rec);
    const tunnel = knobs.enable_cloudflare_tunnel === true || rec.cloudflare_free_edge === true;
    const publicLb = rec.cloud === 'gcp' ? knobs.enable_load_balancer !== false : knobs.enable_public_alb !== false;
    return tunnel && !publicLb;
  }

  async function endpointDns(rec, dns, { write }) {
    const hosts = [rec.network.auth_hostname, rec.network.api_hostname, installerConsoleHost(rec)].filter(Boolean);
    if (tunnelReplacesLoadBalancer(rec)) {
      const tunnelDns = tunnelCnameTarget(rec.network?.cloudflare_tunnel_id);
      const target = tunnelDns || '<tunnel-id>.cfargotunnel.com';
      if (!tunnelDns) {
        say(`  DNS: ${hosts.join(', ')} -> ${target} (Cloudflare tunnel; this apply creates no load balancer)`);
        return;
      }
      const desired = desiredRecords({
        provider: rec.dns?.provider,
        endpoints: { auth: rec.network.auth_hostname, api: rec.network.api_hostname, console: installerConsoleHost(rec) },
        tunnelDns,
      });
      if (!dns) { say(desired.map((d) => `  set ${d.type} ${d.name} -> ${d.content}`).join('\n')); return; }
      say(formatChanges(await syncDns({ client: dns.client, zoneOf: dns.zoneOf, desired, apply: write })));
      return;
    }
    const { lbDns, lbZoneId } = lbTarget(rec);
    if (!lbDns) { say(`  DNS: ${hosts.join(', ')} -> the load balancer this apply creates`); return; }
    const desired = desiredRecords({ provider: rec.dns.provider, endpoints: { auth: rec.network.auth_hostname, api: rec.network.api_hostname, console: installerConsoleHost(rec) }, lbDns, lbZoneId });
    if (!dns) { say(desired.map((d) => `  set ${d.type} ${d.name} -> ${d.content}`).join('\n')); return; }
    say(formatChanges(await syncDns({ client: dns.client, zoneOf: dns.zoneOf, desired, apply: write })));
  }

  function readGcpAuth() {
    try { return gcloudConnected(); }
    catch { return { account: '', adc: false, via: 'adc' }; }
  }

  /** The adopter's own gcloud user + ADC; opens the browser sign-in when missing (interactive only). Plan-only never opens a browser. */
  async function connectGcp(rec, { planOnly = false } = {}) {
    if (planOnly) {
      const c = readGcpAuth();
      if (c.account && c.adc) {
        say(`connected to GCP as ${c.account} (project ${rec.gcp?.project_id})`);
        return true;
      }
      say('Google sign-in is missing. A real install will need `gcloud auth login` and `gcloud auth application-default login`. Plan-only continues without opening a browser.');
      return false;
    }
    let c = gcloudConnected();
    if (!c.account) {
      if (!interactive) throw new Error('no active gcloud account: run `gcloud auth login`');
      await stream('gcloud', ['auth', 'login']);
    }
    if (!c.adc) {
      if (!interactive) throw new Error('no gcloud application-default credentials: run `gcloud auth application-default login`, or set GOOGLE_OAUTH_ACCESS_TOKEN on a headless host');
      await stream('gcloud', ['auth', 'application-default', 'login']);
    }
    c = gcloudConnected();
    if (!c.account || !c.adc) throw new Error('gcloud sign-in did not complete');
    say(`connected to GCP as ${c.account} (project ${rec.gcp?.project_id})`);
    return true;
  }

  async function gcpDeploy(rec, { create = false, planOnly = false } = {}) {
    const errs = validate(rec);
    if (errs.length) throw new Error(`deployment record invalid:\n  ${errs.join('\n  ')}`);
    const signedIn = await connectGcp(rec, { planOnly });
    await ensureCloudflareTunnel(rec, { apply: !planOnly });
    let dns;
    try {
      dns = rec.dns?.provider === 'clouddns' ? undefined : await dnsClient(rec);
    } catch (e) {
      if (!planOnly) throw e;
      say(`DNS credentials are missing. Plan-only continues without DNS changes. ${e.message}`);
      dns = undefined;
    }
    rec.release ??= {};
    rec.release.module_path ??= GCP_MODULE_PATH;
    await ensureInstallRelease(rec, { moduleDir: o['module-dir'], fetchImpl, say });
    let dir;
    try {
      dir = await fetchModule(rec, { moduleDir: o['module-dir'] });
    } catch (e) {
      if (planOnly) {
        say(`Plan-only could not load the GCP landing-zone module. ${e.message} Nothing was applied.`);
        return 1;
      }
      throw e;
    }
    if (!rec.release.module_url && !o['module-dir']) say('Using the landing-zone module that ships with this checkout.');
    if (planOnly && !signedIn) {
      say('Plan-only saved the deployment record. A Terraform plan needs Google sign-in, so it was not run. Nothing was applied.');
      return 1;
    }
    await ensureTerraform({ say });
    const minted = mintFirstAdminToken(rec, { planOnly, create });
    // Plan first, always: the provider refuses any plan that deletes or replaces a stateful resource.
    try {
      await gcpTerraform(rec, dir, { action: 'plan', planOnly });
    } catch (e) {
      if (!planOnly) throw e;
      say('Plan-only could not finish a Terraform plan. Nothing was applied.');
      return 1;
    }
    if (planOnly) { say('plan only: nothing applied.'); return 0; }
    if (!(await confirm('Apply this plan?'))) { say('not applied.'); return 1; }
    const records = await gcpTerraform(rec, dir, { action: 'apply', yes: true });
    if (tunnelReplacesLoadBalancer(rec)) {
      await endpointDns(rec, dns, { write: true });
    } else {
      const desired = desiredFromOutput(records, rec.dns?.provider);
      if (rec.dns?.provider === 'clouddns') say('DNS: records created in Cloud DNS by the module.');
      else if (dns && desired.length) say(formatChanges(await syncDns({ client: dns.client, zoneOf: dns.zoneOf, desired, apply: true })));
      else say(desired.map((d) => `  add ${d.type} ${d.name} -> ${d.content}${d.proxied ? ' (proxied)' : ''}`).join('\n'));
    }
    await publishSetupCode(rec, minted);
    return report(rec);
  }

  function connect(rec, { planOnly = false } = {}) {
    try { const id = whoami(rec); say(`connected as ${id.Arn} (account ${id.Account})`); return true; }
    catch (e) {
      if (planOnly) {
        say('AWS credentials are missing. A real install will need AWS sign-in. Plan-only continues without opening a browser.');
        return false;
      }
      if (!interactive) throw e;
      say(`${e.message}\nopening sign-in: aws login --profile ${rec.aws.profile}`);
    }
    const r = exec('aws', ['login', '--profile', rec.aws.profile], { env: awsEnv(rec), allowFail: true });
    if (r.code !== 0) exec('aws', ['sso', 'login', '--profile', rec.aws.profile], { env: awsEnv(rec) });
    const id = whoami(rec);
    say(`connected as ${id.Arn} (account ${id.Account})`);
    return true;
  }

  /**
   * Images into the private registry before the plan (a failed copy applies nothing). Creates the private repositories
   * the copy needs, adopts hand-made ones into the landing zone's state, then copies by digest, skipping what is there.
   */
  async function mirrorStep(rec, tf, dir) {
    const todo = mirrorTargets(rec).filter((t) => t.mirrored);
    const repos = [...new Set(todo.map((t) => t.repo))];
    const tfEnvForRec = tfEnv(rec);
    const made = ensureRepos(rec, repos);
    if (made.length) say(`  created private ECR repositories: ${made.join(', ')}`);
    const adopt = unmanagedRepos(rec, { tf, dir, tfEnv: tfEnvForRec });
    if (adopt.length) { adoptRepos(rec, adopt, { tf, dir, tfEnv: tfEnvForRec }); say(`  adopted existing ECR repositories into the landing zone's state: ${adopt.join(', ')}`); }
    if (!todo.length) { say('images: all are already in the private registry; nothing to copy.'); return; }
    say(`mirroring ${todo.length} image(s) from the release into the private ECR (by digest; present images are skipped)...`);
    const r = await mirrorImages(rec, { say });
    say(`images: ${r.copied.length} copied, ${r.skipped.length} already present.`);
  }

  function serviceKeysStep(rec, { apply }) {
    if (rec.cloud === 'gcp') return;
    ensureServiceKeys(rec, { apply, env: awsEnv(rec), say });
    saveRecord(rec);
  }

  async function prepare(rec, { create = false, mirror = false } = {}) {
    const errs = validate(rec);
    if (errs.length) throw new Error(`deployment record invalid:\n  ${errs.join('\n  ')}`);
    const planOnly = !mirror;
    const signedIn = connect(rec, { planOnly });
    if (planOnly && !signedIn) {
      say('Plan-only saved the deployment record. A Terraform plan needs AWS sign-in, so it was not run. Nothing was applied.');
      return { skipped: true };
    }
    await ensureCloudflareTunnel(rec, { apply: mirror });
    await ensureTunnelApiToken(rec, { apply: mirror });
    const dns = await dnsClient(rec);
    await ensureCertificate(rec, dns, { write: create && !o['plan-only'] });
    const tf = await ensureTerraform({ say });
    if (create && mirror) ensureStateBucket(rec);
    await ensureInstallRelease(rec, { moduleDir: o['module-dir'], fetchImpl, say });
    const dir = await fetchModule(rec, { moduleDir: o['module-dir'] });
    if (!rec.release?.module_url && !o['module-dir']) say('Using the landing-zone module that ships with this checkout.');
    await init(tf, rec, dir, { localState: planOnly });
    serviceKeysStep(rec, { apply: mirror });
    // mirror is false exactly when nothing will be applied (factory plan, --plan-only).
    writeTfvars(dir, toTfvars(rec, { planOnly: !mirror }));
    if (mirror) await mirrorStep(rec, tf, dir);
    else {
      const todo = mirrorTargets(rec).filter((t) => t.mirrored);
      if (todo.length) say(`images: ${todo.length} release image(s) would be copied into the private ECR before an apply: ${todo.map((t) => `${t.repo}`).join(', ')}.`);
      const existing = unmanagedRepos(rec, { tf, dir, tfEnv: tfEnv(rec) });
      if (existing.length) say(`note: ECR ${existing.join(', ')} exist but are not in this state yet; an install or upgrade imports them before it applies (this plan shows them as creates).`);
    }
    const p = await plan(tf, rec, dir, { lock: planOnly ? false : !o['no-lock'], planOnly });
    say(`\nplan: ${p.summary.create} to create, ${p.summary.update} to update, ${p.summary.replace} to replace, ${p.summary.delete} to destroy; no stateful resource is destroyed or replaced.`);
    await endpointDns(rec, dns, { write: false });
    await ensureTunnelRouting(rec, { apply: false });
    return { tf, dir, p, dns };
  }

  function tunnelEnabled(rec) {
    return rec.cloudflare_free_edge === true
      || rec.tfvars?.enable_cloudflare_tunnel === true
      || (rec.tier ? resolveAwsKnobs(rec).enable_cloudflare_tunnel === true : false);
  }

  function tunnelApiTokenCandidates(rec) {
    const out = [];
    const seen = new Set();
    const add = (token, ref) => {
      if (!token || seen.has(token)) return;
      seen.add(token);
      out.push({ token, ref });
    };
    add(cfPending.apiToken, '');
    add(process.env.CLOUDFLARE_API_TOKEN, 'env:CLOUDFLARE_API_TOKEN');
    add(process.env.FACTORY_DNS_TOKEN, 'env:FACTORY_DNS_TOKEN');
    const tunnelRef = rec.network?.cloudflare_tunnel_api_credential_ref;
    if (tunnelRef) add(readSecret(rec, tunnelRef), tunnelRef);
    if (rec.dns?.credential_ref) add(readSecret(rec, rec.dns.credential_ref), rec.dns.credential_ref);
    return out;
  }

  function rememberTunnelApiCredential(rec, ref) {
    if (!ref) return;
    rec.network ??= {};
    rec.network.cloudflare_tunnel_api_credential_ref = ref;
    saveRecord(rec);
  }

  async function cloudflareTunnelApiToken(rec, { verify }) {
    rememberTunnelId(rec, cfPending.tunnelToken || process.env[TUNNEL_TOKEN_ENV] || '');
    const tunnelId = rec.network?.cloudflare_tunnel_id || '';
    const accountId = rec.network?.cloudflare_tunnel_account_id || '';
    if (verify && (!tunnelId || !accountId)) throw new Error('Cloudflare tunnel routing needs the tunnel id and account id from the tunnel token');
    let lastVerifyError;
    for (const candidate of tunnelApiTokenCandidates(rec)) {
      if (!verify) {
        cfPending.apiToken = candidate.token;
        return candidate.token;
      }
      try {
        await verifyTunnelEditToken({ accountId, tunnelId, apiToken: candidate.token, fetchImpl });
        cfPending.apiToken = candidate.token;
        if (candidate.ref && candidate.ref !== rec.network?.cloudflare_tunnel_api_credential_ref) {
          rememberTunnelApiCredential(rec, candidate.ref.startsWith('env:')
            ? storeSecret(rec, `${rec.deployment_id}-cloudflare-tunnel-api`, candidate.token)
            : candidate.ref);
        } else if (!candidate.ref) {
          rememberTunnelApiCredential(rec, storeSecret(rec, `${rec.deployment_id}-cloudflare-tunnel-api`, candidate.token));
        }
        return candidate.token;
      } catch (e) {
        lastVerifyError = e;
      }
    }
    if (!interactive) {
      if (lastVerifyError) throw lastVerifyError;
      throw tunnelEditTokenMissingError();
    }
    const token = await askSecret(`${TUNNEL_EDIT_TOKEN_HINT}; stored in your keychain, never in the config file`);
    if (!token) throw new Error('Cloudflare tunnel routing needs an API token with Account.Cloudflare Tunnel Edit');
    if (verify) await verifyTunnelEditToken({ accountId, tunnelId, apiToken: token, fetchImpl });
    cfPending.apiToken = token;
    rememberTunnelApiCredential(rec, storeSecret(rec, `${rec.deployment_id}-cloudflare-tunnel-api`, token));
    return token;
  }

  async function ensureTunnelApiToken(rec, { apply }) {
    if (rec.cloud === 'gcp') return;
    if (!tunnelEnabled(rec)) return;
    if (!apply) {
      say('Cloudflare tunnel routes: an apply needs a Cloudflare API token with Account.Cloudflare Tunnel Edit (plan-only writes nothing).');
      return;
    }
    await cloudflareTunnelApiToken(rec, { verify: true });
    say('Cloudflare tunnel API token: verified Account.Cloudflare Tunnel Edit (the value is not shown).');
  }

  async function ensureTunnelRouting(rec, { apply }) {
    if (rec.cloud === 'gcp') return;
    if (!tunnelEnabled(rec)) return;
    rememberTunnelId(rec, cfPending.tunnelToken || process.env[TUNNEL_TOKEN_ENV] || '');
    const consoleHost = installerConsoleHost(rec) || rec.network?.console_hostname;
    const config = tunnelIngressConfig(rec, consoleHost);
    const origin = config.ingress[0]?.service || '';
    if (!apply) {
      say(`Cloudflare tunnel routes: ${tunnelPublicHostnamesForSay(config)} -> ${origin} (plan-only writes nothing).`);
      return;
    }
    const apiToken = cfPending.apiToken || await cloudflareTunnelApiToken(rec, { verify: true });
    await configureTunnelRouting(rec, {
      token: cfPending.tunnelToken || process.env[TUNNEL_TOKEN_ENV] || '',
      apiToken,
      fetchImpl,
      apply: true,
      consoleHost,
    });
    saveRecord(rec);
    say(`Cloudflare tunnel routes factory, auth, and api to ${origin}.`);
  }

  function tunnelPublicHostnamesForSay(config) {
    return config.ingress.filter((r) => r.hostname).map((r) => r.hostname).join(', ');
  }

  async function deploy(rec, { create } = {}) {
    if (rec.cloud === 'gcp') return gcpDeploy(rec, { create, planOnly: o['plan-only'] });
    const minted = mintFirstAdminToken(rec, { create });
    const prepared = await prepare(rec, { create, mirror: !o['plan-only'] });
    if (prepared.skipped) return 1;
    const { tf, dir, p, dns } = prepared;
    if (o['plan-only']) { say('plan only: nothing applied.'); return 0; }
    if (!(await confirm('Apply this plan?'))) { say('not applied.'); return 1; }
    await apply(tf, rec, dir, p.file);
    await ensureTunnelRouting(rec, { apply: true });
    await endpointDns(rec, dns, { write: true });
    say('waiting for platform services to become stable...');
    const cluster = `factory-${rec.environment || 'prod'}`;
    exec('aws', ['ecs', 'wait', 'services-stable', '--cluster', cluster, '--services', 'control-plane', 'gatekeeper-egress', 'gatekeeper-ingress'], { env: awsEnv(rec), allowFail: true });
    await publishSetupCode(rec, minted);
    return report(rec);
  }

  /**
   * #865/#939: mint the one-time setup code before the plan. Only its digest goes in the record; the code itself is
   * written to the cloud secret store after the apply (publishSetupCode) and is never printed. Never on plan-only.
   */
  function mintFirstAdminToken(rec, { planOnly = false, create = false } = {}) {
    // Only a fresh install (or a re-run of install) mints; upgrade and plan never do.
    if (!create || planOnly || o['plan-only'] || !needsSetupCode(rec, { skip: o['skip-first-admin'] })) return undefined;
    // #942: a re-run while an issued code is still valid keeps it (reissue is explicit: factory setup reissue).
    if (rec.identity?.first_admin?.via === 'secret' && firstAdminState(rec) === 'pending' && Date.parse(rec.identity?.setup_code?.expires_at ?? '') > Date.now()) return { reuse: true };
    // bootstrapRetry is run()'s test hook (a parameter that defaults to {}); only tests set windowMinutes.
    const ttlHours = bootstrapRetry.windowMinutes !== undefined ? Number(bootstrapRetry.windowMinutes) / 60 : setupCodeTtlHours(rec);
    const minted = mintInstallerCode({ ttlHours });
    recordMinted(rec, minted, { via: 'secret' });
    saveRecord(rec);
    say(`first admin: a one-time setup code is minted for this apply (it goes to the cloud secret store, never this output; it expires in ${ttlHours} hours).`);
    return minted;
  }

  /**
   * #939/#942: SETUP_CODE and SETUP_CODE_DIGEST into the factory's own secret store, then where to finish setup. Prints
   * only how to read the code. A factory that reports setup already locked gets no code (a code would open recovery).
   */
  async function publishSetupCode(rec, minted) {
    if (!minted) return;
    const live = await liveSetupState(rec);
    if (live === 'locked') {
      recordDone(rec, { outcome: 'admin-exists' });
      saveRecord(rec);
      say('first admin: setup is already complete on this factory; no setup code issued.');
      return;
    }
    if (!minted.reuse) {
      writeSetupCode(rec, minted, { env: rec.cloud === 'gcp' ? undefined : awsEnv(rec) });
      recordSetupCode(rec, minted);
      saveRecord(rec);
    }
    sayReadCommands(rec);
    say(`finish setup in your browser: ${setupPageUrl(rec)}\n  enter the setup code, choose a sign-in provider and the first admin, then test the sign-in to lock setup.`);
  }

  /** The factory's own setup state (GET /api/v1/setup/state), or undefined when it does not answer it (older builds). */
  async function liveSetupState(rec) {
    if (!rec.network?.api_hostname) return undefined;
    try {
      const r = await fetchImpl(`https://${rec.network.api_hostname}/api/v1/setup/state`, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
      if (r.status !== 200) return undefined;
      const body = await r.json();
      return typeof body?.state === 'string' ? body.state : undefined;
    } catch {
      return undefined;
    }
  }

  function sayReadCommands(rec) {
    const c = setupCodeReadCommands(rec);
    say(`setup code: stored in the cloud secret store (expires ${rec.identity.setup_code.expires_at}). Read it with:\n  ${c.factory}\n  or: ${c.cloud}`);
  }

  /** factory setup code|reissue --deployment <id>: the owner's cloud credentials read or replace the setup code. */
  async function setup() {
    const action = pos[0];
    if (action !== 'code' && action !== 'reissue') { say('usage: factory setup code|reissue --deployment <id> [--ttl-hours <1-168>]'); return 1; }
    const rec = loadRecord(needId());
    if (rec.cloud === 'gcp') await connectGcp(rec);
    else whoami(rec);
    const env = rec.cloud === 'gcp' ? undefined : awsEnv(rec);
    if (action === 'code') {
      // The one place the code is shown: the owner asked for it with their own cloud credentials.
      say(readSetupCode(rec, { env }));
      if (rec.identity?.setup_code?.expires_at) say(`(expires ${rec.identity.setup_code.expires_at}; it works once)`);
      return 0;
    }
    const ttlHours = o['ttl-hours'] !== undefined ? setupCodeTtlHours({ identity: { setup_code_ttl_hours: o['ttl-hours'] } }) : setupCodeTtlHours(rec);
    const minted = mintInstallerCode({ ttlHours });
    writeSetupCode(rec, minted, { env });
    recordSetupCode(rec, minted);
    saveRecord(rec);
    say(`setup code: reissued; the previous code no longer works (valid ${ttlHours} hours; ${SETUP_CODE_TTL_MIN_HOURS}-${SETUP_CODE_TTL_MAX_HOURS} allowed).`);
    sayReadCommands(rec);
    return 0;
  }

  async function report(rec) {
    const results = rec.cloud === 'gcp' ? verifyGcp(rec) : verify(rec);
    for (const r of results) say(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
    // #942: setup finished in the console since the install ran: record it.
    if (rec.identity?.first_admin?.via === 'secret' && firstAdminState(rec) !== 'done' && (await liveSetupState(rec)) === 'locked') {
      recordDone(rec, { outcome: 'console' });
      saveRecord(rec);
    }
    // #865: endpoints and whether they answer, egress mode, and the first admin.
    const live = await statusLines(rec, { fetchImpl });
    say('');
    for (const r of live) say(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.name} — ${r.detail}`);
    say(`\nsign in:  factory login --url https://${rec.network.auth_hostname}   (browser sign-in, once setup is locked)\napi/mcp:  https://${rec.network.api_hostname}  (/api/v1, /mcp)\nthen deploy agents from the console or \`factory\`.`);
    return [...results, ...live].every((r) => r.ok) ? 0 : 2;
  }

  async function install() {
    const rec = await collect();
    say(`deployment record: ${saveRecord(rec)} (mode 600, outside git; secrets only as ARNs)`);
    if (o['images-from-running']) { connect(rec); rec.images = { ...(rec.images || {}), ...imagesFromRunning(rec) }; saveRecord(rec); }
    if (o['sync-ssm']) { connect(rec); syncToSsm(rec, ssmParams(rec)); say(`mirrored to SSM /factory/${rec.deployment_id}/`); }
    return deploy(rec, { create: true });
  }

  async function upgrade() {
    const rec = loadRecord(needId());
    if (!o.release) throw new Error('--release <manifest> is required');
    const body = /^https:\/\//.test(o.release) ? Buffer.from(await (await fetch(o.release)).arrayBuffer()) : readFileSync(o.release);
    const sig = /^https:\/\//.test(o.release) ? Buffer.from(await (await fetch(`${o.release}.minisig`)).arrayBuffer()).toString() : (existsSync(`${o.release}.minisig`) ? readFileSync(`${o.release}.minisig`, 'utf8') : '');
    if (!RELEASE_PUBLIC_KEYS.length || !sig) throw new Error('release manifest must be signed by an embedded release key');
    verifyMinisign(body, sig, RELEASE_PUBLIC_KEYS);
    const m = JSON.parse(body.toString('utf8'));
    rec.release = { version: m.version, module_url: m.module_url, module_sha256: m.module_sha256, module_path: m.module_paths?.[rec.cloud] || m.module_path || (rec.cloud === 'gcp' ? GCP_MODULE_PATH : 'landing-zones/aws') };
    rec.images = { ...(rec.images || {}), ...m.images };
    saveRecord(rec);
    say(`upgrading ${rec.deployment_id} to factory release ${m.version}`);
    return deploy(rec);
  }

  async function status() {
    const rec = loadRecord(needId());
    if (rec.cloud === 'gcp') { await connectGcp(rec); return report(rec); }
    connect(rec);
    return report(rec);
  }

  async function teardown() {
    const rec = loadRecord(needId());
    if (rec.cloud === 'gcp') throw new Error('teardown for GCP deployments is not in the installer yet; nothing was changed (data-keeping teardown is AWS-only for now)');
    connect(rec);
    const tf = await ensureTerraform({ say });
    const dir = await fetchModule(rec, { moduleDir: o['module-dir'] });
    writeTfvars(dir, toTfvars(rec));
    await init(tf, rec, dir);
    if (o['destroy-data']) {
      say(`--destroy-data deletes ${rec.deployment_id}'s ledger (EFS), buckets and ECR images. Agent conversations, memory and personalities are lost.`);
      if (!stdin.isTTY) throw new Error('--destroy-data needs a typed confirmation at a terminal');
      const typed = await ask(`Type "destroy ${rec.deployment_id} data" to confirm`, '');
      if (typed !== `destroy ${rec.deployment_id} data`) { say('confirmation did not match; nothing destroyed.'); return 1; }
      stripPreventDestroy(dir);
      return (await stream(tf, ['destroy', '-input=false'], { cwd: dir, env: tfEnv(rec) })) === 0 ? 0 : 1;
    }
    const targets = teardownTargets(exec(tf, ['state', 'list'], { cwd: dir, env: tfEnv(rec) }).out);
    say('teardown keeps the ledger EFS, S3 buckets, ECR repositories and images, Secrets Manager secrets, data tables and the state bucket.');
    const p = await plan(tf, rec, dir, { guard: DATA_TYPES, extra: ['-destroy', ...targets.map((t) => `-target=${t}`)] }).catch((e) => {
      if (e.code === 'STATEFUL_DESTROY') throw e;
      throw new Error(`${e.message} (a stateful resource depends on a target; nothing destroyed)`);
    });
    if (!(await confirm(`Destroy ${p.summary.delete} non-stateful resources?`))) { say('nothing destroyed.'); return 1; }
    await apply(tf, rec, dir, p.file);
    say('torn down; data kept. `factory install --deployment ' + rec.deployment_id + '` rebuilds on the same data.');
    return 0;
  }

  async function config() {
    const [sub, key, ...val] = pos;
    const rec = sub === 'pull-ssm' ? null : loadRecord(needId());
    switch (sub) {
      case 'show': say(JSON.stringify(rec, null, 2)); return 0;
      case 'validate': { const e = validate(rec); say(e.length ? e.join('\n') : 'valid'); return e.length ? 1 : 0; }
      case 'set': {
        if (!key || !val.length) throw new Error('usage: factory config set <key.path> <value> --deployment <id>');
        let v = val.join(' ');
        try { v = JSON.parse(v); } catch { /* plain string */ }
        const parts = key.split('.');
        let cur = rec;
        for (const k of parts.slice(0, -1)) cur = cur[k] ??= {};
        cur[parts.at(-1)] = v;
        say(`saved ${saveRecord(rec)}; run \`factory plan --deployment ${rec.deployment_id}\` to see the effect`);
        return 0;
      }
      case 'sync-ssm': connect(rec); syncToSsm(rec, ssmParams(rec)); say(`mirrored to SSM /factory/${rec.deployment_id}/`); return 0;
      case 'pull-ssm': {
        const id = needId();
        const seed = { deployment_id: id, aws: { account_id: key, region: val[0] || 'us-east-1', profile: process.env.AWS_PROFILE } };
        if (!/^[0-9]{12}$/.test(key || '')) throw new Error('usage: factory config pull-ssm <account-id> [region] --deployment <id>');
        const r = loadFromSsm(seed, id);
        r.aws = { ...r.aws, profile: seed.aws.profile || r.aws?.profile };
        say(`saved ${saveRecord(r)}`);
        return 0;
      }
      default: throw new Error('usage: factory config show|validate|set|sync-ssm|pull-ssm --deployment <id>');
    }
  }

  async function update() {
    if (o.rollback) { say(`rolled back to ${rollback()}`); return 0; }
    if (o.check) {
      const r = await checkForUpdate({ current: version, force: true, channel: o.channel });
      say(r ? `factory ${r.version} is available (${r.channel}); run \`factory update\`` : `factory ${version} is up to date`);
      return 0;
    }
    const r = await installUpdate({ current: version, channel: o.channel, say });
    say(r.updated ? `updated ${r.from} -> ${r.version} (previous kept: \`factory update --rollback\`). Infrastructure was not touched.` : `factory ${version} is up to date`);
    return 0;
  }
}

/** Launch-time notice (at most one network check per 24h, silent on any failure). */
export async function updateNotice(version, write = (t) => process.stderr.write(t)) {
  if (process.env.FACTORY_NO_UPDATE_CHECK || process.env.CI) return;
  const r = await checkForUpdate({ current: version });
  if (r) write(`factory ${r.version} is available — run \`factory update\`\n`);
}

export { listRecords };

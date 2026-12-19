// `factory` infrastructure subcommands: install, plan, upgrade, status, teardown, config (--deployment), images, update.
// They use the adopter's own cloud credentials and run Terraform locally. Agent management stays on the factory's
// api/MCP neck (the rest of the `factory` CLI).
import { readFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { SCHEMA_VERSION, validate, loadRecord, saveRecord, recordPath, toTfvars, ssmParams, listRecords, certificateNames, installerConsoleHost } from './config.mjs';
import { ensureServiceKeys } from './service-keys.mjs';
import { createHash } from 'node:crypto';
import { whoami, ensureStateBucket, imagesFromRunning, syncToSsm, loadFromSsm, aws, awsEnv } from './aws.mjs';
import { ensureTerraform, fetchModule, writeTfvars, init, plan, apply, teardownTargets, stripPreventDestroy, tfEnv, DATA_TYPES } from './terraform.mjs';
import { verify } from './verify.mjs';
import { GCP_MODULE_PATH, gcpTerraform, gcloudConnected, desiredFromOutput, verifyGcp } from './gcp.mjs';
import { proposeEndpoints, renameEndpoints, validateEndpoints, confirmScreen, zoneFor } from './endpoints.mjs';
import { INGRESS_TRADEOFF, cloudflareRanges, defaultIngressMode, normalizeIngress, validateIngress } from './ingress.mjs';
import { detectProvider, cloudflare, route53, clouddns, desiredRecords, syncDns, formatChanges } from './dns.mjs';
import { storeSecret, readSecret } from './keychain.mjs';
import { adoptRepos, ensureRepos, mirrorImages, mirrorTargets, unmanagedRepos } from './mirror.mjs';
import { firstAdminState, needsSetupCode, recordDone, recordMinted, setupPageUrl, statusLines } from './first-admin.mjs';
import { mintInstallerCode, readSetupCode, recordSetupCode, setupCodeReadCommands, setupCodeTtlHours, writeSetupCode, SETUP_CODE_TTL_MAX_HOURS, SETUP_CODE_TTL_MIN_HOURS } from './setup-code.mjs';
import { checkForUpdate, installUpdate, rollback } from './update.mjs';
import { run as exec, stream } from './exec.mjs';
import { verifyMinisign } from '@beercanlabs/factory-release-feed';
import { RELEASE_PUBLIC_KEYS } from './update.mjs';
import { applyTierToRecord, defaultWafProvider, formatCostScreen, isTier, parseTier, parseWafProvider, parseYesNo, resolveAwsKnobs, resolveGcpKnobs, resolveWafChoice, TIERS, TIER_WHO, CLOUDFLARE_LABEL } from './tiers.mjs';
import { storeTunnelToken, takeCloudflareSecretsFromAnswers, TUNNEL_TOKEN_ENV } from './cloudflare-edge.mjs';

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
  const interactive = !o.yes && stdin.isTTY;
  const ask = async (q, def) => {
    if (!interactive) { if (def !== undefined) return def; throw new Error(`missing answer: ${q} (pass --answers or run interactively)`); }
    const rl = createInterface({ input: stdin, output: stdout });
    try { const a = (await rl.question(`${q}${def !== undefined && def !== '' ? ` [${def}]` : ''}: `)).trim(); return a || def; } finally { rl.close(); }
  };
  const confirm = async (q) => o.yes || (interactive && /^y(es)?$/i.test(await ask(`${q} (yes/no)`, 'no')));
  const needId = () => { if (!o.deployment) throw new Error('--deployment <id> is required'); return o.deployment; };
  const cfPending = { tunnelToken: '' };
  const askSecret = async (q) => {
    if (!interactive) throw new Error(`missing answer: ${q} (set ${TUNNEL_TOKEN_ENV} or pass a secret reference in --answers)`);
    stdout.write(`${q}: `);
    if (typeof stdin.setRawMode === 'function') {
      return await new Promise((resolve, reject) => {
        let buf = '';
        stdin.setRawMode(true);
        stdin.resume();
        const onData = (chunk) => {
          const s = chunk.toString('utf8');
          if (s === '\n' || s === '\r' || s === '\r\n') {
            stdin.setRawMode(false);
            stdin.removeListener('data', onData);
            stdout.write('\n');
            resolve(buf.trim());
          } else if (s === '\u0003') {
            stdin.setRawMode(false);
            stdin.removeListener('data', onData);
            reject(new Error('cancelled'));
          } else if (s === '\u007f' || s === '\b') buf = buf.slice(0, -1);
          else buf += s;
        };
        stdin.on('data', onData);
      });
    }
    const rl = createInterface({ input: stdin, output: stdout });
    try { return (await rl.question('')).trim(); } finally { rl.close(); }
  };

  switch (cmd) {
    case 'install': return install();
    case 'plan': {
      const rec = loadRecord(needId());
      if (rec.cloud === 'gcp') return gcpDeploy(rec, { planOnly: true });
      await prepare(rec); return 0;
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

  async function collect() {
    let rec = {};
    if (o.answers) rec = JSON.parse(readFileSync(o.answers, 'utf8')); // machine-generated schema_version 1 payload
    else if (o.deployment && existsSync(recordPath(o.deployment))) rec = loadRecord(o.deployment);
    Object.assign(cfPending, takeCloudflareSecretsFromAnswers(rec));
    rec.schema_version ??= SCHEMA_VERSION;
    rec.deployment_id ??= o.deployment || (await ask('Deployment id (e.g. acme-prod)'));
    rec.cloud ??= await ask('Cloud (aws|gcp)', 'aws');
    await chooseTier(rec);
    rec.environment ??= 'prod';
    if (rec.cloud === 'gcp') {
      rec.gcp ??= {};
      rec.gcp.project_id ??= await ask('GCP project id');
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
    n.console_head ??= await ask('Console head: factory (web) or garrison (3D)', 'factory');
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
    return rec;
  }

  async function chooseTier(rec) {
    if (rec.tier !== undefined && rec.tier !== null && rec.tier !== '') rec.tier = parseTier(rec.tier);
    if (!isTier(rec.tier) && interactive) {
      say('\nInstall tier, framed by organization size and resilience:');
      for (const tier of TIERS) say(`  ${tier.padEnd(12)} ${TIER_WHO[tier]}`);
      say('  none         keep today\'s landing-zone defaults (no tier knobs)');
      rec.tier = parseTier(await ask('Install tier (starter|standard|enterprise|none)', 'none'));
    } else if (!isTier(rec.tier)) {
      delete rec.tier;
    }
    if (!isTier(rec.tier)) {
      rec.cloudflare_free_edge = rec.cloudflare_free_edge === true;
      return;
    }
    say('\nA tier is a t-shirt-size preset: it bulk-selects defaults. Every option, including WAF, stays independently overridable.');
    const preset = defaultWafProvider(rec.cloud, rec.tier);
    if (rec.waf_provider === undefined && rec.cloudflare_free_edge === undefined && interactive) {
      say(`\nWAF is optional at every tier. Preset default for ${rec.tier}: ${preset}.`);
      const enable = parseYesNo(await ask('Enable WAF? (yes/no)', preset === 'none' ? 'no' : 'yes'), preset !== 'none');
      if (!enable) rec.waf_provider = 'none';
      else {
        say('WAF provider:');
        say(`  cloudflare    Cloudflare Free Edge (${CLOUDFLARE_LABEL})`);
        say(`  cloud_native  ${rec.cloud === 'gcp' ? 'Cloud Armor' : 'AWS WAF'}`);
        rec.waf_provider = parseWafProvider(await ask('WAF provider (cloudflare|cloud_native)', preset === 'cloud_native' ? 'cloud_native' : 'cloudflare'));
        if (rec.waf_provider === 'cloudflare' && rec.tier === 'enterprise') {
          say('Enterprise can keep cloud-native WAF alongside Cloudflare Free for defense in depth.');
          const keep = parseYesNo(await ask('Keep cloud-native WAF as well? (yes/no)', 'yes'), true);
          if (!keep) {
            rec.tier_overrides ??= {};
            if (rec.cloud === 'gcp') rec.tier_overrides.enable_cloud_armor = false;
            else rec.tier_overrides.enable_waf = false;
          }
        }
      }
    }
    rec.waf_provider = resolveWafChoice(rec);
    rec.cloudflare_free_edge = rec.waf_provider === 'cloudflare';
  }

  async function collectCloudflareTunnelToken(rec) {
    say(`\nCloudflare Free edge (${CLOUDFLARE_LABEL}): paste the tunnel token from the Cloudflare tunnel you already created.`);
    say('The installer stores that token in AWS Secrets Manager or GCP Secret Manager. It is never written to terraform.tfvars or the deployment record.');
    if (cfPending.tunnelToken || rec.secrets?.CLOUDFLARE_TUNNEL_TOKEN) {
      say('Cloudflare tunnel token: using the value from the environment or a secret reference (not shown).');
      return;
    }
    if (!interactive) throw new Error(`Cloudflare Free edge needs ${TUNNEL_TOKEN_ENV}, answers.cloudflare_tunnel_token, or secrets.CLOUDFLARE_TUNNEL_TOKEN as a secret reference`);
    cfPending.tunnelToken = await askSecret('Cloudflare Tunnel token (hidden)');
    if (!cfPending.tunnelToken) throw new Error('Cloudflare Tunnel token is required when Cloudflare Free edge is enabled');
  }

  async function reviewTierCost(rec) {
    applyTierToRecord(rec);
    for (;;) {
      say(formatCostScreen(rec));
      if (!interactive) break;
      const action = (await ask('Override a knob (waf|waf_provider|az_count|egress_mode|vpc_endpoints_mode|observability) or press Enter to continue', '')).trim().toLowerCase();
      if (!action) break;
      rec.tier_overrides ??= {};
      if (action === 'waf' || action === 'waf_provider' || action === 'cloudflare') {
        const enable = parseYesNo(await ask('Enable WAF? (yes/no)', resolveWafChoice(rec) === 'none' ? 'no' : 'yes'), resolveWafChoice(rec) !== 'none');
        if (!enable) rec.waf_provider = 'none';
        else rec.waf_provider = parseWafProvider(await ask('WAF provider (cloudflare|cloud_native)', resolveWafChoice(rec) === 'cloudflare' ? 'cloudflare' : 'cloud_native'));
        rec.cloudflare_free_edge = rec.waf_provider === 'cloudflare';
        if (rec.cloudflare_free_edge) await collectCloudflareTunnelToken(rec);
      } else if (action === 'az_count' && rec.cloud !== 'gcp') {
        rec.tier_overrides.az_count = Number(await ask('az_count (1|2|3)', String(resolveAwsKnobs(rec).az_count)));
      } else if (action === 'egress_mode') {
        rec.tier_overrides.egress_mode = await ask('egress_mode (dual_homed|nat|none)', rec.network.egress_mode || 'dual_homed');
      } else if (action === 'vpc_endpoints_mode' && rec.cloud !== 'gcp') {
        rec.tier_overrides.vpc_endpoints_mode = await ask('vpc_endpoints_mode (all|off)', resolveAwsKnobs(rec).vpc_endpoints_mode);
      } else if (action === 'observability') {
        const on = parseYesNo(await ask('Turn observability on? (yes/no)', 'yes'), true);
        rec.tier_overrides.observability = on;
      } else say(`unknown override ${action}`);
      applyTierToRecord(rec);
    }
    if (!(await confirm(`Proceed with ${rec.tier} at the estimated monthly infrastructure cost above?`))) {
      throw new Error('install cancelled before provisioning');
    }
  }

  async function ensureCloudflareTunnel(rec, { apply }) {
    if (resolveWafChoice(rec) !== 'cloudflare' && rec.cloudflare_free_edge !== true) return;
    if (rec.secrets?.CLOUDFLARE_TUNNEL_TOKEN) return;
    if (!apply) {
      say('Cloudflare tunnel token: would be stored in the cloud secret store before apply (plan-only writes nothing).');
      return;
    }
    if (!cfPending.tunnelToken) throw new Error('Cloudflare Free edge needs the tunnel token before it can be stored');
    const ref = storeTunnelToken(rec, cfPending.tunnelToken, { env: rec.cloud === 'gcp' ? undefined : awsEnv(rec) });
    cfPending.tunnelToken = '';
    saveRecord(rec);
    say(`Cloudflare tunnel token stored as ${ref} (the value is not written to terraform.tfvars or the deployment record).`);
  }

  /** Detect the DNS provider once (NS records); later steps reuse it. */
  async function ensureDnsProvider(rec) {
    rec.dns ??= {};
    if (rec.dns.provider && rec.dns.provider !== 'auto') return rec.dns.provider;
    const d = await detectProvider(rec.network.base_domain, resolveNs);
    rec.dns.provider = d.provider;
    say(`DNS for ${rec.network.base_domain}: ${d.provider}${d.nameservers.length ? ` (${d.nameservers.join(', ')})` : ''}`);
    return d.provider;
  }

  /** Who may reach the load balancer: cloudflare | cidrs | open. Default cloudflare when DNS is Cloudflare, else open. */
  async function chooseIngress(rec) {
    const n = rec.network;
    const provider = await ensureDnsProvider(rec);
    let ing = normalizeIngress(n);
    if (!ing) {
      const def = defaultIngressMode(provider);
      if (interactive) say(`\n${INGRESS_TRADEOFF}`);
      const mode = (await ask('Ingress mode: cloudflare | cidrs | open', def)).toLowerCase();
      ing = { mode, cidrs: [] };
      if (!interactive) say(`ingress: mode ${mode} (default for DNS provider ${provider}; set network.ingress_sources to choose)`);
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
    if (ing.mode === 'open') say('ingress: OPEN. Any source can reach the load balancer; there is no CDN or WAF in front of the origin.');
    n.ingress_sources = ing;
    delete n.ingress_cidrs;
  }

  /** Propose api./auth./<head>. under the base domain, let the adopter rename any of them, validate, confirm. */
  async function chooseEndpoints(rec) {
    const n = rec.network;
    rec.dns ??= {};
    const proposed = proposeEndpoints(n.base_domain, n.console_head || 'factory');
    let ep = renameEndpoints(proposed, { api: n.api_hostname, auth: n.auth_hostname, console: n.console_hostname });
    for (;;) {
      if (interactive) {
        say(`\nProposed endpoints (press Enter to keep, or type a full hostname):`);
        ep = renameEndpoints(ep, {
          auth: await ask('  sign-in', ep.auth),
          api: await ask('  api/mcp', ep.api),
          console: await ask('  console', ep.console),
        });
      }
      const outside = Object.values(ep).filter((h) => !zoneFor(h, [n.base_domain, ...(rec.dns.zones || [])]));
      if (outside.length && interactive) {
        const z = await ask(`  ${outside.join(', ')} is outside ${n.base_domain}. Zone(s) your DNS provider also controls (space separated, empty to rename)`, '');
        rec.dns.zones = [...new Set([...(rec.dns.zones || []), ...z.split(/[\s,]+/).filter(Boolean)])];
      }
      const errs = validateEndpoints(ep, { base: n.base_domain, zones: rec.dns.zones || [] });
      if (!errs.length) break;
      if (!interactive) throw new Error(`endpoint names invalid:\n  ${errs.join('\n  ')}`);
      say(errs.map((e) => `  ! ${e}`).join('\n'));
    }
    n.auth_hostname = ep.auth;
    n.api_hostname = ep.api;
    n.console_hostname = ep.console;
    say(confirmScreen(ep, { base: n.base_domain, provider: rec.dns.provider, egress: n.egress_mode }));
    if (interactive && !(await confirm('Use these endpoints?'))) return chooseEndpoints(rec);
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
    for (let i = 0; i < 20; i++) {
      const c = aws(rec, ['acm', 'describe-certificate', '--certificate-arn', rec.identity.certificate_arn]).Certificate;
      if (i === 0) {
        const missing = certificateNames(rec).filter((h) => !(c.SubjectAlternativeNames || [c.DomainName]).some((s) => s === h || (s.startsWith('*.') && h.split('.').slice(1).join('.') === s.slice(2))));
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

  async function endpointDns(rec, dns, { write }) {
    const { lbDns, lbZoneId } = lbTarget(rec);
    if (!lbDns) { say(`  DNS: ${[rec.network.auth_hostname, rec.network.api_hostname, installerConsoleHost(rec)].filter(Boolean).join(', ')} -> the load balancer this apply creates`); return; }
    const desired = desiredRecords({ provider: rec.dns.provider, endpoints: { auth: rec.network.auth_hostname, api: rec.network.api_hostname, console: installerConsoleHost(rec) }, lbDns, lbZoneId });
    if (!dns) { say(desired.map((d) => `  set ${d.type} ${d.name} -> ${d.content}`).join('\n')); return; }
    say(formatChanges(await syncDns({ client: dns.client, zoneOf: dns.zoneOf, desired, apply: write })));
  }

  /** The adopter's own gcloud user + ADC; opens the browser sign-in when missing (interactive only). */
  async function connectGcp(rec) {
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
  }

  async function gcpDeploy(rec, { create = false, planOnly = false } = {}) {
    const errs = validate(rec);
    if (errs.length) throw new Error(`deployment record invalid:\n  ${errs.join('\n  ')}`);
    await connectGcp(rec);
    await ensureCloudflareTunnel(rec, { apply: !planOnly });
    const dns = rec.dns?.provider === 'clouddns' ? undefined : await dnsClient(rec);
    await ensureTerraform({ say });
    rec.release ??= {};
    rec.release.module_path ??= GCP_MODULE_PATH;
    const dir = await fetchModule(rec, { moduleDir: o['module-dir'] });
    const minted = mintFirstAdminToken(rec, { planOnly, create });
    // Plan first, always: the provider refuses any plan that deletes or replaces a stateful resource.
    await gcpTerraform(rec, dir, { action: 'plan' });
    if (planOnly) { say('plan only: nothing applied.'); return 0; }
    if (!(await confirm('Apply this plan?'))) { say('not applied.'); return 1; }
    const records = await gcpTerraform(rec, dir, { action: 'apply', yes: true });
    const desired = desiredFromOutput(records, rec.dns?.provider);
    if (rec.dns?.provider === 'clouddns') say('DNS: records created in Cloud DNS by the module.');
    else if (dns && desired.length) say(formatChanges(await syncDns({ client: dns.client, zoneOf: dns.zoneOf, desired, apply: true })));
    else say(desired.map((d) => `  add ${d.type} ${d.name} -> ${d.content}${d.proxied ? ' (proxied)' : ''}`).join('\n'));
    await publishSetupCode(rec, minted);
    return report(rec);
  }

  function connect(rec) {
    try { const id = whoami(rec); say(`connected as ${id.Arn} (account ${id.Account})`); return; }
    catch (e) {
      if (!interactive) throw e;
      say(`${e.message}\nopening sign-in: aws login --profile ${rec.aws.profile}`);
    }
    const r = exec('aws', ['login', '--profile', rec.aws.profile], { env: awsEnv(rec), allowFail: true });
    if (r.code !== 0) exec('aws', ['sso', 'login', '--profile', rec.aws.profile], { env: awsEnv(rec) });
    const id = whoami(rec);
    say(`connected as ${id.Arn} (account ${id.Account})`);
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
    connect(rec);
    await ensureCloudflareTunnel(rec, { apply: mirror });
    const dns = await dnsClient(rec);
    await ensureCertificate(rec, dns, { write: create && !o['plan-only'] });
    const tf = await ensureTerraform({ say });
    if (create) ensureStateBucket(rec);
    const dir = await fetchModule(rec, { moduleDir: o['module-dir'] });
    await init(tf, rec, dir);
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
    const p = await plan(tf, rec, dir, { lock: !o['no-lock'] });
    say(`\nplan: ${p.summary.create} to create, ${p.summary.update} to update, ${p.summary.replace} to replace, ${p.summary.delete} to destroy; no stateful resource is destroyed or replaced.`);
    await endpointDns(rec, dns, { write: false });
    return { tf, dir, p, dns };
  }

  async function deploy(rec, { create } = {}) {
    if (rec.cloud === 'gcp') return gcpDeploy(rec, { create, planOnly: o['plan-only'] });
    const minted = mintFirstAdminToken(rec, { create });
    const { tf, dir, p, dns } = await prepare(rec, { create, mirror: !o['plan-only'] });
    if (o['plan-only']) { say('plan only: nothing applied.'); return 0; }
    if (!(await confirm('Apply this plan?'))) { say('not applied.'); return 1; }
    await apply(tf, rec, dir, p.file);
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

// Install tiers (Starter / Standard / Enterprise) and the optional Cloudflare Free edge.
// Knob shapes and monthly totals come from the shared cost model used by beercanlabs.ai/infrastructure.
import { AWS_PRESETS, GCP_PRESETS, clone, costOf, withCloudflare } from './cost.mjs';

export const TIERS = ['starter', 'standard', 'enterprise'];
export const WAF_PROVIDERS = ['none', 'cloudflare', 'cloud_native'];
export const COST_DISCLAIMER = 'These figures are low-traffic monthly infrastructure estimates, not quotes. They exclude model-token usage, large data transfer, support plans, and taxes. Prices vary by region.';
export const CLOUDFLARE_LABEL = 'Tunnel + basic WAF · $0/mo';

export const TIER_BLURB = {
  starter: 'Small team or solo, lowest cost',
  standard: 'Growing team, added resilience',
  enterprise: 'Maximum resilience and compliance',
};

export const TIER_WHO = {
  aws: {
    starter: 'Small team or solo. Lowest monthly infrastructure cost; one zone and a leaner control plane.',
    standard: 'Growing team. Two zones on AWS, a protected front door, and the default control-plane size.',
    enterprise: 'Maximum resilience and compliance. Multi-zone, private cloud APIs, dedicated NAT, full observability, and a larger control plane.',
  },
  gcp: {
    starter: 'Small team or solo. Lowest monthly infrastructure cost; dual-homed egress and a warm console.',
    standard: 'Growing team. Cloud Load Balancing and Cloud Armor in front of Cloud Run, with a warm console.',
    enterprise: 'Maximum resilience and compliance. Cloud NAT, Cloud Armor, always-warm console, and a larger gatekeeper VM.',
  },
};

export function tierWho(cloud, tier) {
  const table = cloud === 'gcp' ? TIER_WHO.gcp : TIER_WHO.aws;
  return table[tier] || '';
}

const AWS_OVERRIDE_KEYS = new Set([
  'az_count', 'az', 'egress_mode', 'egress', 'vpc_endpoints_mode', 'endpoints',
  'enable_waf', 'waf', 'enable_flow_logs', 'flowLogs', 'enable_container_insights', 'insights',
  'compute', 'control_plane_cpu', 'control_plane_memory', 'egress_instance_type', 'enable_public_alb',
  'observability',
]);
const GCP_OVERRIDE_KEYS = new Set([
  'egress_mode', 'egress', 'gatekeeper_egress_machine_type', 'compute', 'ledger_retention_days', 'logging',
  'enable_load_balancer', 'enable_cloud_armor', 'frontDoor', 'console_min_instances', 'console',
  'ingress_cpu_idle', 'ingressAlwaysCpu', 'observability',
]);

const AWS_COMPUTE = {
  small: { control_plane_cpu: 512, control_plane_memory: 1024 },
  default: { control_plane_cpu: 1024, control_plane_memory: 2048 },
  large: { control_plane_cpu: 2048, control_plane_memory: 4096 },
};

export function isTier(value) {
  return TIERS.includes(value);
}

export function parseTier(value) {
  const t = String(value || '').trim().toLowerCase();
  if (!t || t === 'none' || t === 'default' || t === 'keep') return undefined;
  if (t === 'starter' || t === 'standard' || t === 'enterprise') return t;
  throw new Error('tier must be starter, standard, or enterprise');
}

export function parseWafProvider(value) {
  const t = String(value || '').trim().toLowerCase().replace(/-/g, '_');
  if (!t) return undefined;
  if (t === 'none' || t === 'off' || t === 'no') return 'none';
  if (t === 'cloudflare' || t === 'cf') return 'cloudflare';
  if (t === 'cloud_native' || t === 'cloudnative' || t === 'native' || t === 'aws' || t === 'gcp') return 'cloud_native';
  throw new Error('waf_provider must be none, cloudflare, or cloud_native');
}

export function defaultWafProvider(cloud, tier) {
  if (!isTier(tier)) return 'none';
  if (cloud === 'gcp') return GCP_PRESETS[tier].frontDoor ? 'cloud_native' : 'none';
  return AWS_PRESETS[tier].waf ? 'cloud_native' : 'none';
}

/** Resolve the optional WAF choice from an explicit provider, the Cloudflare flag, or the tier preset default. */
export function resolveWafChoice(rec) {
  if (rec.waf_provider !== undefined && rec.waf_provider !== null && rec.waf_provider !== '') return parseWafProvider(rec.waf_provider);
  if (rec.cloudflare_free_edge === true) return 'cloudflare';
  if (isTier(rec.tier)) return defaultWafProvider(rec.cloud, rec.tier);
  return 'none';
}

export function parseYesNo(value, fallback = false) {
  if (value === true || value === false) return value;
  const t = String(value ?? '').trim().toLowerCase();
  if (!t) return fallback;
  if (/^(y|yes|true|1|on)$/.test(t)) return true;
  if (/^(n|no|false|0|off)$/.test(t)) return false;
  throw new Error('expected yes or no');
}

function awsStateFromKnobs(knobs, tier, cloudflare) {
  return withCloudflare({
    az: knobs.az_count,
    endpoints: knobs.vpc_endpoints_mode === 'all',
    egress: knobs.egress_mode,
    waf: knobs.enable_waf,
    insights: knobs.enable_container_insights,
    flowLogs: knobs.enable_flow_logs,
    compute: knobs.compute,
  }, tier, cloudflare);
}

function gcpStateFromKnobs(knobs, tier, cloudflare) {
  return withCloudflare({
    frontDoor: knobs.enable_load_balancer,
    ingressAlwaysCpu: knobs.ingress_cpu_idle === false,
    egress: knobs.egress_mode,
    logging: knobs.logging,
    compute: knobs.compute,
    console: knobs.console_min_instances > 0,
  }, tier, cloudflare);
}

function applyAwsOverrides(knobs, overrides = {}) {
  const o = overrides || {};
  if (o.az_count !== undefined || o.az !== undefined) knobs.az_count = Number(o.az_count ?? o.az);
  if (o.egress_mode !== undefined || o.egress !== undefined) knobs.egress_mode = o.egress_mode ?? o.egress;
  // `off` is the old name for `minimal` (older records and answers files).
  if (o.vpc_endpoints_mode !== undefined) knobs.vpc_endpoints_mode = o.vpc_endpoints_mode === 'off' ? 'minimal' : o.vpc_endpoints_mode;
  if (o.endpoints !== undefined) knobs.vpc_endpoints_mode = o.endpoints ? 'all' : 'minimal';
  if (o.enable_waf !== undefined || o.waf !== undefined) knobs.enable_waf = Boolean(o.enable_waf ?? o.waf);
  if (o.enable_flow_logs !== undefined || o.flowLogs !== undefined) knobs.enable_flow_logs = Boolean(o.enable_flow_logs ?? o.flowLogs);
  if (o.enable_container_insights !== undefined || o.insights !== undefined) knobs.enable_container_insights = Boolean(o.enable_container_insights ?? o.insights);
  if (o.observability !== undefined) {
    const on = Boolean(o.observability);
    knobs.enable_container_insights = on;
    knobs.enable_flow_logs = on;
  }
  if (o.compute !== undefined) knobs.compute = o.compute;
  if (o.control_plane_cpu !== undefined) {
    knobs.control_plane_cpu = Number(o.control_plane_cpu);
    knobs.compute = knobs.control_plane_cpu <= 512 ? 'small' : knobs.control_plane_cpu >= 2048 ? 'large' : 'default';
  }
  if (o.control_plane_memory !== undefined) knobs.control_plane_memory = Number(o.control_plane_memory);
  if (o.egress_instance_type !== undefined) knobs.egress_instance_type = o.egress_instance_type;
  if (o.enable_public_alb !== undefined) knobs.enable_public_alb = Boolean(o.enable_public_alb);
  return knobs;
}

function applyGcpOverrides(knobs, overrides = {}) {
  const o = overrides || {};
  if (o.egress_mode !== undefined || o.egress !== undefined) knobs.egress_mode = o.egress_mode ?? o.egress;
  if (o.gatekeeper_egress_machine_type !== undefined) {
    knobs.gatekeeper_egress_machine_type = o.gatekeeper_egress_machine_type;
    knobs.compute = o.gatekeeper_egress_machine_type === 'e2-medium' ? 'medium' : 'small';
  }
  if (o.compute !== undefined) knobs.compute = o.compute;
  if (o.ledger_retention_days !== undefined) knobs.ledger_retention_days = Number(o.ledger_retention_days);
  if (o.logging !== undefined) knobs.logging = o.logging;
  if (o.observability !== undefined) knobs.logging = o.observability ? 'deep' : 'basic';
  if (o.enable_load_balancer !== undefined) knobs.enable_load_balancer = Boolean(o.enable_load_balancer);
  if (o.enable_cloud_armor !== undefined) knobs.enable_cloud_armor = Boolean(o.enable_cloud_armor);
  if (o.frontDoor !== undefined) {
    knobs.enable_load_balancer = Boolean(o.frontDoor);
    knobs.enable_cloud_armor = Boolean(o.frontDoor);
  }
  if (o.console_min_instances !== undefined) knobs.console_min_instances = Number(o.console_min_instances);
  if (o.console !== undefined) knobs.console_min_instances = o.console ? 1 : 0;
  if (o.ingress_cpu_idle !== undefined) knobs.ingress_cpu_idle = Boolean(o.ingress_cpu_idle);
  if (o.ingressAlwaysCpu !== undefined) knobs.ingress_cpu_idle = !o.ingressAlwaysCpu;
  return knobs;
}

export function allowedOverrideKeys(cloud) {
  return cloud === 'gcp' ? GCP_OVERRIDE_KEYS : AWS_OVERRIDE_KEYS;
}

export function validateTierFields(rec) {
  const e = [];
  if (rec.tier !== undefined && !isTier(rec.tier)) e.push('tier must be starter, standard, or enterprise');
  if (rec.cloudflare_free_edge !== undefined && typeof rec.cloudflare_free_edge !== 'boolean') e.push('cloudflare_free_edge must be a boolean');
  if (rec.waf_provider !== undefined && rec.waf_provider !== null && rec.waf_provider !== '') {
    try { parseWafProvider(rec.waf_provider); } catch (err) { e.push(err.message); }
  }
  if (rec.tier_overrides !== undefined) {
    if (!rec.tier_overrides || typeof rec.tier_overrides !== 'object' || Array.isArray(rec.tier_overrides)) e.push('tier_overrides must be an object');
    else {
      const allowed = allowedOverrideKeys(rec.cloud);
      for (const k of Object.keys(rec.tier_overrides)) {
        if (!allowed.has(k)) e.push(`tier_overrides.${k} is not an allowed knob`);
      }
    }
  }
  if (rec.tier && (rec.cloudflare_free_edge || rec.waf_provider === 'cloudflare')) {
    const ref = cloudflareSecretRef(rec);
    if (ref && rec.cloud === 'aws' && !/^arn:aws:secretsmanager:/.test(ref)) e.push('Cloudflare tunnel token must be a Secrets Manager ARN, never a value');
    if (ref && rec.cloud === 'gcp' && !/^(sm|gcpsm):\/\/|^projects\/[^/]+\/secrets\//.test(ref)) e.push('Cloudflare tunnel token must be a Secret Manager reference, never a value');
  }
  return e;
}

export function cloudflareSecretRef(rec) {
  return rec.secrets?.CLOUDFLARE_TUNNEL_TOKEN
    || rec.network?.cloudflare_tunnel_token_secret_arn
    || rec.gcp?.cloudflare_tunnel_token_secret_name
    || '';
}

export function resolveAwsKnobs(rec) {
  const preset = AWS_PRESETS[rec.tier];
  const compute = AWS_COMPUTE[preset.compute];
  const knobs = {
    az_count: preset.az,
    egress_mode: preset.egress,
    vpc_endpoints_mode: preset.endpoints ? 'all' : 'minimal',
    enable_waf: preset.waf,
    enable_flow_logs: preset.flowLogs,
    enable_container_insights: preset.insights,
    compute: preset.compute,
    control_plane_cpu: compute.control_plane_cpu,
    control_plane_memory: compute.control_plane_memory,
    egress_instance_type: rec.network?.egress_instance_type || 't3.small',
    enable_public_alb: true,
  };
  applyAwsOverrides(knobs, rec.tier_overrides);
  const sized = AWS_COMPUTE[knobs.compute] || AWS_COMPUTE.default;
  if (rec.tier_overrides?.control_plane_cpu === undefined) knobs.control_plane_cpu = sized.control_plane_cpu;
  if (rec.tier_overrides?.control_plane_memory === undefined) knobs.control_plane_memory = sized.control_plane_memory;
  const provider = resolveWafChoice(rec);
  const cloudflare = provider === 'cloudflare';
  const replaceIngress = cloudflare && rec.tier !== 'enterprise';
  if (rec.tier_overrides?.enable_waf === undefined && rec.tier_overrides?.waf === undefined) {
    knobs.enable_waf = provider === 'cloud_native' || (cloudflare && rec.tier === 'enterprise');
  }
  if (replaceIngress) {
    knobs.enable_public_alb = rec.tier_overrides?.enable_public_alb ?? false;
    if (rec.tier_overrides?.enable_waf === undefined && rec.tier_overrides?.waf === undefined) knobs.enable_waf = false;
  } else if (provider === 'cloud_native' && rec.tier_overrides?.enable_public_alb === undefined) {
    knobs.enable_public_alb = true;
  }
  knobs.enable_cloudflare_tunnel = cloudflare;
  knobs.waf_provider = provider;
  knobs.control_plane_outbound_via_gatekeeper = knobs.vpc_endpoints_mode === 'minimal' && knobs.egress_mode === 'dual_homed';
  return knobs;
}

export function resolveGcpKnobs(rec) {
  const preset = GCP_PRESETS[rec.tier];
  const knobs = {
    egress_mode: preset.egress,
    gatekeeper_egress_machine_type: preset.compute === 'medium' ? 'e2-medium' : 'e2-small',
    compute: preset.compute,
    logging: preset.logging,
    ledger_retention_days: preset.logging === 'deep' ? 730 : 365,
    enable_load_balancer: preset.frontDoor,
    enable_cloud_armor: preset.frontDoor,
    console_min_instances: preset.console ? 1 : 0,
    ingress_cpu_idle: !preset.ingressAlwaysCpu,
  };
  applyGcpOverrides(knobs, rec.tier_overrides);
  if (rec.tier_overrides?.gatekeeper_egress_machine_type === undefined) {
    knobs.gatekeeper_egress_machine_type = knobs.compute === 'medium' ? 'e2-medium' : 'e2-small';
  }
  if (rec.tier_overrides?.ledger_retention_days === undefined) knobs.ledger_retention_days = knobs.logging === 'deep' ? 730 : 365;
  const provider = resolveWafChoice(rec);
  const cloudflare = provider === 'cloudflare';
  const replaceIngress = cloudflare && rec.tier !== 'enterprise';
  if (rec.tier_overrides?.enable_cloud_armor === undefined && rec.tier_overrides?.frontDoor === undefined) {
    knobs.enable_cloud_armor = provider === 'cloud_native' || (cloudflare && rec.tier === 'enterprise');
  }
  if (provider === 'cloud_native' && rec.tier_overrides?.enable_load_balancer === undefined && rec.tier_overrides?.frontDoor === undefined) {
    knobs.enable_load_balancer = true;
  }
  if (replaceIngress) {
    knobs.enable_load_balancer = rec.tier_overrides?.enable_load_balancer ?? rec.tier_overrides?.frontDoor ?? false;
    if (rec.tier_overrides?.enable_cloud_armor === undefined && rec.tier_overrides?.frontDoor === undefined) knobs.enable_cloud_armor = false;
  }
  knobs.enable_cloudflare_tunnel = cloudflare;
  knobs.waf_provider = provider;
  return knobs;
}

/** Hosts the control plane may reach through the gatekeeper-egress when only the start-up interface VPC endpoints are on. */
export function controlPlaneTunnelHosts(rec) {
  const region = rec.aws?.region || 'us-east-1';
  return [
    `ecr.api.${region}.amazonaws.com`,
    `ecr.dkr.${region}.amazonaws.com`,
    `secretsmanager.${region}.amazonaws.com`,
    `logs.${region}.amazonaws.com`,
    `sts.${region}.amazonaws.com`,
    'accounts.google.com',
    'oauth2.googleapis.com',
    'openidconnect.googleapis.com',
    'login.microsoftonline.com',
    'graph.microsoft.com',
    'github.com',
    'api.github.com',
  ];
}

export function awsTierTfvars(rec, { planOnly = false } = {}) {
  if (!isTier(rec.tier)) return {};
  const k = resolveAwsKnobs(rec);
  const v = {
    az_count: k.az_count,
    egress_mode: k.egress_mode,
    enable_waf: k.enable_waf,
    enable_flow_logs: k.enable_flow_logs,
    control_plane_cpu: k.control_plane_cpu,
    control_plane_memory: k.control_plane_memory,
    egress_instance_type: k.egress_instance_type,
    vpc_endpoints_mode: k.vpc_endpoints_mode,
    enable_container_insights: k.enable_container_insights,
    enable_public_alb: k.enable_public_alb,
    enable_cloudflare_tunnel: k.enable_cloudflare_tunnel,
  };
  if (k.control_plane_outbound_via_gatekeeper) {
    v.control_plane_outbound_via_gatekeeper = true;
    // Terraform requires a non-empty allowlist whenever the control plane tunnels through the gatekeeper.
    v.control_plane_tunnel_hosts = controlPlaneTunnelHosts(rec);
  }
  if (k.enable_cloudflare_tunnel) {
    v.cloudflare_tunnel_token_secret_arn = cloudflareSecretRef(rec)
      || (planOnly ? `arn:aws:secretsmanager:${rec.aws?.region || 'us-east-1'}:${rec.aws?.account_id || '000000000000'}:secret:factory/${rec.environment || 'prod'}/CLOUDFLARE_TUNNEL_TOKEN-planonly` : '');
  }
  return v;
}

export function gcpTierVars(rec, { planOnly = false } = {}) {
  if (!isTier(rec.tier)) return {};
  const k = resolveGcpKnobs(rec);
  const v = {
    egress_mode: k.egress_mode,
    gatekeeper_egress_machine_type: k.gatekeeper_egress_machine_type,
    ledger_retention_days: k.ledger_retention_days,
    enable_load_balancer: k.enable_load_balancer,
    enable_cloud_armor: k.enable_cloud_armor,
    console_min_instances: k.console_min_instances,
    ingress_cpu_idle: k.ingress_cpu_idle,
    enable_cloudflare_tunnel: k.enable_cloudflare_tunnel,
  };
  if (k.enable_cloudflare_tunnel) {
    const ref = rec.gcp?.cloudflare_tunnel_token_secret_name
      || String(rec.secrets?.CLOUDFLARE_TUNNEL_TOKEN || '').replace(/^(sm|gcpsm):\/\//, '').replace(/^projects\/[^/]+\/secrets\//, '')
      || (planOnly ? `factory-${rec.environment || 'prod'}-CLOUDFLARE_TUNNEL_TOKEN` : '');
    v.cloudflare_tunnel_token_secret_name = ref;
  }
  return v;
}

export function estimateFor(rec) {
  if (!isTier(rec.tier)) return undefined;
  const cloudflare = resolveWafChoice(rec) === 'cloudflare';
  if (rec.cloud === 'gcp') {
    const knobs = resolveGcpKnobs(rec);
    return costOf('gcp', gcpStateFromKnobs(knobs, rec.tier, cloudflare));
  }
  const knobs = resolveAwsKnobs(rec);
  return costOf('aws', awsStateFromKnobs(knobs, rec.tier, cloudflare));
}

export function tierEstimates(cloud, cloudflare) {
  const presets = cloud === 'gcp' ? GCP_PRESETS : AWS_PRESETS;
  return Object.fromEntries(TIERS.map((tier) => [tier, costOf(cloud, withCloudflare(clone(presets[tier]), tier, cloudflare))]));
}

export function money(n) {
  return `$${Number(n).toFixed(2)}`;
}

export function tradeoffs(cloud, tier, cloudflare) {
  if (cloud === 'gcp') {
    const lines = {
      starter: [
        'Control plane and gatekeeper-ingress with CPU always allocated, warm console, Private Google Access, dual-homed gatekeeper VM (e2-small).',
        'Cloud Load Balancing, Cloud Armor, and Cloud NAT stay off. Callers use the Cloud Run service URL.',
      ],
      standard: [
        'Cloud Load Balancing and Cloud Armor in front of Cloud Run; dual-homed gatekeeper egress.',
        'Warm console stays on. Cloud NAT stays off.',
      ],
      enterprise: [
        'Cloud NAT, e2-medium gatekeeper VM, always-warm console, longer log retention.',
        'Cloud Load Balancing and Cloud Armor stay on.',
      ],
    };
    const extra = cloudflare
      ? (tier === 'enterprise'
        ? 'Cloudflare Free adds a $0/mo tunnel and edge DDoS protection; Cloud Armor stays on.'
        : 'Cloudflare Free replaces Cloud Load Balancing and Cloud Armor with the tunnel.')
      : 'Cloudflare Free edge is off.';
    return [...lines[tier], extra];
  }
  const lines = {
    starter: [
      'One availability zone, smaller control plane (0.5 vCPU), dual-homed gatekeeper egress, only the four interface VPC endpoints agents need to start.',
      'WAF, Container Insights, and flow logs stay off. Free S3/DynamoDB gateway endpoints stay on. Public ALB stays on unless Cloudflare Free is chosen.',
    ],
    standard: [
      'Two availability zones, default control-plane size, dual-homed egress, AWS WAF, Container Insights, and flow logs.',
      'Only the four interface VPC endpoints agents need to start; per-zone NAT stays off.',
    ],
    enterprise: [
      'Three availability zones, seven interface VPC endpoints per zone, a NAT gateway per zone, WAF, full observability, larger control plane (2 vCPU).',
      'The dual-homed gatekeeper host is replaced by per-zone NAT gateways.',
    ],
  };
  const extra = cloudflare
    ? (tier === 'enterprise'
      ? 'Cloudflare Free adds a $0/mo tunnel and edge DDoS protection; the public ALB and AWS WAF stay on.'
      : 'Cloudflare Free replaces the public ALB and AWS WAF with the tunnel.')
    : 'Cloudflare Free edge is off.';
  return [...lines[tier], extra];
}

export function formatCostScreen(rec, { details = false } = {}) {
  const cloud = rec.cloud === 'gcp' ? 'gcp' : 'aws';
  const provider = resolveWafChoice(rec);
  const cloudflare = provider === 'cloudflare';
  const selected = estimateFor(rec);
  const knobs = cloud === 'gcp' ? resolveGcpKnobs(rec) : resolveAwsKnobs(rec);
  const itemized = (selected?.lines || []).map((l) => `    ${l.label}: ${money(l.amount)}`);
  const lines = [
    '',
    `${cloud.toUpperCase()}  ·  ${rec.tier}  ·  WAF ${provider}${cloudflare ? ` (${CLOUDFLARE_LABEL})` : ''}`,
    `Estimated monthly infrastructure  ${money(selected.total)}`,
    rec.tier_overrides && Object.keys(rec.tier_overrides).length ? `Overrides: ${JSON.stringify(rec.tier_overrides)}` : '',
    '',
    'Itemized estimate:',
    ...itemized,
    `    Total: ${money(selected.total)}/mo`,
    '',
    COST_DISCLAIMER,
    '',
  ].filter((line, i, arr) => line !== '' || arr[i - 1] !== '');
  if (details) {
    lines.push(
      'Trade-offs:',
      ...tradeoffs(cloud, rec.tier, cloudflare).map((t) => `  - ${t}`),
      '',
      'Resolved knobs:',
      ...Object.entries(knobs).map(([k, v]) => `  ${k} = ${JSON.stringify(v)}`),
      '',
    );
  }
  return lines.join('\n');
}

export function formatTechnicalDetails(rec) {
  return formatCostScreen(rec, { details: true });
}

export function tierChoiceLabel(cloud, tier, cloudflare = false) {
  const est = tierEstimates(cloud, cloudflare)[tier];
  const name = tier[0].toUpperCase() + tier.slice(1);
  return `${name} — ~${money(est.total)}/mo · ${TIER_BLURB[tier]}`;
}

export function overrideChoices(cloud) {
  const waf = { value: 'waf', label: 'WAF / WAF provider' };
  const egress = { value: 'egress_mode', label: 'Egress mode' };
  const observability = { value: 'observability', label: 'Observability' };
  if (cloud === 'gcp') return [waf, egress, observability, { value: 'done', label: 'Done customizing' }];
  return [
    waf,
    { value: 'az_count', label: 'Availability zones (az_count)' },
    egress,
    { value: 'vpc_endpoints_mode', label: 'Private interface endpoints' },
    observability,
    { value: 'done', label: 'Done customizing' },
  ];
}

export function applyTierToRecord(rec) {
  if (!isTier(rec.tier)) return rec;
  rec.network ??= {};
  rec.waf_provider = resolveWafChoice(rec);
  rec.cloudflare_free_edge = rec.waf_provider === 'cloudflare';
  if (rec.cloud === 'gcp') rec.network.egress_mode = resolveGcpKnobs(rec).egress_mode;
  else rec.network.egress_mode = resolveAwsKnobs(rec).egress_mode;
  return rec;
}

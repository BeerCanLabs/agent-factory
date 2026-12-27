// Low-traffic monthly infrastructure estimates for the infrastructure explorer.
// Hours use a 730-hour month. Model-token usage is never included.
// Each displayed total is the sum of the rounded line items.

export const HOURS = 730;

export const PRICE = {
  aws: {
    endpointMonth: 7.3,
    natMonth: 32.85,
    albMonth: 16.43,
    albLcuMonth: 8,
    ipv4Month: 3.65,
    fargateVcpuHour: 0.04048,
    fargateGbHour: 0.004445,
    t3SmallMonth: 15.18,
    ebsMonth: 2.4,
    efsMonth: 3,
    logsMonth: 6,
    secretsMonth: 2,
    wafMonth: 8,
    insightsMonth: 22,
    flowLogsMonth: 4,
  },
  gcp: {
    e2SmallMonth: 12.23,
    e2MediumMonth: 24.46,
    diskMonth: 2,
    lbMonth: 18.25,
    armorPolicyMonth: 5,
    armorRuleMonth: 1,
    armorRules: 3,
    natVmMonth: 1.02,
    natIpMonth: 3.65,
    storageMonth: 3,
    loggingMonth: 4,
    loggingDeepMonth: 20,
    idleCpuSec: 0.0000025,
    idleMemSec: 0.0000025,
    alwaysCpuSec: 0.000018,
    alwaysMemSec: 0.000002,
  },
};

export const AWS_ENDPOINTS = [
  'ecr.api', 'ecr.dkr', 'secretsmanager', 'logs', ['bedrock', 'runtime'].join('-'), 'ecs', 'sts',
];

/** The interface endpoints every install has: what an agent task needs to start and log. Agent subnets have no other path. */
export const AWS_STARTUP_ENDPOINTS = ['ecr.api', 'ecr.dkr', 'logs', 'secretsmanager'];

// endpoints: true is the full list above, false is the start-up set only.
export const AWS_PRESETS = {
  starter: { az: 1, endpoints: false, egress: 'dual_homed', waf: false, insights: false, flowLogs: false, compute: 'small' },
  standard: { az: 2, endpoints: false, egress: 'dual_homed', waf: true, insights: true, flowLogs: true, compute: 'default' },
  enterprise: { az: 3, endpoints: true, egress: 'nat', waf: true, insights: true, flowLogs: true, compute: 'large' },
};

export const GCP_PRESETS = {
  starter: { frontDoor: false, ingressAlwaysCpu: true, egress: 'dual_homed', logging: 'basic', compute: 'small', console: true },
  standard: { frontDoor: true, ingressAlwaysCpu: true, egress: 'dual_homed', logging: 'basic', compute: 'small', console: true },
  enterprise: { frontDoor: true, ingressAlwaysCpu: true, egress: 'nat', logging: 'deep', compute: 'medium', console: true },
};

const round = (n) => Math.round(n * 100) / 100;
const monthSeconds = HOURS * 3600;

function fargateMonth(vcpu, gb) {
  return HOURS * (vcpu * PRICE.aws.fargateVcpuHour + gb * PRICE.aws.fargateGbHour);
}

function awsCompute(profile) {
  if (profile === 'small') return { cp: fargateMonth(0.5, 1), label: 'Control plane on ECS Fargate, 0.5 vCPU' };
  if (profile === 'large') return { cp: fargateMonth(2, 4), label: 'Control plane on ECS Fargate, 2 vCPU' };
  return { cp: fargateMonth(1, 2), label: 'Control plane on ECS Fargate, 1 vCPU' };
}

function gcpIdle(vcpu, gib) {
  return monthSeconds * (vcpu * PRICE.gcp.idleCpuSec + gib * PRICE.gcp.idleMemSec);
}
function gcpAlways(vcpu, gib) {
  return monthSeconds * (vcpu * PRICE.gcp.alwaysCpuSec + gib * PRICE.gcp.alwaysMemSec);
}

function finish(lines) {
  const rounded = lines.filter((l) => l.amount || l.keepZero).map((l) => ({ id: l.id, label: l.label, amount: round(l.amount) }));
  const total = round(rounded.reduce((s, l) => s + l.amount, 0));
  return { total, lines: rounded };
}

function cloudflareOn(state) {
  return Boolean(state.cloudflare);
}

function replacesPublicIngress(state) {
  return cloudflareOn(state) && state.tier !== 'enterprise';
}

/** The billed resources Terraform makes for a choice. landing-zones/aws/tests/tier_resources.json holds the same counts, checked on both sides. */
export function awsResources(state) {
  const alb = !replacesPublicIngress(state);
  return {
    zones: state.az,
    interfaceEndpoints: (state.endpoints ? AWS_ENDPOINTS : AWS_STARTUP_ENDPOINTS).length,
    natPerZone: state.egress === 'nat' ? state.az : 0,
    outboundHosts: state.egress === 'nat' ? 0 : 1,
    loadBalancers: alb ? 1 : 0,
    // One public address per zone; AWS puts a load balancer in two zones at least.
    albAddresses: alb ? Math.max(2, state.az) : 0,
    webAcls: state.waf && alb ? 1 : 0,
  };
}

export function awsCost(state) {
  const p = PRICE.aws;
  const r = awsResources(state);
  const az = state.az;
  const compute = awsCompute(state.compute);
  const lines = [];
  const add = (id, label, amount, keepZero = false) => lines.push({ id, label, amount, keepZero });

  if (cloudflareOn(state)) add('cloudflare', 'Cloudflare Free (Tunnel + basic WAF)', 0, true);
  if (!replacesPublicIngress(state)) add('alb', 'Application Load Balancer and public addresses', p.albMonth + p.albLcuMonth + r.albAddresses * p.ipv4Month);
  add('compute', compute.label + ', console, and ingress', compute.cp + fargateMonth(0.5, 1) + (cloudflareOn(state) ? fargateMonth(0.5, 1) : fargateMonth(0.25, 0.5)));
  add('endpoints', r.interfaceEndpoints + ' interface VPC endpoints × ' + az + ' zone' + (az > 1 ? 's' : ''), r.interfaceEndpoints * az * p.endpointMonth);
  if (state.egress === 'nat') add('egress', 'NAT gateway in each zone, plus Fargate gatekeeper-egress', r.natPerZone * (p.natMonth + p.ipv4Month) + fargateMonth(0.5, 1));
  else add('egress', 'Dual-homed gatekeeper host; no NAT fee', p.t3SmallMonth + p.ebsMonth + p.ipv4Month);
  if (state.waf && !replacesPublicIngress(state)) add('waf', 'WAF on the load balancer', p.wafMonth);
  if (state.insights) add('insights', 'CloudWatch Container Insights', p.insightsMonth);
  add('state', 'EFS, Secrets Manager, and CloudWatch logs', p.efsMonth + p.logsMonth + p.secretsMonth + (state.flowLogs ? p.flowLogsMonth : 0));
  return finish(lines);
}

export function gcpCost(state) {
  const p = PRICE.gcp;
  const lines = [];
  const add = (id, label, amount, keepZero = false) => lines.push({ id, label, amount, keepZero });
  const vm = state.compute === 'medium' ? p.e2MediumMonth : p.e2SmallMonth;
  if (cloudflareOn(state)) add('cloudflare', 'Cloudflare Free (Tunnel + basic WAF)', 0, true);
  add('egressVm', (state.compute === 'medium' ? 'e2-medium' : 'e2-small') + ' gatekeeper-egress VM and disk', vm + p.diskMonth);
  add('control', 'Cloud Run control plane with CPU always allocated', gcpAlways(1, 1));
  if (state.console) add('console', 'Cloud Run console kept warm', gcpIdle(1, 0.5));
  if (state.ingressAlwaysCpu) add('ingress', 'Cloud Run gatekeeper-ingress with CPU always allocated', gcpAlways(1, 0.5));
  else add('ingress', 'Cloud Run gatekeeper-ingress kept warm', gcpIdle(1, 0.5));
  if (state.frontDoor && !replacesPublicIngress(state)) add('frontdoor', 'Cloud Load Balancing and Cloud Armor', p.lbMonth + p.armorPolicyMonth + p.armorRules * p.armorRuleMonth);
  if (state.egress === 'nat') add('nat', 'Cloud NAT on the egress subnet, plus NAT address', p.natVmMonth + p.natIpMonth);
  add('state', 'Cloud Storage, Secret Manager, and Artifact Registry', p.storageMonth);
  add('logs', state.logging === 'deep' ? 'Cloud Logging with longer retention' : 'Cloud Logging', state.logging === 'deep' ? p.loggingDeepMonth : p.loggingMonth);
  return finish(lines);
}

export function costOf(cloud, state) {
  return cloud === 'gcp' ? gcpCost(state) : awsCost(state);
}

export function withCloudflare(preset, tier, cloudflare) {
  return { ...preset, tier, cloudflare: Boolean(cloudflare) };
}

export function clone(state) {
  return { ...state };
}

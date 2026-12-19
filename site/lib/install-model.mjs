// Low-traffic monthly infrastructure estimates for the public install-tiers page.
// LLM token usage is excluded. Prices are us-east-1 / us-central1 list prices, rounded.

export const HOURS = 730;

export const AWS_PRICES = {
  endpointMonth: 7.3, // $0.01 per interface endpoint per AZ-hour
  natMonth: 32.85, // $0.045 per NAT gateway-hour
  albMonth: 16.43, // $0.0225 per ALB-hour
  wafInsightsMonth: 30, // WAF web ACL + managed rules + Container Insights, low traffic
  dualHomedHostMonth: 16.2, // t3.small gatekeeper-egress host + disk, dual_homed default
  natEgressTaskMonth: 18.02, // 0.5 vCPU / 1 GiB Fargate task used when egress_mode = nat
  s3DynamoEndpointsMonth: 0, // S3 and DynamoDB gateway endpoints have no hourly charge
};

export const AWS_COMPUTE = {
  lean: { controlPlane: 18.02, console: 12.4, ingress: 9.01, storageLogs: 18.4 },
  standard: { controlPlane: 36.03, console: 18.02, ingress: 9.01, storageLogs: 28.11 },
  roomy: { controlPlane: 72.06, console: 36.03, ingress: 18.02, storageLogs: 42.5 },
};

export const AWS_TIERS = {
  starter: { az: 1, endpoints: false, egress: 'dual_homed', waf: false, insights: false, compute: 'lean' },
  standard: { az: 2, endpoints: false, egress: 'dual_homed', waf: true, insights: true, compute: 'standard' },
  enterprise: { az: 3, endpoints: true, egress: 'nat', waf: true, insights: true, compute: 'roomy' },
};

export const AWS_DEFAULT = { az: 2, endpoints: true, egress: 'dual_homed', waf: true, insights: true, compute: 'standard' };

export const GCP_TIERS = {
  starter: { lb: false, warm: false, egress: 'dual_homed', privateApis: true, logging: 'basic', compute: 'lean' },
  standard: { lb: true, warm: true, egress: 'dual_homed', privateApis: true, logging: 'basic', compute: 'standard' },
  enterprise: { lb: true, warm: true, egress: 'nat', privateApis: true, logging: 'full', compute: 'roomy' },
};

export const GCP_DEFAULT = GCP_TIERS.standard;

function money(n) {
  return Math.round(n * 100) / 100;
}

export function awsEndpointsMonth(az, on) {
  return on ? money(9 * AWS_PRICES.endpointMonth * az) : 0;
}

export function estimateAws(state) {
  const compute = AWS_COMPUTE[state.compute] || AWS_COMPUTE.standard;
  const lines = [];
  const add = (id, label, amount, on = true) => {
    lines.push({ id, label, amount: money(amount), on });
  };

  add('alb', 'Application Load Balancer (HTTPS front door)', AWS_PRICES.albMonth, true);
  add('compute', 'Control plane, console, and gatekeeper-ingress compute', compute.controlPlane + compute.console + compute.ingress, true);
  add('storage', 'Ledger disk, object storage, secrets, and baseline logs', compute.storageLogs, true);
  add('s3dyn', 'S3 and DynamoDB gateway endpoints (no hourly fee)', AWS_PRICES.s3DynamoEndpointsMonth, true);

  if (state.endpoints) {
    add('endpoints', 'Nine private interface endpoints × ' + state.az + ' AZ', awsEndpointsMonth(state.az, true), true);
  } else {
    add('endpoints', 'Private interface endpoints (OFF — AWS APIs over HTTPS)', 0, false);
  }

  if (state.egress === 'nat') {
    add('egress', 'Dedicated NAT gateway × ' + state.az + ' AZ, plus the egress task', AWS_PRICES.natMonth * state.az + AWS_PRICES.natEgressTaskMonth, true);
  } else {
    add('egress', 'dual_homed gatekeeper host (no NAT gateway fee)', AWS_PRICES.dualHomedHostMonth, true);
  }

  if (state.waf || state.insights) {
    const amount = (state.waf ? 12 : 0) + (state.insights ? 18 : 0);
    add('observe', (state.waf ? 'WAF' : 'WAF off') + ' and ' + (state.insights ? 'Container Insights / flow logs' : 'basic logs only'), amount, true);
  } else {
    add('observe', 'WAF and Container Insights (OFF)', 0, false);
  }

  if (state.az >= 2) add('multiaz', 'Extra AZ networking (subnets, mounts, cross-AZ headroom)', state.az === 3 ? 14.2 : 6.8, true);
  else add('multiaz', 'Single availability zone (planned knob)', 0, true);

  const total = money(lines.reduce((s, l) => s + l.amount, 0));
  return { total, lines, cloud: 'aws' };
}

export function estimateGcp(state) {
  const lines = [];
  const add = (id, label, amount, on = true) => {
    lines.push({ id, label, amount: money(amount), on });
  };

  const compute = {
    lean: { run: 26.4, vm: 12.23, disk: 2.0, secrets: 4.2 },
    standard: { run: 18.8, vm: 12.23, disk: 2.0, secrets: 4.4 },
    roomy: { run: 32.5, vm: 24.46, disk: 4.0, secrets: 8.1 },
  }[state.compute] || { run: 22.6, vm: 12.23, disk: 2.0, secrets: 5.4 };

  add('run', state.warm ? 'Cloud Run kept warm (min instances = 1 on core services)' : 'Cloud Run: control plane stays up; other services scaled toward zero (planned)', compute.run, true);
  add('vm', 'gatekeeper-egress VM (' + (state.compute === 'roomy' ? 'larger machine' : 'e2-small') + ')', compute.vm, true);
  add('disk', 'Boot disk, Artifact Registry, Secret Manager, and buckets', compute.disk + compute.secrets, true);

  if (state.lb) add('lb', 'HTTPS load balancer and Cloud Armor front door', 18.25 + 4.93, true);
  else add('lb', 'Load balancer and Cloud Armor (OFF — planned cheaper front door)', 0, false);

  if (state.egress === 'nat') add('egress', 'Cloud NAT on the egress subnet only', 4.7, true);
  else add('egress', 'dual_homed gatekeeper NIC and static IP (no Cloud NAT)', 3.65, true);

  if (state.privateApis) add('private', 'Private Google Access for Google APIs', 0, true);
  else add('private', 'Google APIs over public HTTPS (planned trade-off)', 0, false);

  if (state.logging === 'full') add('logs', 'Fuller Cloud Logging, metrics, and uptime checks', 24.2, true);
  else add('logs', 'Baseline Cloud Logging', 4.8, true);

  if (state.compute === 'roomy') add('ha', 'Enterprise headroom: extra Armor rules and a second-zone plan', 32.6, true);

  const total = money(lines.reduce((s, l) => s + l.amount, 0));
  return { total, lines, cloud: 'gcp' };
}

export function formatUsd(n) {
  const v = money(n);
  const sign = v < 0 ? '-' : '';
  const abs = Math.abs(v);
  return sign + '$' + (Number.isInteger(abs) ? String(abs) : abs.toFixed(2));
}

export function awsGainTradeoff(tier, state) {
  if (tier === 'starter') {
    return {
      gain: 'Lowest monthly infrastructure bill. One zone, public HTTPS to AWS APIs, no WAF bundle, and the cheaper dual_homed egress host. Enough to wake a first agent without a ~$300/month floor.',
      tradeoff: 'A single zone outage takes the factory down. AWS API calls leave the VPC over HTTPS. The load balancer is more exposed without WAF. az_count = 1 is a planned installer knob; today the landing zone accepts only 2 or 3.',
    };
  }
  if (tier === 'enterprise') {
    return {
      gain: 'Three zones, private interface endpoints in every zone, a NAT gateway per zone, WAF, and fuller observability. Built for teams that cannot skip multi-AZ resilience or private AWS API paths.',
      tradeoff: 'Highest monthly infrastructure bill. You pay for unused spare capacity so a zone loss or a stricter compliance review does not force a rebuild.',
    };
  }
  if (tier === 'standard') {
    return {
      gain: 'Two zones for the load balancer and tasks, WAF on the front door, and the default dual_homed egress host. A growing team gets resilience without the private-endpoint bill.',
      tradeoff: 'AWS APIs still travel over HTTPS unless you turn private endpoints on. dual_homed egress still sits in one zone, so internet egress is not multi-AZ until you switch to NAT.',
    };
  }
  return {
    gain: state.endpoints
      ? 'Private AWS API paths are on, so agents and tasks can reach ECR, secrets, logs, and related services without traversing the public internet.'
      : 'You are shaping a custom mix. Watch the diagram: dimmed boxes are not provisioned in this combination.',
    tradeoff: state.az === 1
      ? 'One zone is cheaper and is not offered by the current az_count setting.'
      : 'Custom mixes can combine knobs the installer does not yet expose as a named tier.',
  };
}

export function gcpGainTradeoff(tier, state) {
  if (tier === 'starter') {
    return {
      gain: 'Cloud Run stays cheap at low traffic, Google APIs stay on Private Google Access, and the dual_homed egress VM avoids a Cloud NAT. Aimed at a first factory for a small team.',
      tradeoff: 'Skipping the HTTPS load balancer and Cloud Armor is a planned cheaper front door; today’s landing zone expects the load balancer once hostnames are set. Scale-to-zero on core services is also planned: control plane, console, and ingress currently keep min instances at 1.',
    };
  }
  if (tier === 'enterprise') {
    return {
      gain: 'Load balancer and Cloud Armor stay on, Cloud NAT replaces the dual-homed public NIC, logging is fuller, and compute has more headroom. Closer to what a compliance-minded team asks for.',
      tradeoff: 'You pay for always-warm services, NAT, and richer logs even when agents are asleep. Cloud Run is regional, so this is not the same as three AWS availability zones.',
    };
  }
  return {
    gain: 'This matches today’s GCP default shape: regional Cloud Run, load balancer with Cloud Armor, Private Google Access, and dual_homed egress.',
    tradeoff: 'Core Cloud Run services stay warm. Egress still depends on one VM in one zone unless you switch to Cloud NAT.',
  };
}

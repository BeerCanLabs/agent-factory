import {
  AWS_TIERS, GCP_TIERS, awsGainTradeoff, estimateAws, estimateGcp, formatUsd, gcpGainTradeoff,
} from './install-model.mjs';

const AWS_LEVERS = [
  {
    id: 'az', kind: 'choice', label: 'Availability zones', key: 'az',
    options: [
      { value: 1, title: '1 zone', badge: 'planned', note: 'az_count = 1 is planned. Today the landing zone accepts only 2 or 3.' },
      { value: 2, title: '2 zones', badge: 'today', note: 'az_count default. Load balancer, tasks, disk mounts, and endpoints span two zones.' },
      { value: 3, title: '3 zones', badge: 'today', note: 'az_count = 3 adds a third zone for subnets, mounts, and endpoints.' },
    ],
    explain: 'More zones keep the front door and stored ledger reachable when one zone fails. The control plane is still one task: recovery is a restart in a surviving zone, not active-active.',
    off: 'A single zone is cheaper and is a planned installer knob. Today you cannot set az_count to 1.',
  },
  {
    id: 'endpoints', kind: 'toggle', label: 'Private interface endpoints', key: 'endpoints',
    badge: 'today',
    explain: 'Nine interface endpoints (ecr.api, ecr.dkr, secretsmanager, logs, bedrock-runtime, ecs, monitoring, ssm, sts) keep AWS API calls inside the VPC. About $7.30 per endpoint per zone each month: $131.40 across 2 zones, about $65.70 in 1 zone. Gateway endpoints for S3 and DynamoDB stay on and cost $0 per hour.',
    off: 'When off, those AWS APIs are reached over HTTPS. That is cheaper, and the traffic leaves the private path. Turning the nine endpoints off is a planned installer choice; the landing zone creates them today.',
    plannedOff: true,
  },
  {
    id: 'egress', kind: 'choice', label: 'Outbound egress', key: 'egress',
    options: [
      { value: 'dual_homed', title: 'dual_homed host', badge: 'today', note: 'Default. The gatekeeper-egress host has a second network card and a public address. No NAT gateway fee.' },
      { value: 'nat', title: 'NAT per zone', badge: 'today', note: 'egress_mode = nat. One dedicated NAT gateway per zone, about $32.85 per zone each month, plus data processing.' },
    ],
    explain: 'dual_homed is the cheaper default and already exists. NAT per zone costs more and keeps egress alive if one zone (or the single dual_homed host) fails.',
    off: 'dual_homed pins internet egress to one host in the first zone. Other zones borrow that path.',
  },
  {
    id: 'waf', kind: 'toggle', label: 'WAF on the load balancer', key: 'waf',
    badge: 'today',
    explain: 'enable_waf defaults to on. AWS WAF sits on the load balancer with managed common, known-bad-inputs, and IP-reputation rules.',
    off: 'Without WAF the HTTPS front door still requires sign-in, but it loses that managed filter against common web attacks.',
  },
  {
    id: 'insights', kind: 'toggle', label: 'Container Insights and flow logs', key: 'insights',
    badge: 'today',
    explain: 'Container Insights is enabled on the cluster today. enable_flow_logs defaults to on and writes VPC flow logs. Together with WAF this bundle is about $30/month at low traffic.',
    off: 'You still get basic task logs. You lose richer container metrics and VPC flow records. Turning Insights off is planned; the cluster enables it today.',
    plannedOff: true,
  },
  {
    id: 'compute', kind: 'choice', label: 'Compute sizing', key: 'compute',
    options: [
      { value: 'lean', title: 'Lean', badge: 'today', note: 'Smaller control plane (control_plane_cpu can be 512). Fine for a quiet first factory.' },
      { value: 'standard', title: 'Standard', badge: 'today', note: 'Default control_plane_cpu = 1024 (1 vCPU) and 2048 MiB, after 0.5 vCPU proved tight under fleet load.' },
      { value: 'roomy', title: 'Roomy', badge: 'today', note: 'Larger control plane and console tasks for a busy operator team.' },
    ],
    explain: 'The control plane stays on so the ledger has one writer. Agent tasks still start from zero when work arrives.',
    off: 'Lean sizing saves money and leaves less spare CPU when many operators and agents are active.',
  },
];

const GCP_LEVERS = [
  {
    id: 'lb', kind: 'toggle', label: 'Load balancer and Cloud Armor', key: 'lb',
    badge: 'today',
    explain: 'The GCP landing zone puts an HTTPS load balancer in front of Cloud Run and attaches a Cloud Armor policy. ingress_mode decides who may reach that front door.',
    off: 'A cheaper front door that uses Cloud Run URLs directly is planned. Today a named install expects the load balancer once hostnames are set.',
    plannedOff: true,
  },
  {
    id: 'warm', kind: 'toggle', label: 'Keep core Cloud Run services warm', key: 'warm',
    badge: 'today',
    explain: 'Control plane, console, and gatekeeper-ingress currently set min_instance_count = 1 so the ledger writer and Discord presence do not cold-start.',
    off: 'Scaling those services toward zero is planned for a Starter bill. Agent jobs already scale to zero.',
    plannedOff: true,
  },
  {
    id: 'egress', kind: 'choice', label: 'Outbound egress', key: 'egress',
    options: [
      { value: 'dual_homed', title: 'dual_homed VM', badge: 'today', note: 'Default. The gatekeeper-egress VM has a second NIC in an edge VPC and a static external IP. No Cloud NAT.' },
      { value: 'nat', title: 'Cloud NAT', badge: 'today', note: 'egress_mode = nat. Cloud NAT is scoped only to the egress subnet. The VM keeps no public IP.' },
    ],
    explain: 'dual_homed already exists and is cheaper. Cloud NAT is the enterprise path: one private VM, NAT only on the egress subnet.',
    off: 'dual_homed depends on one VM in one zone. Cloud NAT still uses that VM, but removes its public address.',
  },
  {
    id: 'privateApis', kind: 'toggle', label: 'Private Google Access', key: 'privateApis',
    badge: 'today',
    explain: 'Private Google Access and the private.googleapis.com address keep Google API calls inside the VPC. Agents are firewalled so they cannot wander onto the public internet.',
    off: 'Sending Google APIs over public HTTPS is a planned trade-off. The landing zone keeps Private Google Access on today.',
    plannedOff: true,
  },
  {
    id: 'logging', kind: 'choice', label: 'Logging and observability', key: 'logging',
    options: [
      { value: 'basic', title: 'Baseline logs', badge: 'today', note: 'Cloud Logging is enabled with the project APIs. Enough to see service logs.' },
      { value: 'full', title: 'Fuller observability', badge: 'planned', note: 'Richer metrics, uptime checks, and longer log retention for an enterprise review.' },
    ],
    explain: 'Logs tell you why a wake failed. Fuller observability costs more and is aimed at teams that must prove what happened.',
    off: 'Baseline logs keep the bill small. You may need the cloud console to reconstruct an incident.',
  },
  {
    id: 'compute', kind: 'choice', label: 'Compute sizing', key: 'compute',
    options: [
      { value: 'lean', title: 'Lean', badge: 'today', note: 'Smaller Cloud Run footprints and the default e2-small egress VM.' },
      { value: 'standard', title: 'Standard', badge: 'today', note: 'Today’s defaults: 1 vCPU control plane, warm core services, e2-small egress VM.' },
      { value: 'roomy', title: 'Roomy', badge: 'planned', note: 'More CPU headroom and a larger egress VM for a busy factory.' },
    ],
    explain: 'Cloud Run is regional. Extra size helps busy consoles and control-plane work; it does not add AWS-style zone counts.',
    off: 'Lean sizing is enough for a first factory and leaves less spare capacity.',
  },
];

const state = {
  cloud: 'aws',
  tier: 'standard',
  aws: { ...AWS_TIERS.standard },
  gcp: { ...GCP_TIERS.standard },
};

function badgeHtml(kind) {
  return kind === 'planned'
    ? '<span class="chip warn">Planned (Tiered Installer)</span>'
    : '<span class="chip good">Available Today</span>';
}

function currentAws() { return state.aws; }
function currentGcp() { return state.gcp; }

function applyTier(tier) {
  state.tier = tier;
  state.aws = { ...AWS_TIERS[tier] };
  state.gcp = { ...GCP_TIERS[tier] };
}

function nodeState(on, extra) {
  return { on: !!on, extra: extra || '' };
}

function awsNodes(s) {
  const zones = [];
  for (let i = 1; i <= 3; i++) zones.push({ id: 'az' + i, label: 'Zone ' + i, on: i <= s.az });
  return [
    { id: 'users', label: 'Users / CDN', on: true },
    { id: 'ingress', label: s.waf ? 'Load balancer + WAF' : 'Load balancer (WAF OFF)', on: true, dim: !s.waf },
    { id: 'zones', label: s.az + (s.az > 1 ? ' zones' : ' zone'), on: true, zones },
    { id: 'cp', label: 'Control plane', on: true },
    { id: 'console', label: 'Console', on: true },
    { id: 'gk', label: 'Gatekeepers', on: true },
    { id: 'agents', label: 'Agent runtime', on: true },
    { id: 'store', label: 'Storage / ledger / secrets', on: true },
    { id: 'egress', label: s.egress === 'nat' ? 'NAT gateway per zone' : 'dual_homed gatekeeper', on: true },
    { id: 'apis', label: s.endpoints ? 'Private VPC endpoints' : 'HTTPS to AWS APIs', on: true, dim: !s.endpoints },
    { id: 'obs', label: s.insights ? 'Insights and flow logs' : 'Observability OFF', on: s.insights },
  ];
}

function gcpNodes(s) {
  return [
    { id: 'users', label: 'Users / CDN', on: true },
    { id: 'ingress', label: s.lb ? 'Load balancer + Cloud Armor' : 'Load balancer OFF', on: s.lb },
    { id: 'zones', label: 'Regional Cloud Run', on: true, zones: [{ id: 'region', label: 'Region (multi-zone service)', on: true }] },
    { id: 'cp', label: s.warm ? 'Control plane (warm)' : 'Control plane', on: true },
    { id: 'console', label: s.warm ? 'Console (warm)' : 'Console (can sleep)', on: true, dim: !s.warm },
    { id: 'gk', label: 'Gatekeepers', on: true },
    { id: 'agents', label: 'Agent jobs (scale to zero)', on: true },
    { id: 'store', label: 'Buckets / secrets / state', on: true },
    { id: 'egress', label: s.egress === 'nat' ? 'Cloud NAT' : 'dual_homed gatekeeper', on: true },
    { id: 'apis', label: s.privateApis ? 'Private Google Access' : 'HTTPS to Google APIs', on: true, dim: !s.privateApis },
    { id: 'obs', label: s.logging === 'full' ? 'Full logging' : 'Baseline logging', on: true, dim: s.logging !== 'full' },
  ];
}

function svgMap(nodes, title) {
  const w = 900, h = 430;
  const box = (x, y, bw, bh, label, on, dim) => {
    const cls = !on ? 'off' : dim ? 'dim' : 'on';
    const status = !on ? 'OFF / Not provisioned' : dim ? 'Reduced' : 'On';
    return '<g class="node ' + cls + '"><rect x="' + x + '" y="' + y + '" width="' + bw + '" height="' + bh + '" rx="6"/>' +
      '<text x="' + (x + bw / 2) + '" y="' + (y + 22) + '" text-anchor="middle">' + label + '</text>' +
      '<text class="st" x="' + (x + bw / 2) + '" y="' + (y + 40) + '" text-anchor="middle">' + status + '</text></g>';
  };
  const zones = nodes.find((n) => n.zones)?.zones || [];
  let z = '';
  const zoneW = zones.length === 1 ? 820 : 260;
  zones.forEach((zn, i) => {
    z += box(40 + i * 280, 148, zoneW, 56, zn.label, zn.on, false);
  });
  return '<svg viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="' + title + ' architecture">' +
    box(40, 24, 260, 56, nodes[0].label, nodes[0].on, nodes[0].dim) +
    box(320, 24, 260, 56, nodes[1].label, nodes[1].on, nodes[1].dim) +
    box(600, 24, 260, 56, nodes[2].label, true, false) +
    z +
    box(40, 228, 195, 56, nodes[3].label, nodes[3].on, nodes[3].dim) +
    box(250, 228, 195, 56, nodes[4].label, nodes[4].on, nodes[4].dim) +
    box(460, 228, 195, 56, nodes[5].label, nodes[5].on, nodes[5].dim) +
    box(670, 228, 190, 56, nodes[6].label, nodes[6].on, nodes[6].dim) +
    box(40, 308, 260, 56, nodes[7].label, nodes[7].on, nodes[7].dim) +
    box(320, 308, 260, 56, nodes[8].label, nodes[8].on, nodes[8].dim) +
    box(600, 308, 260, 56, nodes[9].label, nodes[9].on, nodes[9].dim) +
    box(320, 372, 260, 50, nodes[10].label, nodes[10].on, nodes[10].dim) +
    '</svg>';
}

function stackHtml(nodes) {
  return nodes.map((n) => {
    const off = n.on === false;
    return '<li class="' + (off ? 'off' : n.dim ? 'dim' : 'on') + '"><b>' + n.label + '</b><span>' + (off ? 'OFF / Not provisioned' : n.dim ? 'Reduced' : 'On') + '</span></li>';
  }).join('');
}

function leverDelta(cloud, key, next) {
  const cur = cloud === 'aws' ? estimateAws(state.aws).total : estimateGcp(state.gcp).total;
  const copy = cloud === 'aws' ? { ...state.aws, [key]: next } : { ...state.gcp, [key]: next };
  const nxt = cloud === 'aws' ? estimateAws(copy).total : estimateGcp(copy).total;
  return nxt - cur;
}

function renderLevers(cloud) {
  const levers = cloud === 'aws' ? AWS_LEVERS : GCP_LEVERS;
  const s = cloud === 'aws' ? state.aws : state.gcp;
  return levers.map((lv) => {
    let controls = '';
    if (lv.kind === 'toggle') {
      const on = !!s[lv.key];
      const delta = leverDelta(cloud, lv.key, !on);
      const badge = (!on && lv.plannedOff) ? 'planned' : lv.badge;
      controls = '<button type="button" class="toggle" data-cloud="' + cloud + '" data-key="' + lv.key + '" data-toggle="1" aria-pressed="' + on + '">' + (on ? 'On' : 'Off') + '</button>' +
        '<span class="delta">' + (delta > 0 ? '+' : '') + formatUsd(delta) + '/mo if flipped</span>' + badgeHtml(badge);
    } else {
      controls = lv.options.map((op) => {
        const pressed = String(s[lv.key]) === String(op.value);
        const delta = pressed ? 0 : leverDelta(cloud, lv.key, op.value);
        return '<span class="opt"><button type="button" class="choice" data-cloud="' + cloud + '" data-key="' + lv.key + '" data-value="' + op.value + '" aria-pressed="' + pressed + '">' +
          op.title + '</button>' + (pressed ? '' : '<span class="delta">' + (delta > 0 ? '+' : '') + formatUsd(delta) + '/mo</span>') + badgeHtml(op.badge) + '</span>';
      }).join('');
    }
    const off = lv.kind === 'toggle' ? !s[lv.key] : false;
    return '<article class="lever"><header><h3>' + lv.label + '</h3><div class="lever-controls">' + controls + '</div></header>' +
      '<p>' + lv.explain + '</p><p class="muted">' + (off ? lv.off : lv.off) + '</p></article>';
  }).join('');
}

function renderLines(est) {
  return est.lines.map((l) => '<tr><td>' + l.label + '</td><td>' + formatUsd(l.amount) + '</td><td>' + (l.on ? 'On' : 'OFF / Not provisioned') + '</td></tr>').join('');
}

function setPressed(selector, attr, value) {
  document.querySelectorAll(selector).forEach((el) => {
    el.setAttribute('aria-pressed', String(el.getAttribute(attr) === String(value)));
  });
}

function render() {
  const awsEst = estimateAws(state.aws);
  const gcpEst = estimateGcp(state.gcp);
  const compare = state.cloud === 'compare';
  const awsMap = document.getElementById('map-aws');
  const gcpMap = document.getElementById('map-gcp');
  awsMap.innerHTML = svgMap(awsNodes(state.aws), 'AWS');
  gcpMap.innerHTML = svgMap(gcpNodes(state.gcp), 'GCP');
  document.getElementById('stack-aws').innerHTML = stackHtml(awsNodes(state.aws));
  document.getElementById('stack-gcp').innerHTML = stackHtml(gcpNodes(state.gcp));

  document.querySelector('[data-map="aws"]').hidden = state.cloud === 'gcp';
  document.querySelector('[data-map="gcp"]').hidden = state.cloud === 'aws';
  document.getElementById('maps').classList.toggle('compare', compare);

  document.getElementById('levers-aws').hidden = state.cloud === 'gcp';
  document.getElementById('levers-gcp').hidden = state.cloud === 'aws';
  document.getElementById('levers-aws').innerHTML = renderLevers('aws');
  document.getElementById('levers-gcp').innerHTML = renderLevers('gcp');

  const totalEl = document.getElementById('cost-total');
  const cap = document.getElementById('cost-caption');
  if (compare) {
    totalEl.innerHTML = formatUsd(awsEst.total) + '<span> AWS</span> · ' + formatUsd(gcpEst.total) + '<span> GCP</span>';
    cap.textContent = 'Side-by-side · low-traffic monthly infrastructure · excludes LLM tokens';
    document.getElementById('cost-lines').innerHTML =
      '<tr><td colspan="3"><b>AWS</b></td></tr>' + renderLines(awsEst) +
      '<tr><td colspan="3"><b>GCP</b></td></tr>' + renderLines(gcpEst);
  } else if (state.cloud === 'gcp') {
    totalEl.innerHTML = formatUsd(gcpEst.total) + '<span>/mo</span>';
    cap.textContent = 'GCP ' + state.tier + ' · low-traffic infrastructure only · excludes LLM tokens';
    document.getElementById('cost-lines').innerHTML = renderLines(gcpEst);
  } else {
    totalEl.innerHTML = formatUsd(awsEst.total) + '<span>/mo</span>';
    cap.textContent = 'AWS ' + state.tier + ' · low-traffic infrastructure only · excludes LLM tokens';
    document.getElementById('cost-lines').innerHTML = renderLines(awsEst);
  }

  const awsCopy = awsGainTradeoff(state.tier, state.aws);
  const gcpCopy = gcpGainTradeoff(state.tier, state.gcp);
  if (compare) {
    document.getElementById('gain-copy').textContent = 'AWS: ' + awsCopy.gain + ' GCP: ' + gcpCopy.gain;
    document.getElementById('trade-copy').textContent = 'AWS: ' + awsCopy.tradeoff + ' GCP: ' + gcpCopy.tradeoff;
  } else if (state.cloud === 'gcp') {
    document.getElementById('gain-copy').textContent = gcpCopy.gain;
    document.getElementById('trade-copy').textContent = gcpCopy.tradeoff;
  } else {
    document.getElementById('gain-copy').textContent = awsCopy.gain;
    document.getElementById('trade-copy').textContent = awsCopy.tradeoff;
  }

  setPressed('[data-cloud].seg-btn', 'data-cloud', state.cloud);
  setPressed('[data-tier]', 'data-tier', state.tier);
}

function onClick(ev) {
  const btn = ev.target.closest('button');
  if (!btn) return;
  if (btn.dataset.cloud && btn.classList.contains('seg-btn')) {
    state.cloud = btn.dataset.cloud;
    render();
    return;
  }
  if (btn.dataset.tier) {
    applyTier(btn.dataset.tier);
    render();
    return;
  }
  if (btn.dataset.toggle) {
    const cloud = btn.dataset.cloud;
    const key = btn.dataset.key;
    state[cloud][key] = !state[cloud][key];
    state.tier = 'custom';
    render();
    return;
  }
  if (btn.dataset.key && btn.dataset.value) {
    const cloud = btn.dataset.cloud;
    const key = btn.dataset.key;
    const raw = btn.dataset.value;
    state[cloud][key] = key === 'az' ? Number(raw) : raw;
    state.tier = 'custom';
    render();
  }
}

document.addEventListener('click', onClick);
render();

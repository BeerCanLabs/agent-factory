// Interactive architecture explorer for /infrastructure/.
import { AWS_PRESETS, GCP_PRESETS, clone, costOf, withCloudflare } from './install-cost.mjs';

const AWS_LEVERS = [
  { key: 'az', kind: 'choice', label: 'Availability zones', options: [
    { value: 1, title: '1 zone', badge: 'planned', note: 'az_count = 1 is planned. Today the landing zone accepts only 2 or 3.' },
    { value: 2, title: '2 zones', badge: 'today', note: 'az_count default. The load balancer, tasks, and endpoints span two zones.' },
    { value: 3, title: '3 zones', badge: 'today', note: 'az_count = 3 adds a third zone.' },
  ], explain: 'More zones keep the front door reachable when one zone fails. The control plane is still one task: recovery is a restart, not active-active.', off: 'A single zone is cheaper and is not offered by today’s az_count setting.' },
  { key: 'endpoints', kind: 'toggle', label: 'Private interface endpoints', badge: 'today', plannedOff: true, explain: 'Nine interface endpoints keep AWS API calls inside the VPC: ecr.api, ecr.dkr, secretsmanager, logs, bedrock-runtime, ecs, monitoring, ssm, and sts. About $7.30 per endpoint per zone each month. S3 and DynamoDB gateway endpoints stay on and have no hourly fee.', off: 'When off, those AWS APIs travel over HTTPS. Turning the nine endpoints off is a planned installer choice; the landing zone creates them today.' },
  { key: 'egress', kind: 'choice', label: 'Outbound egress', options: [
    { value: 'dual_homed', title: 'dual_homed host', badge: 'today', note: 'Default. No NAT gateway fee.' },
    { value: 'nat', title: 'NAT per zone', badge: 'today', note: 'egress_mode = nat. About $32.85 per zone each month, plus data processing.' },
  ], explain: 'dual_homed already exists and is cheaper. NAT per zone costs more and keeps egress alive if one zone fails.', off: 'dual_homed pins internet egress to one host in the first zone.' },
  { key: 'waf', kind: 'toggle', label: 'WAF on the load balancer', badge: 'today', explain: 'enable_waf defaults to on and attaches managed common, known-bad-inputs, and IP-reputation rules.', off: 'Without WAF the HTTPS front door still requires sign-in, but it loses that managed filter.' },
  { key: 'insights', kind: 'toggle', label: 'Container Insights', badge: 'today', plannedOff: true, explain: 'Container Insights is enabled on the cluster today and is part of the roughly $30/month WAF-and-observability bundle.', off: 'You still get basic task logs. Turning Insights off is planned.' },
  { key: 'flowLogs', kind: 'toggle', label: 'VPC flow logs', badge: 'today', explain: 'enable_flow_logs defaults to on and writes VPC flow logs to CloudWatch.', off: 'Without flow logs you lose a record of accepted and rejected VPC traffic.' },
  { key: 'compute', kind: 'choice', label: 'Compute sizing', options: [
    { value: 'small', title: 'Lean', badge: 'today', note: 'Smaller control plane. Fine for a quiet first factory.' },
    { value: 'default', title: 'Standard', badge: 'today', note: 'Default control_plane_cpu = 1024.' },
    { value: 'large', title: 'Roomy', badge: 'today', note: 'Larger control plane for a busy operator team.' },
  ], explain: 'The control plane stays on so the ledger has one writer. Agent tasks still start from zero.', off: 'Lean sizing saves money and leaves less spare CPU.' },
];

const GCP_LEVERS = [
  { key: 'frontDoor', kind: 'toggle', label: 'Load balancer and Cloud Armor', badge: 'today', plannedOff: true, explain: 'A named GCP install puts Cloud Load Balancing and Cloud Armor in front of Cloud Run. ingress_mode decides who may reach that front door.', off: 'Skipping the load balancer is a planned cheaper front door. Today a named install expects it once hostnames are set.' },
  { key: 'console', kind: 'toggle', label: 'Keep the console warm', badge: 'today', explain: 'enable_console is opt-in. A warm console avoids a cold start for operators.', off: 'The console can stay off until an adopter turns it on.' },
  { key: 'ingressAlwaysCpu', kind: 'toggle', label: 'Always-allocated ingress CPU', badge: 'today', explain: 'gatekeeper-ingress currently sets CPU always allocated so Discord presence is not throttled while idle.', off: 'Warm idle CPU is cheaper. Always-allocated CPU is what the landing zone uses today for ingress.' },
  { key: 'egress', kind: 'choice', label: 'Outbound egress', options: [
    { value: 'dual_homed', title: 'dual_homed VM', badge: 'today', note: 'Default. The gatekeeper VM has a public address and no Cloud NAT.' },
    { value: 'nat', title: 'Cloud NAT', badge: 'today', note: 'egress_mode = nat. Cloud NAT is scoped only to the egress subnet.' },
  ], explain: 'dual_homed already exists and is cheaper. Cloud NAT is the enterprise path.', off: 'dual_homed depends on one VM in one zone.' },
  { key: 'logging', kind: 'choice', label: 'Logging', options: [
    { value: 'basic', title: 'Baseline logs', badge: 'today', note: 'Cloud Logging is enabled with the project APIs.' },
    { value: 'deep', title: 'Longer retention', badge: 'planned', note: 'Fuller retention for an enterprise review.' },
  ], explain: 'Logs tell you why a wake failed. Longer retention costs more.', off: 'Baseline logs keep the bill small.' },
  { key: 'compute', kind: 'choice', label: 'Egress VM size', options: [
    { value: 'small', title: 'e2-small', badge: 'today', note: 'Default gatekeeper_egress_machine_type.' },
    { value: 'medium', title: 'e2-medium', badge: 'planned', note: 'More headroom for a busy factory.' },
  ], explain: 'The gatekeeper-egress VM stays on. Agent jobs still scale to zero.', off: 'The default VM is enough for a first factory.' },
];

const app = document.getElementById('infra-app');
if (app) start(app);

async function start(root) {
  const base = root.dataset.base || '/';
  const [copy, cast, blueprints] = await Promise.all([
    fetch(base + 'content/install-tiers.json').then((r) => r.json()),
    fetch(base + 'content/cast.json').then((r) => r.json()),
    fetch(base + 'content/blueprints.json').then((r) => r.json()),
  ]);
  const state = {
    cloud: 'aws',
    tier: 'standard',
    namedTier: 'standard',
    cloudflare: false,
    aws: clone(AWS_PRESETS.standard),
    gcp: clone(GCP_PRESETS.standard),
  };
  const live = root.querySelector('[data-role="live"]');
  const noscript = root.querySelector('[data-role="noscript"]');
  if (live) live.hidden = false;
  if (noscript) noscript.hidden = true;

  root.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    if (btn.dataset.action === 'cloud') state.cloud = btn.dataset.cloud;
    if (btn.dataset.action === 'tier') {
      state.tier = btn.dataset.tier;
      state.namedTier = btn.dataset.tier;
      state.aws = clone(AWS_PRESETS[state.tier]);
      state.gcp = clone(GCP_PRESETS[state.tier]);
    }
    if (btn.dataset.action === 'cloudflare') state.cloudflare = !state.cloudflare;
    if (btn.dataset.action === 'lever') {
      const cloud = btn.dataset.cloud;
      const key = btn.dataset.key;
      const raw = btn.dataset.value;
      state[cloud][key] = raw === 'true' ? true : raw === 'false' ? false : key === 'az' ? Number(raw) : raw;
      state.tier = 'custom';
    }
    render(root, state, copy, cast, blueprints);
  });
  render(root, state, copy, cast, blueprints);
}

function money(n) {
  const v = Math.round(n * 100) / 100;
  const sign = v < 0 ? '-' : '';
  return sign + '$' + Math.abs(v).toFixed(2);
}

function badge(kind) {
  return kind === 'planned'
    ? '<span class="chip warn">Planned (Tiered Installer)</span>'
    : '<span class="chip good">Available Today</span>';
}

function billed(cloud, state, override) {
  return withCloudflare(override || state[cloud], state.namedTier, state.cloudflare);
}

function leverDelta(cloud, state, key, next) {
  const cur = costOf(cloud, billed(cloud, state)).total;
  const copy = { ...state[cloud], [key]: next };
  return costOf(cloud, billed(cloud, state, copy)).total - cur;
}

function leversHtml(cloud, state) {
  const levers = cloud === 'gcp' ? GCP_LEVERS : AWS_LEVERS;
  const s = state[cloud];
  return '<section class="sec-head"><div class="eyebrow">Levers</div><h2>Flip one piece on ' + (cloud === 'gcp' ? 'GCP' : 'AWS') + '</h2></section>' +
    levers.map((lv) => {
      let controls = '';
      if (lv.kind === 'toggle') {
        const on = !!s[lv.key];
        const delta = leverDelta(cloud, state, lv.key, !on);
        const kind = (!on && lv.plannedOff) ? 'planned' : lv.badge;
        controls = '<button type="button" class="seg-btn" data-action="lever" data-cloud="' + cloud + '" data-key="' + lv.key + '" data-value="' + (!on) + '" aria-pressed="' + on + '">' + (on ? 'On' : 'Off') + '</button>' +
          '<span class="delta">' + (delta > 0 ? '+' : '') + money(delta) + '/mo if flipped</span>' + badge(kind);
      } else {
        controls = lv.options.map((op) => {
          const pressed = String(s[lv.key]) === String(op.value);
          const delta = pressed ? 0 : leverDelta(cloud, state, lv.key, op.value);
          return '<span class="opt"><button type="button" class="seg-btn" data-action="lever" data-cloud="' + cloud + '" data-key="' + lv.key + '" data-value="' + op.value + '" aria-pressed="' + pressed + '">' +
            op.title + '</button>' + (pressed ? '' : '<span class="delta">' + (delta > 0 ? '+' : '') + money(delta) + '/mo</span>') + badge(op.badge) + '</span>';
        }).join('');
      }
      return '<article class="card lever"><header><h3>' + lv.label + '</h3><div class="lever-controls">' + controls + '</div></header><p>' + lv.explain + '</p><p class="muted">' + lv.off + '</p></article>';
    }).join('');
}

function cloudPanel(cloud, state, copy, cast, blueprints) {
  const presetName = state.tier === 'custom' ? 'custom' : state.tier;
  const preset = billed(cloud, state);
  const bill = costOf(cloud, preset);
  const change = state.tier === 'custom'
    ? { added: 'You changed one or more levers. The map and the monthly estimate follow the current mix.', removed: 'A named tier is no longer selected. Pick Starter, Standard, or Enterprise to restore a preset.' }
    : copy.changes[cloud][state.tier];
  const tech = copy.tech[cloud];
  const cf = copy.cloudflare;
  const cfNote = state.cloudflare
    ? '<div class="card"><div class="eyebrow">Cloudflare Free</div><p>' + esc(cf.detail) + '</p><p>' + esc(state.namedTier === 'enterprise' ? cf.enterprise : cf.starterStandard) + '</p></div>'
    : '';
  return '<div class="install-cloud">' +
    '<div class="install-toolbar"><div class="install-cost"><div class="eyebrow">' + (cloud === 'gcp' ? 'GCP' : 'AWS') + ' · ' + presetName + '</div><b>' + money(bill.total) + '</b><span>Low-traffic monthly infrastructure. Model tokens not included.</span></div></div>' +
    '<div class="split install-gain"><div class="card"><div class="eyebrow">What you gain</div><p>' + esc(change.added) + '</p></div>' +
    '<div class="card"><div class="eyebrow">What you trade off</div><p>' + esc(change.removed) + '</p></div></div>' +
    cfNote +
    '<div class="install-diagram card">' + diagram(cloud, preset, tech, cast, cf) + '</div>' +
    leversHtml(cloud, state) +
    '<div class="tablewrap"><table><thead><tr><th>Item</th><th>Monthly</th></tr></thead><tbody>' +
    bill.lines.map((l) => '<tr><td>' + esc(l.label) + '</td><td>' + money(l.amount) + '</td></tr>').join('') +
    '<tr><td><b>Total</b></td><td><b>' + money(bill.total) + '</b></td></tr></tbody></table></div>' +
    '<p><a href="' + (document.getElementById('infra-app').dataset.base || '/') + 'infrastructure/' + cloud + '/">See every cast member on ' + esc(blueprints[cloud].name) + '</a></p>' +
    '</div>';
}

function render(root, state, copy, cast, blueprints) {
  root.querySelectorAll('[data-action="cloud"]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.cloud === state.cloud)));
  root.querySelectorAll('[data-action="tier"]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tier === state.tier)));
  root.querySelectorAll('[data-action="cloudflare"]').forEach((b) => b.setAttribute('aria-pressed', String(state.cloudflare)));
  const live = root.querySelector('[data-role="live"]');
  const panels = state.cloud === 'compare'
    ? '<div class="install-compare two">' + cloudPanel('aws', state, copy, cast, blueprints) + cloudPanel('gcp', state, copy, cast, blueprints) + '</div>'
    : cloudPanel(state.cloud, state, copy, cast, blueprints);
  live.innerHTML = panels + '<p class="muted">' + esc(copy.disclaimer) + '</p>';
}

function diagram(cloud, s, tech, cast, cf) {
  const aws = cloud === 'aws';
  const az = aws ? s.az : 1;
  const names = Object.fromEntries(cast.members.map((m) => [m.id, m.name]));
  const nodes = [];
  const add = (x, y, ww, hh, title, sub, on) => nodes.push({ x, y, ww, hh, title, sub, on });
  const shift = s.cloudflare ? 78 : 0;
  const replaceIngress = s.cloudflare && s.tier !== 'enterprise';
  const ingressOn = replaceIngress ? false : (aws || s.frontDoor);
  const wafOn = replaceIngress ? false : (aws ? s.waf : s.frontDoor);

  if (s.cloudflare) add(20, 16, 880, 58, cf.title, 'Unmetered DDoS protection; no public origin IP', true);

  add(20, 16 + shift, 210, 58, 'People and chat apps', 'A message wakes a sleeping agent', true);
  add(250, 16 + shift, 320, 58, tech.ingress, ingressOn ? 'Public HTTPS entry' : 'OFF / Not provisioned', ingressOn);
  add(590, 16 + shift, 310, 58, tech.waf, wafOn ? (s.tier === 'enterprise' ? 'Full OWASP ruleset' : 'Filters traffic first') : 'OFF / Not provisioned', wafOn);

  if (aws) {
    for (let i = 0; i < 3; i++) add(20 + i * 296, 96 + shift, 280, 58, 'Availability zone ' + (i + 1), i < az ? 'Factory subnets live here' : 'OFF / Not provisioned', i < az);
  } else {
    add(20, 96 + shift, 280, 58, 'Cloud Run region', 'Services and jobs share one region', true);
    add(316, 96 + shift, 280, 58, 'VPC access', 'Private path into the factory network', true);
    add(612, 96 + shift, 288, 58, 'Multi-zone spare', 'Cloud Run stays regional', false);
  }

  add(20, 176 + shift, 210, 62, names['property-manager'], tech.compute, true);
  add(246, 176 + shift, 210, 62, names.gatekeeper, 'Ingress and egress', true);
  add(472, 176 + shift, 210, 62, names.keymaster, tech.secrets, true);
  add(698, 176 + shift, 202, 62, names.executive, tech.models, true);

  add(20, 260 + shift, 430, 62, 'Agent runtime', tech.agents, true);
  add(470, 260 + shift, 430, 62, 'Mind and ledger', tech.state, true);

  add(20, 344 + shift, 430, 66, tech.private, (aws ? s.endpoints : true) ? 'Private path to cloud APIs' : 'OFF / Not provisioned', aws ? s.endpoints : true);
  add(470, 344 + shift, 430, 66, 'HTTPS to cloud APIs', aws && s.endpoints ? 'Standby path' : 'Used when the private path is off', aws ? !s.endpoints : false);

  add(20, 432 + shift, 430, 66, tech.egressDual, s.egress === 'nat' ? 'OFF / Not provisioned' : 'No NAT fee', s.egress !== 'nat');
  add(470, 432 + shift, 430, 66, tech.egressNat, s.egress === 'nat' ? 'Dedicated outbound path' : 'OFF / Not provisioned', s.egress === 'nat');

  add(20, 520 + shift, 880, 58, names.inspector, tech.logs + (aws && !s.insights && !s.flowLogs ? ' · basic logs only' : ''), true);

  const w = 920, h = 596 + shift;
  const svg = ['<svg class="arch" viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="Logical architecture on ' + (aws ? 'AWS' : 'Google Cloud') + '">'];
  svg.push('<defs><marker id="arr-' + cloud + '" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="currentColor"/></marker></defs>');
  const link = (x1, y1, x2, y2) => '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" class="arch-link" marker-end="url(#arr-' + cloud + ')"/>';
  if (s.cloudflare) svg.push(link(460, 74, 125, 16 + shift));
  if (!replaceIngress) svg.push(link(230, 45 + shift, 250, 45 + shift), link(570, 45 + shift, 590, 45 + shift), link(410, 74 + shift, 410, 96 + shift));
  else svg.push(link(125, 74 + shift, 160, 96 + shift));
  svg.push(link(160, 154 + shift, 160, 176 + shift), link(460, 238 + shift, 460, 260 + shift), link(235, 322 + shift, 235, 344 + shift), link(685, 322 + shift, 685, 344 + shift), link(235, 410 + shift, 235, 432 + shift), link(685, 410 + shift, 685, 432 + shift), link(460, 498 + shift, 460, 520 + shift));
  for (const n of nodes) svg.push(box(n));
  svg.push('</svg>');
  svg.push('<ol class="arch-stack">' + nodes.map((n) =>
    '<li class="' + (n.on ? 'on' : 'off') + '"><b>' + esc(n.title) + '</b><span>' + esc(n.sub) + '</span>' + (n.on ? '<em class="onlbl">On</em>' : '<em>OFF / Not provisioned</em>') + '</li>'
  ).join('') + '</ol>');
  return svg.join('');
}

function box(n) {
  const cls = n.on ? 'arch-node on' : 'arch-node off';
  return '<g class="' + cls + '"><rect x="' + n.x + '" y="' + n.y + '" width="' + n.ww + '" height="' + n.hh + '" rx="4"/>' +
    '<text x="' + (n.x + 12) + '" y="' + (n.y + 26) + '">' + esc(n.title) + '</text>' +
    '<text class="sub" x="' + (n.x + 12) + '" y="' + (n.y + 46) + '">' + esc(n.sub) + '</text>' +
    (n.on ? '<text class="onlbl" x="' + (n.x + n.ww - 12) + '" y="' + (n.y + 22) + '" text-anchor="end">ON</text>'
      : '<text class="offlbl" x="' + (n.x + n.ww - 12) + '" y="' + (n.y + 22) + '" text-anchor="end">OFF</text>') +
    '</g>';
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

// Interactive architecture explorer for /infrastructure/.
import { AWS_PRESETS, GCP_PRESETS, costOf, withCloudflare } from './install-cost.mjs';

const app = document.getElementById('infra-app');
if (app) start(app);

async function start(root) {
  const base = root.dataset.base || '/';
  const [copy, cast, blueprints] = await Promise.all([
    fetch(base + 'content/install-tiers.json').then((r) => r.json()),
    fetch(base + 'content/cast.json').then((r) => r.json()),
    fetch(base + 'content/blueprints.json').then((r) => r.json()),
  ]);
  const state = { cloud: 'aws', tier: 'standard', cloudflare: false };
  const live = root.querySelector('[data-role="live"]');
  const noscript = root.querySelector('[data-role="noscript"]');
  if (live) live.hidden = false;
  if (noscript) noscript.hidden = true;

  root.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    if (btn.dataset.action === 'cloud') state.cloud = btn.dataset.cloud;
    if (btn.dataset.action === 'tier') state.tier = btn.dataset.tier;
    if (btn.dataset.action === 'cloudflare') state.cloudflare = !state.cloudflare;
    render(root, state, copy, cast, blueprints);
  });
  render(root, state, copy, cast, blueprints);
}

function money(n) {
  return '$' + n.toFixed(2);
}

function render(root, state, copy, cast, blueprints) {
  root.querySelectorAll('[data-action="cloud"]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.cloud === state.cloud)));
  root.querySelectorAll('[data-action="tier"]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tier === state.tier)));
  root.querySelectorAll('[data-action="cloudflare"]').forEach((b) => b.setAttribute('aria-pressed', String(state.cloudflare)));
  const preset = withCloudflare((state.cloud === 'gcp' ? GCP_PRESETS : AWS_PRESETS)[state.tier], state.tier, state.cloudflare);
  const bill = costOf(state.cloud, preset);
  const change = copy.changes[state.cloud][state.tier];
  const tech = copy.tech[state.cloud];
  const cf = copy.cloudflare;
  const live = root.querySelector('[data-role="live"]');
  const cfNote = state.cloudflare
    ? '<div class="card"><div class="eyebrow">Cloudflare Free</div><p>' + esc(cf.detail) + '</p><p>' + esc(state.tier === 'enterprise' ? cf.enterprise : cf.starterStandard) + '</p></div>'
    : '';
  live.innerHTML =
    '<div class="install-toolbar">' +
      '<div class="install-cost"><div class="eyebrow">Estimated monthly infrastructure</div><b>' + money(bill.total) + '</b><span>Low-traffic estimate. Model tokens not included.</span></div>' +
    '</div>' +
    '<div class="split install-gain"><div class="card"><div class="eyebrow">What changes at this tier</div><p><b>Added or kept on.</b> ' + esc(change.added) + '</p><p><b>Removed or left off.</b> ' + esc(change.removed) + '</p></div>' +
      '<div class="card"><div class="eyebrow">' + esc(blueprints[state.cloud].name) + ' blueprint</div><p>' + esc(blueprints[state.cloud].blurb) + '</p><p><a href="' + (root.dataset.base || '/') + 'infrastructure/' + state.cloud + '/">See every cast member on ' + esc(blueprints[state.cloud].name) + '</a></p></div></div>' +
    cfNote +
    '<div class="install-diagram card">' + diagram(state.cloud, preset, tech, cast, cf) + '</div>' +
    '<div class="tablewrap"><table><thead><tr><th>Item</th><th>Monthly</th></tr></thead><tbody>' +
      bill.lines.map((l) => '<tr><td>' + esc(l.label) + '</td><td>' + money(l.amount) + '</td></tr>').join('') +
      '<tr><td><b>Total</b></td><td><b>' + money(bill.total) + '</b></td></tr>' +
    '</tbody></table></div>' +
    '<p class="muted">' + esc(copy.disclaimer) + '</p>';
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
  svg.push('<defs><marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="currentColor"/></marker></defs>');
  const link = (x1, y1, x2, y2) => '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" class="arch-link" marker-end="url(#arr)"/>';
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

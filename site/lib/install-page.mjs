// Install Tiers & Cloud Architecture page. Interactive controls live in static/install.js.
import { AWS_DEFAULT, AWS_TIERS, GCP_DEFAULT, GCP_TIERS, estimateAws, estimateGcp, formatUsd } from './install-model.mjs';

export function installPage({ url, esc }) {
  const aws = estimateAws(AWS_TIERS.standard);
  const gcp = estimateGcp(GCP_TIERS.standard);
  const body =
    '<section class="sec-head install-hero"><div class="eyebrow">Install tiers</div>' +
    '<h1>Pick a cloud shape that matches the team you have today</h1>' +
    '<p class="lead">A small church or a solo builder should not need a ~$300 monthly infrastructure bill before the first agent is useful. A larger team may still need two or three zones, private cloud APIs, and dedicated egress. Switch clouds, pick a tier, or flip one lever and watch the map, the trade-offs, and the monthly estimate move together.</p>' +
    '<p class="muted">Figures are low-traffic monthly infrastructure estimates. They exclude LLM token usage, data-transfer spikes, and support plans. Check the current price list for your region before you budget.</p></section>' +

    '<section class="install-toolbar" aria-label="Cloud and tier controls">' +
    '<div><div class="eyebrow">Cloud</div><div class="seg" role="tablist" aria-label="Cloud">' +
    '<button type="button" class="seg-btn" data-cloud="aws" aria-pressed="true">AWS</button>' +
    '<button type="button" class="seg-btn" data-cloud="gcp" aria-pressed="false">GCP</button>' +
    '<button type="button" class="seg-btn" data-cloud="compare" aria-pressed="false">Side-by-side</button>' +
    '</div></div>' +
    '<div><div class="eyebrow">Tier preset</div><div class="seg" role="tablist" aria-label="Tier">' +
    '<button type="button" class="seg-btn" data-tier="starter" aria-pressed="false">Starter</button>' +
    '<button type="button" class="seg-btn" data-tier="standard" aria-pressed="true">Standard</button>' +
    '<button type="button" class="seg-btn" data-tier="enterprise" aria-pressed="false">Enterprise</button>' +
    '</div><p class="muted tier-help">Starter: small org, church, or solo. Standard: growing team. Enterprise: resilient and compliant.</p></div>' +
    '</section>' +

    '<section class="install-cost" aria-live="polite">' +
    '<div><div class="eyebrow">Estimated monthly infrastructure</div>' +
    '<p class="cost-num" id="cost-total">' + formatUsd(aws.total) + '<span>/mo</span></p>' +
    '<p class="muted" id="cost-caption">AWS Standard · low-traffic infrastructure only · excludes LLM tokens</p></div>' +
    '<div class="cost-side muted" id="cost-compare">Today’s AWS landing-zone default keeps private endpoints on, so it costs about ' + formatUsd(estimateAws(AWS_DEFAULT).total) + '/mo. The Standard preset turns those endpoints off to show a cheaper growing-team shape. Today’s GCP default is about ' + formatUsd(estimateGcp(GCP_DEFAULT).total) + '/mo.</div>' +
    '</section>' +

    '<section class="split" id="gain-trade">' +
    '<div class="card"><div class="eyebrow">What you gain</div><p id="gain-copy">Two zones for the load balancer and tasks, WAF on the front door, and the default dual_homed egress host.</p></div>' +
    '<div class="card"><div class="eyebrow">What you trade off</div><p id="trade-copy">AWS APIs still travel over HTTPS unless you turn private endpoints on.</p></div>' +
    '</section>' +

    '<section class="sec-head"><div class="eyebrow">Architecture map</div><h2>What is provisioned, and what goes dark</h2>' +
    '<p class="muted">Lit boxes are on. Dimmed boxes are OFF or not provisioned for this mix. The path is users and CDN, then the front door, then zones or the region, then the factory services, storage, egress, cloud APIs, and observability.</p></section>' +
    '<div class="maps" id="maps">' +
    '<figure class="map-card" data-map="aws"><figcaption>AWS</figcaption><div class="map-svg" id="map-aws"></div><ol class="map-stack" id="stack-aws"></ol></figure>' +
    '<figure class="map-card" data-map="gcp" hidden><figcaption>GCP</figcaption><div class="map-svg" id="map-gcp"></div><ol class="map-stack" id="stack-gcp"></ol></figure>' +
    '</div>' +

    '<section class="sec-head"><div class="eyebrow">Levers</div><h2>Flip one piece and see the bill and the risk</h2>' +
    '<p class="muted">Each lever shows the monthly cost change, the resilience or security you gain, the trade-off when it is off, and whether the landing zone offers that knob today.</p></section>' +
    '<div class="levers" id="levers-aws"></div>' +
    '<div class="levers" id="levers-gcp" hidden></div>' +

    '<section class="sec-head"><div class="eyebrow">Line items</div><h2>Where the monthly estimate comes from</h2></section>' +
    '<div class="tablewrap install-table"><table><thead><tr><th>Item</th><th>Monthly</th><th>State</th></tr></thead><tbody id="cost-lines"></tbody></table></div>' +

    '<section class="card"><h3>How to read Available Today vs Planned</h3>' +
    '<p><b>Available Today</b> means the AWS or GCP landing zone already has that switch, even if the installer still asks you to set it by hand. <b>Planned (Tiered Installer)</b> means the picture on this page is the intended cheaper or stricter shape, and the landing zone does not offer that knob yet. Example: AWS <span class="mono">az_count</span> currently accepts 2 or 3, not 1. GCP core services currently keep <span class="mono">min_instance_count = 1</span>.</p>' +
    '<p class="muted">S3 and DynamoDB gateway endpoints stay on in every AWS mix; they have no hourly fee. Agent tasks still scale to zero. This page prices the factory that stays up, not a busy fleet of agents.</p>' +
    '<p><a href="' + url.infra() + '">Back to the cloud blueprints</a></p></section>' +

    '<noscript><p class="pending">This page needs JavaScript to switch clouds, tiers, and levers. The Standard estimates above are the starting point: AWS about ' + formatUsd(aws.total) + '/mo, GCP about ' + formatUsd(gcp.total) + '/mo, excluding LLM tokens.</p></noscript>';

  return {
    title: 'Install Tiers & Cloud Architecture | Beer Can Labs',
    description: 'Compare AWS and GCP install tiers for Agent Factory. Switch clouds, pick Starter, Standard, or Enterprise, and see monthly infrastructure estimates without LLM token costs.',
    body,
    nav: 'install',
    script: 'install.js',
    wide: true,
  };
}

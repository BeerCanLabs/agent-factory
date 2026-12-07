// Who may reach the load balancer is the adopter's choice (network.ingress_sources), not built in:
//   cloudflare  only Cloudflare's published IPv4 ranges (fetched once and pinned in the record)
//   cidrs       only the ranges the adopter lists
//   open        any source (0.0.0.0/0 and ::/0)
// The landing zones receive it as ingress_mode + ingress_cidrs.
export const INGRESS_MODES = ['cloudflare', 'cidrs', 'open'];
export const CLOUDFLARE_IPS_V4_URL = 'https://www.cloudflare.com/ips-v4';

/** Cloudflare's published IPv4 ranges, used only when cloudflare.com cannot be reached. */
export const CLOUDFLARE_V4_PINNED = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20',
  '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
];

export const INGRESS_TRADEOFF = `Who may reach the load balancer:
  cloudflare  only Cloudflare's IP ranges. Nobody can bypass Cloudflare's WAF and rate limits by calling the origin
              directly. Needs your DNS zone proxied through Cloudflare, and the range list pinned in your record has
              to be refreshed (factory install --refresh-ingress) when Cloudflare changes its ranges.
  cidrs       only the ranges you list (your own proxy, VPN or office). You own the allowlist.
  open        any source. Works with any DNS provider and no proxy, but the origin is reachable from the whole
              internet: the Host allowlist, the fixed 404 and sign-in still apply, with no CDN or WAF in front.`;

/** Cloudflare when the DNS provider is Cloudflare (the ranges only help when traffic arrives through it), else open. */
export const defaultIngressMode = (dnsProvider) => (dnsProvider === 'cloudflare' ? 'cloudflare' : 'open');

const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;
export const isV4Cidr = (c) => {
  const m = V4.exec(c);
  return !!m && m.slice(1, 5).every((o) => Number(o) <= 255) && Number(m[5]) <= 32;
};

/** network -> { mode, cidrs }. A record that predates ingress_sources and lists ingress_cidrs means mode "cidrs". */
export function normalizeIngress(n = {}) {
  if (n.ingress_sources && typeof n.ingress_sources === 'object') return { mode: n.ingress_sources.mode, cidrs: n.ingress_sources.cidrs ?? [] };
  if (Array.isArray(n.ingress_cidrs)) return { mode: 'cidrs', cidrs: n.ingress_cidrs };
  return undefined;
}

export function validateIngress(ing) {
  if (!ing) return ['network.ingress_sources: required: { mode: cloudflare | cidrs | open, cidrs: [...] }'];
  if (!INGRESS_MODES.includes(ing.mode)) return [`network.ingress_sources.mode must be one of ${INGRESS_MODES.join(', ')}`];
  if (!Array.isArray(ing.cidrs)) return ['network.ingress_sources.cidrs must be a list'];
  if (ing.mode === 'open') return ing.cidrs.length ? ['network.ingress_sources.cidrs must be empty when mode is open (open allows any source)'] : [];
  if (!ing.cidrs.length) return [`network.ingress_sources.cidrs: mode ${ing.mode} needs at least one IPv4 CIDR`];
  const bad = ing.cidrs.filter((c) => !isV4Cidr(c) || c.endsWith('/0'));
  return bad.length ? [`network.ingress_sources.cidrs: IPv4 CIDRs, never /0 (use mode open to allow any source): ${bad.join(', ')}`] : [];
}

/** Cloudflare's current IPv4 list over HTTPS; throws if the answer is not a plausible list. */
export async function fetchCloudflareV4(fetchImpl = fetch) {
  const r = await fetchImpl(CLOUDFLARE_IPS_V4_URL);
  if (!r.ok) throw new Error(`cloudflare.com/ips-v4 answered ${r.status}`);
  const list = (await r.text()).split(/\s+/).filter(Boolean);
  if (list.length < 5 || list.some((c) => !isV4Cidr(c) || c.endsWith('/0'))) throw new Error('cloudflare.com/ips-v4 did not return IPv4 CIDRs');
  return list;
}

/** { cidrs, source } : the live list when reachable, else the pinned one. */
export async function cloudflareRanges(fetchImpl) {
  try { return { cidrs: await fetchCloudflareV4(fetchImpl), source: 'cloudflare.com' }; } catch (e) { return { cidrs: [...CLOUDFLARE_V4_PINNED], source: `pinned list (${e.message})` }; }
}

// Endpoint names: the installer proposes api.<base>, auth.<base> and a console head (factory.<base>, or garrison.<base>
// for the 3D head); the adopter may rename any of them before anything is provisioned.
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function isFqdn(h) {
  if (typeof h !== 'string' || h.length > 253 || h.endsWith('.') || !h.includes('.')) return false;
  const labels = h.split('.');
  return labels.every((l) => LABEL.test(l)) && !/^\d+$/.test(labels.at(-1));
}

export function proposeEndpoints(base, head = 'factory') {
  base = String(base || '').trim().toLowerCase().replace(/\.$/, '');
  if (!isFqdn(base)) throw new Error(`base domain ${base || '(empty)'} is not a valid domain`);
  if (!['factory', 'garrison'].includes(head)) throw new Error('console head must be factory or garrison');
  return { api: `api.${base}`, auth: `auth.${base}`, console: `${head}.${base}` };
}

/** renames: { api?, auth?, console? } -> new endpoints (lower-cased, trailing dot dropped). */
export function renameEndpoints(endpoints, renames = {}) {
  const out = { ...endpoints };
  for (const [k, v] of Object.entries(renames)) {
    if (!(k in out)) throw new Error(`unknown endpoint ${k} (api, auth or console)`);
    if (v !== undefined && v !== '') out[k] = String(v).trim().toLowerCase().replace(/\.$/, '');
  }
  return out;
}

/** The DNS zone that holds `host`: the longest of `zones` that is host itself or a parent of it. */
export function zoneFor(host, zones) {
  return [...zones].filter((z) => host === z || host.endsWith(`.${z}`)).sort((a, b) => b.length - a.length)[0];
}

/**
 * Errors for a set of endpoints. Every name must be a full FQDN, distinct, and inside a zone the DNS provider
 * controls: the base domain, or another zone listed in `zones` (detected or declared). Returns [] when valid.
 */
export function validateEndpoints(endpoints, { base, zones = [] } = {}) {
  const e = [];
  const all = [base, ...zones].filter(Boolean);
  const seen = new Map();
  for (const [k, h] of Object.entries(endpoints)) {
    if (!isFqdn(h)) { e.push(`${k}: ${h || '(empty)'} is not a full hostname (FQDN)`); continue; }
    if (seen.has(h)) e.push(`${k}: ${h} is already used for ${seen.get(h)}`);
    seen.set(h, k);
    if (!zoneFor(h, all)) e.push(`${k}: ${h} is outside ${base}; allowed only in a zone your DNS provider controls (add it to dns.zones)`);
  }
  return e;
}

export function confirmScreen(endpoints, { base, provider, egress } = {}) {
  return [
    '',
    '  Endpoints to provision',
    `    sign-in   ${endpoints.auth}`,
    `    api/mcp   ${endpoints.api}`,
    `    console   ${endpoints.console}`,
    `  base domain ${base}${provider ? `   DNS: ${provider}` : ''}${egress ? `   egress: ${egress}` : ''}`,
    '  Only sign-in and api/mcp get load-balancer rules; every other host gets a 404.',
    '',
  ].join('\n');
}

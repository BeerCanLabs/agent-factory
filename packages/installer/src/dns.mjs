// DNS automation: detect the provider from NS records, then create/update (idempotently) the endpoint records and
// certificate-validation records. Providers: Cloudflare (zone-scoped API token from the keychain), Route 53 (the
// adopter's AWS credentials), Cloud DNS (gcloud). plan() returns the changes without making them.
import { promises as dnsp } from 'node:dns';
import { run } from './exec.mjs';
import { awsEnv } from './aws.mjs';

export async function detectProvider(host, resolveNs = (n) => dnsp.resolveNs(n)) {
  const labels = host.split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    const zone = labels.slice(i).join('.');
    let ns;
    try { ns = await resolveNs(zone); } catch { continue; }
    if (!ns?.length) continue;
    const all = ns.join(' ').toLowerCase();
    const provider = /\.ns\.cloudflare\.com/.test(all) ? 'cloudflare' : /awsdns/.test(all) ? 'route53' : /googledomains\.com|ns-cloud-/.test(all) ? 'clouddns' : 'unknown';
    return { provider, zone, nameservers: ns };
  }
  return { provider: 'unknown', zone: undefined, nameservers: [] };
}

/** Address records for one hostname are mutually exclusive: a CNAME cannot coexist with an A, AAAA or ALIAS. A type
 *  change among those is an update of the same record (Cloudflare uses a CNAME to the load balancer; Route 53 uses
 *  an ALIAS or A). TXT, MX and other types are never interchangeable with those, or with each other. */
export function sameAddressRecord(a, b) {
  if (a.name !== b.name) return false;
  if (a.type === b.type) return true;
  const address = (t) => t === 'CNAME' || t === 'A' || t === 'AAAA' || t === 'ALIAS';
  return address(a.type) && address(b.type);
}

/** Desired records -> changes against current. record: { name, type, content, proxied?, alias? } */
export function diffRecords(desired, current) {
  const changes = [];
  for (const d of desired) {
    const c = current.find((r) => sameAddressRecord(r, d));
    if (!c) changes.push({ action: 'create', ...d });
    else if (c.type !== d.type || c.content !== d.content || (d.proxied !== undefined && Boolean(c.proxied) !== d.proxied)) changes.push({ action: 'update', id: c.id, from: { type: c.type, content: c.content, proxied: c.proxied }, ...d });
  }
  return changes;
}

export function formatChanges(changes) {
  if (!changes.length) return '  DNS: no changes (records already correct)';
  return changes.map((c) => `  DNS ${c.action.padEnd(6)} ${c.type.padEnd(5)} ${c.name} -> ${c.content}${c.proxied ? ' (proxied)' : ''}`).join('\n');
}

// ---- Cloudflare ----------------------------------------------------------------------------------------------------
export function cloudflare(token, { fetchImpl = fetch } = {}) {
  const api = async (method, path, body) => {
    const r = await fetchImpl(`https://api.cloudflare.com/client/v4${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.success === false) {
      const msg = (j.errors || []).map((e) => e.message).join('; ') || `HTTP ${r.status}`;
      throw new Error(r.status === 403 || r.status === 401 ? `Cloudflare token lacks DNS edit on this zone: ${msg}` : `Cloudflare: ${msg}`);
    }
    return j.result;
  };
  const zones = new Map();
  const zoneId = async (zone) => {
    if (!zones.has(zone)) {
      const z = await api('GET', `/zones?name=${encodeURIComponent(zone)}`);
      if (!z?.length) throw new Error(`Cloudflare: zone ${zone} not visible to this token`);
      zones.set(zone, z[0].id);
    }
    return zones.get(zone);
  };
  return {
    async current(zone, names) {
      const id = await zoneId(zone);
      const out = [];
      for (const n of names) for (const r of (await api('GET', `/zones/${id}/dns_records?name=${encodeURIComponent(n)}`)) || []) out.push({ id: r.id, name: r.name, type: r.type, content: r.content, proxied: r.proxied });
      return out;
    },
    async apply(zone, changes) {
      const id = await zoneId(zone);
      for (const c of changes) {
        const body = { type: c.type, name: c.name, content: c.content, ttl: 1, proxied: Boolean(c.proxied) };
        if (c.action === 'create') await api('POST', `/zones/${id}/dns_records`, body);
        else await api('PUT', `/zones/${id}/dns_records/${c.id}`, body);
      }
    },
  };
}

// ---- Route 53 ------------------------------------------------------------------------------------------------------
export function route53(rec) {
  const aws = (args) => JSON.parse(run('aws', [...args, '--output', 'json'], { env: awsEnv(rec) }).out || '{}');
  const zoneIds = new Map();
  const zoneId = (zone) => {
    if (!zoneIds.has(zone)) {
      const z = aws(['route53', 'list-hosted-zones-by-name', '--dns-name', zone, '--max-items', '1']).HostedZones?.[0];
      if (!z || z.Name.replace(/\.$/, '') !== zone || z.Config?.PrivateZone) throw new Error(`Route 53: no public hosted zone ${zone}`);
      zoneIds.set(zone, z.Id.split('/').pop());
    }
    return zoneIds.get(zone);
  };
  return {
    async current(zone, names) {
      const out = [];
      for (const n of names) {
        const rs = aws(['route53', 'list-resource-record-sets', '--hosted-zone-id', zoneId(zone), '--start-record-name', n, '--max-items', '2']).ResourceRecordSets || [];
        for (const r of rs.filter((x) => x.Name.replace(/\.$/, '') === n)) out.push({ name: n, type: r.AliasTarget ? 'ALIAS' : r.Type, content: (r.AliasTarget?.DNSName || r.ResourceRecords?.[0]?.Value || '').replace(/\.$/, '') });
      }
      return out;
    },
    async apply(zone, changes) {
      if (!changes.length) return;
      const batch = { Changes: changes.map((c) => ({ Action: 'UPSERT', ResourceRecordSet: c.type === 'ALIAS'
        ? { Name: c.name, Type: 'A', AliasTarget: { HostedZoneId: c.aliasZoneId, DNSName: c.content, EvaluateTargetHealth: false } }
        : { Name: c.name, Type: c.type, TTL: 300, ResourceRecords: [{ Value: c.content }] } })) };
      aws(['route53', 'change-resource-record-sets', '--hosted-zone-id', zoneId(zone), '--change-batch', JSON.stringify(batch)]);
    },
  };
}

// ---- Cloud DNS -----------------------------------------------------------------------------------------------------
export function clouddns(project) {
  const g = (args) => run('gcloud', [...args, `--project=${project}`, '--format=json'], {}).out;
  const managed = new Map();
  const zoneName = (zone) => {
    if (!managed.has(zone)) {
      const z = JSON.parse(g(['dns', 'managed-zones', 'list', `--filter=dnsName=${zone}.`]))[0];
      if (!z) throw new Error(`Cloud DNS: no managed zone ${zone} in ${project}`);
      managed.set(zone, z.name);
    }
    return managed.get(zone);
  };
  return {
    async current(zone, names) {
      const all = JSON.parse(g(['dns', 'record-sets', 'list', `--zone=${zoneName(zone)}`]));
      return all.filter((r) => names.includes(r.name.replace(/\.$/, ''))).map((r) => ({ name: r.name.replace(/\.$/, ''), type: r.type, content: (r.rrdatas?.[0] || '').replace(/\.$/, '') }));
    },
    async apply(zone, changes) {
      for (const c of changes) g(['dns', 'record-sets', c.action === 'create' ? 'create' : 'update', `${c.name}.`, `--zone=${zoneName(zone)}`, `--type=${c.type}`, '--ttl=300', `--rrdatas=${c.content}${c.type === 'CNAME' ? '.' : ''}`]);
    },
  };
}

/** Records the deployment needs: auth/api -> the load balancer or the Cloudflare tunnel, plus cert validation CNAMEs. */
export function desiredRecords({ provider, endpoints, lbDns, lbZoneId, tunnelDns, validation = [] }) {
  const out = [];
  const target = tunnelDns || lbDns;
  // console: only the console host the installer routes itself (config.mjs installerConsoleHost), else undefined.
  for (const h of [endpoints.auth, endpoints.api, endpoints.console].filter(Boolean)) {
    if (!target) continue;
    if (tunnelDns) {
      out.push({ name: h, type: 'CNAME', content: tunnelDns, ...(provider === 'cloudflare' ? { proxied: true } : {}) });
      continue;
    }
    // A Route 53 ALIAS needs the load balancer's canonical hosted zone id; refuse instead of writing an invalid record.
    if (provider === 'route53' && !lbZoneId) throw new Error(`Route 53 ALIAS for ${h} needs the load balancer's canonical hosted zone id (lbZoneId); none was given`);
    out.push(provider === 'route53' ? { name: h, type: 'ALIAS', content: lbDns, aliasZoneId: lbZoneId } : { name: h, type: 'CNAME', content: lbDns, ...(provider === 'cloudflare' ? { proxied: true } : {}) });
  }
  for (const v of validation) out.push({ name: v.name.replace(/\.$/, ''), type: 'CNAME', content: v.value.replace(/\.$/, ''), ...(provider === 'cloudflare' ? { proxied: false } : {}) });
  return out;
}

/** Plan (and optionally apply) DNS for every zone involved. client: provider client with current()/apply(). */
export async function syncDns({ client, zoneOf, desired, apply = false }) {
  const byZone = new Map();
  for (const d of desired) {
    const z = zoneOf(d.name);
    if (!z) throw new Error(`${d.name} is in no zone the DNS provider controls`);
    if (!byZone.has(z)) byZone.set(z, []);
    byZone.get(z).push(d);
  }
  const all = [];
  for (const [zone, recs] of byZone) {
    let changes;
    try {
      changes = diffRecords(recs, await client.current(zone, recs.map((r) => r.name)));
      if (apply && changes.length) await client.apply(zone, changes);
    } catch (e) {
      const list = recs.map((r) => `${r.type} ${r.name}`).join(', ');
      throw new Error(`DNS sync failed in zone ${zone} for record(s) ${list}: ${e.message}`, { cause: e });
    }
    all.push(...changes.map((c) => ({ ...c, zone })));
  }
  return all;
}

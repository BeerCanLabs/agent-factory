import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proposeEndpoints, renameEndpoints, validateEndpoints, isFqdn, zoneFor } from '../src/endpoints.mjs';
import { detectProvider, diffRecords, desiredRecords, syncDns, cloudflare } from '../src/dns.mjs';
import { tunnelCnameTarget, tunnelIdFromToken } from '../src/cloudflare-edge.mjs';

test('proposes api./auth./factory. (or garrison.) and renames any of them', () => {
  assert.deepEqual(proposeEndpoints('Example.org'), { api: 'api.example.org', auth: 'auth.example.org', console: 'factory.example.org' });
  assert.equal(proposeEndpoints('example.org', 'garrison').console, 'garrison.example.org');
  const r = renameEndpoints(proposeEndpoints('example.org'), { api: 'FactoryAPI.example.org.', console: '' });
  assert.deepEqual(r, { api: 'factoryapi.example.org', auth: 'auth.example.org', console: 'factory.example.org' });
  assert.throws(() => renameEndpoints(r, { web: 'x.y' }), /unknown endpoint/);
  assert.throws(() => proposeEndpoints('not a domain'), /not a valid domain/);
});

test('validation: FQDNs only, distinct, inside a zone the DNS provider controls', () => {
  assert.equal(isFqdn('api'), false);
  assert.equal(isFqdn('-x.example.com'), false);
  const base = 'example.org';
  assert.deepEqual(validateEndpoints({ api: 'factoryapi.example.org', auth: 'auth.example.org', console: 'factory.example.org' }, { base }), []);
  assert.match(validateEndpoints({ api: 'api.other.net', auth: 'auth.example.org', console: 'f.example.org' }, { base }).join(), /outside example\.org/);
  assert.deepEqual(validateEndpoints({ api: 'api.other.net', auth: 'auth.example.org', console: 'f.example.org' }, { base, zones: ['other.net'] }), []);
  assert.match(validateEndpoints({ api: 'a.example.org', auth: 'a.example.org', console: 'api' }, { base }).join(), /already used.*not a full hostname|not a full hostname|already used/);
  assert.equal(zoneFor('a.b.example.com', ['example.com', 'b.example.com']), 'b.example.com');
});

test('detects the provider from NS records, walking up to the zone apex', async () => {
  const ns = { 'example.com': ['ada.ns.cloudflare.com'], 'aws.test': ['ns-1.awsdns-01.org'], 'g.test': ['ns-cloud-a1.googledomains.com'] };
  const resolve = async (n) => { if (ns[n]) return ns[n]; throw new Error('ENODATA'); };
  assert.deepEqual((await detectProvider('api.example.com', resolve)).provider, 'cloudflare');
  assert.equal((await detectProvider('x.y.aws.test', resolve)).provider, 'route53');
  assert.equal((await detectProvider('auth.g.test', resolve)).zone, 'g.test');
  assert.equal((await detectProvider('a.nowhere', resolve)).provider, 'unknown');
});

const stub = (initial) => {
  const recs = [...initial];
  return { recs, applied: [], async current(_z, names) { return recs.filter((r) => names.includes(r.name)); }, async apply(_z, ch) { this.applied.push(...ch); for (const c of ch) { const i = recs.findIndex((r) => r.name === c.name); const n = { id: c.id || 'new', name: c.name, type: c.type, content: c.content, proxied: c.proxied }; i >= 0 ? (recs[i] = n) : recs.push(n); } } };
};

test('DNS sync: create, update, then a re-run makes no changes', async () => {
  const endpoints = { auth: 'auth.example.com', api: 'api.example.com' };
  const desired = desiredRecords({ provider: 'cloudflare', endpoints, lbDns: 'lb-1.elb.amazonaws.com', validation: [{ name: '_x.auth.example.com.', value: '_y.acm-validations.aws.' }] });
  const c = stub([{ id: 'r1', name: 'api.example.com', type: 'CNAME', content: 'old.elb.amazonaws.com', proxied: true }]);
  const zoneOf = () => 'example.com';
  const planned = await syncDns({ client: c, zoneOf, desired });
  assert.deepEqual(planned.map((p) => `${p.action} ${p.name}`), ['create auth.example.com', 'update api.example.com', 'create _x.auth.example.com']);
  assert.equal(c.applied.length, 0, 'plan makes no changes');
  await syncDns({ client: c, zoneOf, desired, apply: true });
  assert.equal(c.applied.length, 3);
  assert.deepEqual(await syncDns({ client: c, zoneOf, desired }), [], 'second run is a no-op');
  assert.equal(diffRecords([{ name: 'a', type: 'CNAME', content: 'x', proxied: false }], [{ name: 'a', type: 'CNAME', content: 'x', proxied: true }])[0].action, 'update');
});

test('CNAME and A/ALIAS are the same address record; a TXT at the same name is not', () => {
  // Cloudflare CNAME -> Route 53 ALIAS/A is an update of that hostname, not a second record.
  const cnameToA = diffRecords([{ name: 'api.example.com', type: 'A', content: '1.2.3.4' }], [{ id: 'r1', name: 'api.example.com', type: 'CNAME', content: 'old.elb.amazonaws.com' }]);
  assert.deepEqual(cnameToA.map((c) => `${c.action} ${c.type}`), ['update A']);
  assert.equal(cnameToA[0].id, 'r1');
  const aliasToCname = diffRecords([{ name: 'api.example.com', type: 'CNAME', content: 'lb.example.net', proxied: true }], [{ id: 'r2', name: 'api.example.com', type: 'ALIAS', content: 'dualstack.lb.example.net' }]);
  assert.equal(aliasToCname[0].action, 'update');
  // A TXT (or any non-address type) at the same name is a different record: create, do not rewrite the TXT.
  const txt = [{ id: 't1', name: 'api.example.com', type: 'TXT', content: 'v=spf1' }];
  const created = diffRecords([{ name: 'api.example.com', type: 'CNAME', content: 'lb.example.net' }], txt);
  assert.deepEqual(created.map((c) => `${c.action} ${c.type}`), ['create CNAME']);
  assert.equal(diffRecords([{ name: 'api.example.com', type: 'TXT', content: 'v=spf1' }], txt).length, 0);
  // Same type, same content, no change, including when proxied is omitted on the desired record.
  assert.deepEqual(diffRecords([{ name: 'a', type: 'CNAME', content: 'x' }], [{ name: 'a', type: 'CNAME', content: 'x', proxied: true }]), []);
});

test('Cloudflare permission errors are reported plainly, and the token never appears in errors', async () => {
  const fetchImpl = async () => ({ ok: false, status: 403, json: async () => ({ success: false, errors: [{ message: 'Authentication error' }] }) });
  const cf = cloudflare('secret-token-value', { fetchImpl });
  await assert.rejects(cf.current('example.com', ['api.example.com']), (e) => /lacks DNS edit/.test(e.message) && !e.message.includes('secret-token-value'));
});

test('Route 53 ALIAS refuses a missing load balancer zone id and names the record', () => {
  const endpoints = { auth: 'auth.example.com', api: 'api.example.com' };
  assert.throws(() => desiredRecords({ provider: 'route53', endpoints, lbDns: 'lb-123.elb.amazonaws.com' }), /ALIAS for auth\.example\.com needs .*lbZoneId/);
  const ok = desiredRecords({ provider: 'route53', endpoints, lbDns: 'lb-123.elb.amazonaws.com', lbZoneId: 'Z35SXDOTRQ7X7K' });
  assert.deepEqual(ok.map((r) => r.aliasZoneId), ['Z35SXDOTRQ7X7K', 'Z35SXDOTRQ7X7K']);
  // Other providers use CNAME and need no zone id.
  assert.equal(desiredRecords({ provider: 'cloudflare', endpoints, lbDns: 'lb.example.net' }).length, 2);
  const withConsole = desiredRecords({ provider: 'cloudflare', endpoints: { ...endpoints, console: 'factory.example.com' }, lbDns: 'lb.example.net' });
  assert.deepEqual(withConsole.map((d) => d.name), ['auth.example.com', 'api.example.com', 'factory.example.com']);
  assert.equal(desiredRecords({ provider: 'cloudflare', endpoints: { ...endpoints, console: undefined }, lbDns: 'lb.example.net' }).length, 2);
});

test('tunnel DNS points factory, auth, and api at the tunnel, not a load balancer', () => {
  const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const token = Buffer.from(JSON.stringify({ a: 'acct', t: id, s: 'not-a-real-secret' })).toString('base64');
  assert.equal(tunnelIdFromToken(token), id);
  assert.equal(tunnelCnameTarget(id), `${id}.cfargotunnel.com`);
  assert.equal(tunnelIdFromToken('plan-only-placeholder'), '');
  assert.equal(JSON.stringify(tunnelIdFromToken(token)).includes('not-a-real-secret'), false);
  const endpoints = { auth: 'auth.example.com', api: 'api.example.com', console: 'factory.example.com' };
  const desired = desiredRecords({ provider: 'manual', endpoints, tunnelDns: `${id}.cfargotunnel.com`, lbDns: 'lb.example.net' });
  assert.deepEqual(desired.map((d) => `${d.type} ${d.name} -> ${d.content}`), [
    `CNAME auth.example.com -> ${id}.cfargotunnel.com`,
    `CNAME api.example.com -> ${id}.cfargotunnel.com`,
    `CNAME factory.example.com -> ${id}.cfargotunnel.com`,
  ]);
  assert.equal(desired.some((d) => /elb|load balancer/i.test(d.content)), false);
});

test('a DNS sync failure names the zone and the records being synced', async () => {
  const client = { current: async () => [], apply: async () => { throw new Error('InvalidChangeBatch'); } };
  await assert.rejects(
    syncDns({ client, zoneOf: () => 'example.com', desired: [{ name: 'api.example.com', type: 'CNAME', content: 'lb' }, { name: 'auth.example.com', type: 'CNAME', content: 'lb' }], apply: true }),
    /zone example\.com for record\(s\) CNAME api\.example\.com, CNAME auth\.example\.com: InvalidChangeBatch/,
  );
});

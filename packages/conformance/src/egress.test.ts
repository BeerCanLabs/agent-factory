// DESIGN_AUTHORITY.md §6.3.1 — egress invariants E1–E6.
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import { createGatekeeperEgress, type ControlClient, type RunContext } from '@beercanlabs/factory-gatekeeper';
import { gatekeeperEgressEnv } from '@beercanlabs/factory-hydrate';
import { expectOnlyBaselined, files, read, type Violation } from './support.js';

const MODEL_HOSTS = [/bedrock-runtime\./, /api\.anthropic\.com/, /api\.openai\.com/, /api\.x\.ai/, /generativelanguage\.googleapis\.com/, /aiplatform\.googleapis\.com/, /openai\.azure\.com/];
const ALLOWED_NO_PROXY = new Set(['localhost', '127.0.0.1', '.internal', '169.254.169.254', '169.254.170.2']);

/** Hosts a landing zone grants every agent for CONNECT tunnels (FACTORY_EGRESS_HOSTS). */
function landingZoneEgressHosts(): Violation[] {
  const out: Violation[] = [];
  for (const f of files('landing-zones', (p) => /\.(tf|ya?ml|env)$/.test(p))) {
    const text = read(f);
    for (const m of text.matchAll(/FACTORY_EGRESS_HOSTS[\s\S]*?(?:\]\)|\n\s*\n|$)/g)) {
      for (const h of m[0].matchAll(/"([^"\s,]+\.[^"\s,]+)"/g)) out.push({ rule: '', where: f, detail: h[1] });
    }
  }
  return out;
}

describe('E1 single egress path', () => {
  it('agents may bypass the gatekeeper-egress only for loopback, .internal, and metadata addresses', () => {
    const env = gatekeeperEgressEnv({ FACTORY_GATEKEEPER_EGRESS_URL: 'http://gw:8081', FACTORY_RUN_TOKEN: 't' });
    for (const k of ['NO_PROXY', 'no_proxy']) {
      const extra = env[k].split(',').filter((e) => !ALLOWED_NO_PROXY.has(e));
      assert.deepEqual(extra, [], `${k} lets agents bypass the gatekeeper-egress`);
    }
    assert.ok(env.HTTPS_PROXY && env.HTTP_PROXY, 'agents must be pointed at the gatekeeper-egress');
  });

  it('nothing else sets NO_PROXY for agents', () => {
    const offenders = files('packages', (p) => /\/src\/.*\.ts$/.test(p) && !p.endsWith('.test.ts'))
      .concat(files('landing-zones', (p) => /\.(tf|ya?ml)$/.test(p)))
      .filter((f) => f !== 'packages/hydrate/src/gatekeeper-egress-env.ts' && /\bNO_PROXY\b/i.test(read(f)));
    assert.deepEqual(offenders, []);
  });
});

describe('E5 every model call is metered', () => {
  it('no landing zone grants tunnel access to a model provider host', () => {
    const found = landingZoneEgressHosts().filter((v) => MODEL_HOSTS.some((re) => re.test(v.detail)));
    expectOnlyBaselined('E5', found.map((v) => ({ ...v, rule: 'E5' })));
  });
});

describe('§6.6 mind storage belongs to the shim', () => {
  it('no landing zone grants cartridges tunnel access to object storage', () => {
    const found = landingZoneEgressHosts().filter((v) => /(\.s3[.-]|storage\.googleapis\.com|blob\.core\.windows\.net)/.test(v.detail));
    expectOnlyBaselined('M1', found.map((v) => ({ ...v, rule: 'M1' })));
  });
});

describe('E6 network-enforced (AWS & GCP landing zones)', () => {
  const network = read('landing-zones/aws/network.tf');
  it('the agent route table has no routes, and Terraform owns its route list (AWS)', () => {
    const table = network.match(/resource "aws_route_table" "agents" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.ok(table, 'agent route table not found');
    assert.doesNotMatch(table, /\broute\s*\{/);
    // Without an assigned `route` list a route added by hand, or left behind when a `route` block is deleted, stays
    // live (the IGW route applied 2026-09-20 survived its removal from the code that way). The list is assigned, never
    // a dynamic block: in default mode it is the empty list, in existing-VPC mode only the island's peering routes.
    assert.match(table, /\n\s*route\s*=\s*concat\(local\.agents_peering_routes, local\.agents_endpoints_off_routes\)\s*\n/);
    assert.doesNotMatch(table, /dynamic\s+"route"/);
    const routes = network.match(/agents_peering_routes\s*=\s*var\.existing_vpc_id == null \? \[\] : \[[\s\S]*?\n  \]\n/)?.[0] ?? '';
    assert.ok(routes, 'agents_peering_routes must be empty in default mode');
    assert.match(network, /agents_endpoints_off_routes = var\.existing_vpc_id == null && var\.vpc_endpoints_mode == "off"/);
    assert.match(routes, /vpc_peering_connection_id\s*=\s*aws_vpc_peering_connection\.island\[0\]\.id/);
    for (const f of ['gateway_id', 'transit_gateway_id', 'egress_only_gateway_id', 'carrier_gateway_id', 'core_network_arn', 'local_gateway_id', 'vpc_endpoint_id']) {
      assert.match(routes, new RegExp(`\\b${f}\\s*=\\s*null`), `${f} must stay null on the agent routes`);
    }
    assert.doesNotMatch(routes, /0\.0\.0\.0\/0/);
    // S8: option B peering route destinations are the operator's egress subnet CIDRs only, never a default route.
    assert.match(routes, /concat\(data\.aws_subnet\.existing_service\[\*\]\.cidr_block,\s*local\.island_egress_subnet_cidrs\)/);
    assert.match(network, /island_egress_subnet_cidrs\s*=\s*data\.aws_subnet\.existing_egress\[\*\]\.cidr_block/);
    // S9, S8: the only aws_route allowed in network.tf are the return routes (they edit the operator's service tables, and
    // under option B the operator's egress tables, never the agents table, which keeps its inline routes).
    assert.deepEqual([...network.matchAll(/resource "aws_route" "([^"]+)"/g)].map((m) => m[1]), ['service_to_island', 'island_egress_return']);
    assert.match(network.match(/resource "aws_route" "island_egress_return" \{[\s\S]*?\n\}/)?.[0] ?? '', /for_each\s*=\s*local\.island_option_b \?[^\n]*existing_egress_route_table_ids/);
    assert.doesNotMatch(network.match(/resource "aws_route" "island_egress_return" \{[\s\S]*?\n\}/)?.[0] ?? '', /aws_route_table\.agents/);
    assert.doesNotMatch(network.match(/resource "aws_route" "service_to_island" \{[\s\S]*?\n\}/)?.[0] ?? '', /aws_route_table\.agents/);
    assert.doesNotMatch(network, /route_table_id\s*=\s*aws_route_table\.agents\.id[\s\S]{0,200}(gateway_id|nat_gateway_id)/);
  });
  it('the service route table lets aws_route own its default route, with no inline `route = []` (AWS)', () => {
    const table = network.match(/resource "aws_route_table" "service_private" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.ok(table, 'service route table not found');
    // An inline route list and a separate aws_route resource on the same table fight: every other apply deleted the
    // default route (and with it all private-service egress).
    assert.doesNotMatch(table, /\broute\s*(=|\{)/);
    assert.match(read('landing-zones/aws/egress.tf'), /resource "aws_route" "service_default_dual_homed"/);
  });
  it('agents get no public IP (AWS)', () => {
    assert.match(read('landing-zones/aws/ecs.tf'), /FACTORY_ECS_ASSIGN_PUBLIC_IP", value = "false"/);
  });
  it('the agent security group has no open egress, and Terraform owns its whole egress list (AWS)', () => {
    // Inline egress is authoritative: an apply revokes any rule added outside Terraform. A separate egress-rule
    // resource on this group would make the list non-authoritative again (and fight the inline blocks).
    // Every AWS landing-zone file, not only network.tf: a rule anywhere would bypass the authoritative list.
    for (const f of files('landing-zones/aws', (p) => p.endsWith('.tf'))) {
      for (const m of read(f).matchAll(/resource "(aws_vpc_security_group_egress_rule|aws_security_group_rule)" "[^"]+" \{[\s\S]*?\n\}/g)) {
        assert.doesNotMatch(m[0], /security_group_id\s*=\s*aws_security_group\.agents\.id/, `${f}: ${m[0]}`);
      }
    }
    const sg = network.match(/resource "aws_security_group" "agents" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.ok(sg, 'agent security group not found');
    const rules = [...sg.matchAll(/\n {2}egress \{([\s\S]*?)\n {2}\}/g)].map((m) => m[1]);
    assert.ok(rules.length > 0, 'agent egress must be declared inline');
    const allowedCidrs = new Set(['"${cidrhost(local.agents_vpc_cidr, 2)}/32"', '"169.254.170.2/32"', '"0.0.0.0/0"']);
    const allowedGroups = new Set(['aws_security_group.control_plane.id', 'aws_security_group.gatekeeper_egress.id', 'aws_security_group.endpoints.id']);
    for (const r of rules) {
      assert.doesNotMatch(r, /::\/0|ipv6_cidr_blocks|self\s*=\s*true/, r);
      if (/0\.0\.0\.0\/0/.test(r)) assert.match(r, /local\.interface_endpoints_on \? \[\] : \["0\.0\.0\.0\/0"\]/, 'open 443 is only for vpc_endpoints_mode = off');
      assert.match(r, /protocol\s*=\s*"(tcp|udp)"/, `agent egress must name tcp or udp: ${r}`);
      for (const c of r.match(/cidr_blocks\s*=\s*\[([^\]]*)\]/)?.[1].match(/"[^"]*"/g) ?? []) {
        assert.ok(allowedCidrs.has(c), `agent egress to ${c} (only the VPC resolver, ECS metadata, and endpoints-off AWS APIs)`);
      }
      for (const g of r.match(/security_groups\s*=\s*\[([^\]]*)\]/)?.[1].split(',').map((x) => x.trim()).filter(Boolean) ?? []) {
        assert.ok(allowedGroups.has(g) || g === 'aws_security_group.endpoints.id', `agent egress to ${g} (only the control plane, gatekeeper-egress and endpoints)`);
      }
      for (const pl of r.match(/prefix_list_ids\s*=\s*\[([^\]]*)\]/)?.[1].split(',').map((x) => x.trim()).filter(Boolean) ?? []) {
        assert.equal(pl, 'aws_vpc_endpoint.s3.prefix_list_id');
      }
    }
  });
  it('option B (S24): the island-side rule to the egress subnet CIDRs is on the control plane only, 8081 only; the agents allowlist is not widened (AWS)', () => {
    // Explicit exemption: the island service tier (control plane) may reach the operator egress subnet CIDRs on 8081 under
    // option B. The agents group keeps its inline list (the two CIDRs above, no 0.0.0.0/0) and gets no such rule.
    const rule = network.match(/resource "aws_vpc_security_group_egress_rule" "control_plane_to_gatekeeper_egress" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.ok(rule, 'control_plane_to_gatekeeper_egress not found');
    assert.match(rule, /security_group_id\s*=\s*aws_security_group\.control_plane\.id/);
    assert.match(rule, /from_port\s*=\s*8081\s*\n\s*to_port\s*=\s*8081/);
    assert.match(rule, /cidr_ipv4\s*=\s*each\.value/);
    assert.doesNotMatch(rule, /0\.0\.0\.0\/0|aws_security_group\.agents/);
    assert.match(network, /control_plane_to_gw_8081\s*=\s*local\.island_option_b \? \{ for i, c in local\.island_egress_subnet_cidrs/);
    const sg = network.match(/resource "aws_security_group" "agents" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.doesNotMatch(sg, /island_egress_subnet_cidrs|gatekeeper_egress_subnet_cidrs|existing_egress/);
  });
  it('GCP: no Cloud NAT except an egress_mode = "nat" NAT scoped to the gatekeeper-egress subnet only', () => {
    const gcpNet = read('landing-zones/gcp/network.tf');
    const nats = gcpNet.match(/resource "google_compute_router_nat" "\w+" \{[\s\S]*?\n\}/g) ?? [];
    assert.equal(nats.length, 1, 'exactly one Cloud NAT resource');
    assert.match(nats[0], /count\s*=\s*var\.egress_mode == "nat"/);
    assert.match(nats[0], /source_subnetwork_ip_ranges_to_nat\s*=\s*"LIST_OF_SUBNETWORKS"/);
    assert.match(nats[0], /name\s*=\s*google_compute_subnetwork\.egress\.id/);
    assert.doesNotMatch(nats[0], /google_compute_subnetwork\.(agents|services)\.id/);
  });
  it('GCP: agents and add-ons are denied all egress except Private Google Access and gatekeeper-egress', () => {
    const gcpNet = read('landing-zones/gcp/network.tf');
    assert.match(gcpNet, /target_tags\s*=\s*\["factory-agent", "factory-addon"\]\s*destination_ranges\s*=\s*\["0\.0\.0\.0\/0"\]\s*deny \{ protocol = "all" \}/);
    assert.match(read('landing-zones/gcp/cloud_run.tf'), /subnetwork = google_compute_subnetwork\.agents\.id\s*tags\s*=\s*\["factory-agent"\]/);
  });
  it('GCP: gatekeeper-egress is dual-homed by default (edge VPC NIC), and egress_mode none needs an acknowledgement', () => {
    const vars = read('landing-zones/gcp/variables.tf');
    assert.match(vars, /variable "egress_mode" \{[\s\S]*?default\s*=\s*"dual_homed"/);
    const eg = read('landing-zones/gcp/egress.tf');
    assert.match(eg, /subnetwork = google_compute_subnetwork\.edge\[0\]\.id/);
    assert.match(eg, /var\.egress_mode != "none" \|\| var\.acknowledge_no_egress/);
    // Only the edge NIC may carry an access_config (external IP).
    assert.equal((eg.match(/access_config/g) ?? []).length, 1);
    assert.doesNotMatch(read('landing-zones/gcp/cloud_run.tf'), /resource "google_cloud_run_v2_service" "gatekeeper_egress"/);
  });
});

describe('LG1 single ledger writer (AWS & GCP landing zones)', () => {
  it('the control plane deploys stop-then-start, never side by side (AWS)', () => {
    const svc = read('landing-zones/aws/ecs.tf').match(/resource "aws_ecs_service" "control_plane" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.ok(svc, 'control-plane service not found');
    assert.match(svc, /deployment_minimum_healthy_percent\s*=\s*0\b/);
    assert.match(svc, /deployment_maximum_percent\s*=\s*100\b/);
  });
  it('the control plane Cloud Run service caps max_instance_count at 1 (GCP)', () => {
    const cp = read('landing-zones/gcp/cloud_run.tf').match(/resource "google_cloud_run_v2_service" "control_plane" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.ok(cp, 'GCP control-plane service not found');
    assert.match(cp, /max_instance_count\s*=\s*1\b/);
  });
  it('the control plane takes the ledger lease before opening the ledger', () => {
    const src = read('packages/control-plane/src/index.ts');
    const lease = src.indexOf('ledgerLease.acquire()');
    const open = src.indexOf('new FileLedger(');
    assert.ok(lease > 0 && open > lease, 'lease must be acquired before the ledger is opened');
  });
});

describe('E2–E4 the gatekeeper-egress attributes, ledgers, and gates every egress path', { concurrency: false }, () => {
  const tokens = new RunTokens('conformance-run-token-key-0123456789');
  const ledger: Array<Record<string, unknown>> = [];
  let ctx: RunContext;
  let token = '';
  let seq = 0;
  let upstream: http.Server;
  let upPort = 0;
  let gatekeeperEgress: http.Server;
  let port = 0;

  const control: ControlClient = {
    async runContext(runId) {
      return runId === ctx.run.runId ? structuredClone(ctx) : null;
    },
    async requestApproval() {
      throw new Error('not used');
    },
    async consumeApproval() {
      return false;
    },
    async ledger(event) {
      ledger.push(event);
    },
  };

  const listen = async (s: http.Server) => {
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return (s.address() as net.AddressInfo).port;
  };
  const settle = () => new Promise((r) => setTimeout(r, 30));

  /** Raw proxy request: CONNECT or absolute-URI forward proxy. Returns the status line. */
  const proxy = (line: string, auth?: string) =>
    new Promise<string>((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => s.write(`${line}\r\nHost: x\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}\r\n`));
      s.once('data', (b) => {
        resolve(b.toString().split('\r\n')[0]);
        s.destroy();
      });
    });
  const route = (auth?: string) =>
    new Promise<number>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/svc/ping', method: 'GET', headers: auth ? { authorization: auth } : {} }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.end();
    });

  before(async () => {
    upstream = http.createServer((_req, res) => res.end('{}'));
    upPort = await listen(upstream);
    gatekeeperEgress = createGatekeeperEgress({
      routes: [{ id: 'svc', kind: 'http', upstream: `http://127.0.0.1:${upPort}` }],
      prices: {},
      runTokens: tokens,
      control,
      providers: [],
      contextTtlMs: 0,
      // E1: a grant is a name; this one stands for the test's own loopback upstream.
      privateHosts: ['tunnel.example.com'],
      resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    port = await listen(gatekeeperEgress);
  });
  after(async () => {
    await new Promise<void>((r) => gatekeeperEgress.close(() => r()));
    await new Promise<void>((r) => upstream.close(() => r()));
  });
  beforeEach(async () => {
    ledger.length = 0;
    const runId = `run-${++seq}`;
    ctx = { run: { runId, agentId: 'agent-x', state: 'WORKING', live: true }, agentState: 'WORKING', policy: { routes: ['svc'], hosts: [`tunnel.example.com:${upPort}`] }, spend: { run: 0, day: 0, month: 0 } };
    token = await tokens.mint({ runId, agentId: 'agent-x' });
  });

  const basic = () => `Basic ${Buffer.from(`run:${token}`).toString('base64')}`;

  it('E2: every path rejects a request without a run token', async () => {
    assert.equal(await route(), 401);
    assert.match(await proxy(`CONNECT tunnel.example.com:${upPort} HTTP/1.1`), / 401 /);
    assert.match(await proxy(`GET http://tunnel.example.com:${upPort}/ HTTP/1.1`), / 401 /);
  });

  it('E3: every allowed path writes a ledger row attributed to the run', async () => {
    assert.equal(await route(`Bearer ${token}`), 200);
    assert.match(await proxy(`CONNECT tunnel.example.com:${upPort} HTTP/1.1`, basic()), / 200 /);
    assert.match(await proxy(`GET http://tunnel.example.com:${upPort}/ HTTP/1.1`, basic()), / 200 /);
    await settle();
    const rows = ledger.filter((e) => e.runId === ctx.run.runId && e.agentId === 'agent-x');
    assert.ok(rows.some((e) => e.action === 'EGRESS_TUNNEL' && e.host === 'tunnel.example.com'), 'CONNECT tunnel not ledgered with its host');
    assert.ok(rows.some((e) => e.action === 'EGRESS_PROXY'), 'forward proxy not ledgered');
    assert.ok(rows.length >= 3, 'route call not ledgered');
  });

  it('E3/E4: a denied host is refused and ledgered', async () => {
    assert.match(await proxy('CONNECT evil.example:443 HTTP/1.1', basic()), / 403 /);
    await settle();
    assert.ok(ledger.some((e) => String(e.action).startsWith('EGRESS_DENIED_HOST')));
  });

  it('E4: an isolated agent cannot egress on any path', async () => {
    ctx.agentState = 'ISOLATED';
    assert.notEqual(await route(`Bearer ${token}`), 200);
    assert.match(await proxy(`CONNECT tunnel.example.com:${upPort} HTTP/1.1`, basic()), / 403 /);
    assert.match(await proxy(`GET http://tunnel.example.com:${upPort}/ HTTP/1.1`, basic()), / 403 /);
  });
});

describe('E10 systems are factory data', () => {
  it('no landing zone gives the gatekeeper-egress a route other than a model route', () => {
    for (const f of files('landing-zones', (p) => /\.(tf|ya?ml)$/.test(p))) {
      const text = read(f);
      for (const m of text.matchAll(/variable "gatekeeper_egress_routes"[\s\S]*?default\s*=\s*"(\[[^"]*(?:\\"[^"]*)*\])"/g)) {
        const routes = JSON.parse(m[1].replace(/\\"/g, '"')) as Array<{ id: string; kind: string }>;
        const systems = routes.filter((r) => r.kind !== 'llm' && r.kind !== 'models').map((r) => r.id);
        assert.deepEqual(systems, [], `${f}: non-model routes belong in the factory's systems store (E10)`);
      }
    }
  });

  it('the gatekeeper-egress receives only gatekeeper_egress_routes (no migration list) in the AWS landing zone', () => {
    const iam = read('landing-zones/aws/iam.tf');
    assert.match(iam, /gatekeeper_egress_routes\s*=\s*var\.gatekeeper_egress_routes\s*$/m);
  });

  it('the platform code carries no list of systems', () => {
    const offenders = files('packages', (p) => /\/src\/.*\.tsx?$/.test(p) && !/\.test\.tsx?$/.test(p))
      .filter((f) => /BASELINE_SYSTEMS|seedBaseline/.test(read(f)));
    assert.deepEqual(offenders, []);
    assert.doesNotMatch(read('packages/control-plane/src/systems.ts'), /upstream:\s*['"`]https?:/, 'systems.ts must not define a system');
  });
});

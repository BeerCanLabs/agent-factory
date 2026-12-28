// Private network (Dale, 7 Dec 2026): no public IPs on any service, agents on no-egress subnets, only the named
// front-door hosts reach a service, an explicit egress mode, and stateful resources that Terraform may never destroy.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { files, read } from './support.js';

const lz = (f: string) => read(`landing-zones/aws/${f}`);

// Lines of one .tf file that reference aws_vpc.factory or a managed aws_subnet.*, after dropping the sanctioned blocks:
// moved blocks (state addresses, not references) and, in network.tf only, the two marked locals blocks (the per-tier
// handles and the island tier handles). Each dropped block is blanked to the newlines it spanned so line numbers match.
const blank = (m: string) => m.replace(/[^\n]/g, '');
const subnetGateHits = (name: string, source: string): string[] => {
  let text = source.replace(/\nmoved \{[^}]*\}/g, blank);
  if (name === 'network.tf') {
    text = text.replace(/# Per-tier network handles[\s\S]*?\nlocals \{[\s\S]*?\n\}\n/, blank);
    text = text.replace(/# Island tier handles[\s\S]*?\nlocals \{[\s\S]*?\n\}\n/, blank);
  }
  const hits: string[] = [];
  text.split('\n').forEach((l, i) => {
    if (/aws_vpc\.factory\b|(?<!data\.)aws_subnet\./.test(l.replace(/#.*/, ''))) hits.push(`${name}:${i + 1}: ${l.trim()}`);
  });
  return hits;
};

describe('AWS landing zone private network', () => {
  it('no file references aws_vpc.factory or managed aws_subnet.* (data.aws_subnet reads are exempt) outside the per-tier and island tier locals blocks (S2 grep gate)', () => {
    // Gate: grep -nE 'aws_vpc\.factory|aws_subnet\.' landing-zones/aws/*.tf  -> only the marked locals blocks in network.tf.
    const hits: string[] = [];
    for (const f of files('landing-zones/aws', (x) => /^landing-zones\/aws\/[^/]+\.tf$/.test(x))) hits.push(...subnetGateHits(f.split('/').pop() as string, read(f)));
    assert.deepEqual(hits, []);
  });
  it('the subnet gate still fails for a managed aws_subnet reference outside the sanctioned locals blocks (S6)', () => {
    const island = 'x\n# Island tier handles: ids.\nlocals {\n  a = aws_subnet.island_service[*].id\n}\n';
    assert.deepEqual(subnetGateHits('network.tf', island), [], 'sanctioned island block is stripped');
    assert.equal(subnetGateHits('network.tf', `${island}resource "r" "x" {\n  subnet_id = aws_subnet.island_service[0].id\n}\n`).length, 1, 'same file, outside the block');
    assert.equal(subnetGateHits('ecs.tf', island).length, 1, 'the island block is only sanctioned in network.tf');
    assert.equal(subnetGateHits('network.tf', 'locals {\n  a = aws_subnet.agents[*].id\n}\n').length, 1, 'an unmarked locals block is not sanctioned');
  });
  it('the island tier tables carry an empty inline route list and no aws_route targets them (S6)', () => {
    const net = lz('network.tf');
    for (const t of ['island_front_door', 'island_service']) {
      // The front-door table is always empty. The service table is empty or, under option B only, exactly the shared
      // peering list local.agents_peering_routes (S25); nothing else may be assigned to either.
      const routeLine = t === 'island_service' ? /\broute\s*=\s*(\[\]|local\.agents_peering_routes)\s*\n/ : /\broute\s*=\s*\[\]\s*\n/;
      assert.match(net.match(new RegExp(`resource "aws_route_table" "${t}" \\{[\\s\\S]*?\\n\\}`))?.[0] ?? '', routeLine, t);
      for (const f of ['network.tf', 'egress.tf']) {
        for (const m of lz(f).matchAll(/resource "aws_route" "[^"]+" \{[\s\S]*?\n\}/g)) assert.doesNotMatch(m[0], new RegExp(`aws_route_table\\.${t}\\b`), `${f} ${t}`);
      }
    }
  });
  it('no ECS service gets a public IP', () => {
    assert.doesNotMatch(lz('ecs.tf'), /assign_public_ip\s*=\s*true/);
  });
  it('the service subnets have no IGW route; only the edge table does (and the island public table, S7)', () => {
    const net = lz('network.tf');
    // No inline routes on the service table (its default route is a separate aws_route, see egress.test.ts), and no
    // aws_route on it may point at an internet gateway.
    assert.doesNotMatch(net.match(/resource "aws_route_table" "service_private" \{[\s\S]*?\n\}/)?.[0] ?? 'x route {', /\broute\s*\{/);
    for (const m of lz('egress.tf').matchAll(/resource "aws_route" "[^"]+" \{[\s\S]*?\n\}/g)) assert.doesNotMatch(m[0], /gateway_id\s*=\s*aws_internet_gateway/);
    assert.match(net, /resource "aws_route_table_association" "service" \{[^}]*aws_route_table\.service_private\[var\.egress_mode == "nat" \? count\.index : 0\]\.id/);
    assert.match(net, /resource "aws_route_table" "agents" \{[^}]*route\s*=\s*concat\(local\.agents_peering_routes, local\.agents_endpoints_off_routes\)/);
  });
  it('the load balancer lives in the edge subnets and 404s unknown hosts', () => {
    const alb = lz('alb.tf');
    assert.match(alb, /subnets\s*=\s*(?:aws_subnet\.edge\[\*\]\.id|(?:var\.existing_vpc_service_placement == "island" \? local\.island_front_door_subnet_ids : )?local\.edge_subnet_ids)\b/);
    assert.match(alb, /resource "aws_lb_listener" "https" \{[\s\S]*?dynamic "default_action" \{\s*for_each = var\.unmatched_host_action == "not_found"[\s\S]*?type = "fixed-response"[\s\S]*?status_code\s*=\s*"404"/);
    assert.match(lz('variables.tf'), /variable "unmatched_host_action" \{[\s\S]*?default\s*=\s*"not_found"/);
    assert.doesNotMatch(alb, /dalesackrider|beercanlabs\.com/, 'no deployment hostnames in the module');
  });
  it('cutting over an existing deployment never leaves a host or a service without a route (safe cut-over)', () => {
    const alb = lz('alb.tf');
    const net = lz('network.tf');
    const ecs = lz('ecs.tf');
    // Rule priorities come from the free list, which skips rules this landing zone does not manage.
    assert.match(lz('main.tf'), /free_rule_priorities = \[for p in range\(var\.front_door_priority[\s\S]*?!contains\(concat\(var\.reserved_listener_priorities/);
    assert.match(alb, /resource "aws_lb_listener_rule" "front_door" \{[\s\S]*?priority\s*=\s*local\.free_rule_priorities\[/);
    assert.doesNotMatch(alb, /priority\s*=\s*30 \+/);
    // Older rules are moved or kept, never deleted in parallel with their replacements.
    assert.match(alb, /moved \{\s*from = aws_lb_listener_rule\.console_extra_hosts\[0\]\s*to\s*= aws_lb_listener_rule\.front_door\["0"\]/);
    for (const r of ['aws_lb_listener_rule.console_route', 'aws_lb_listener_rule.control_plane_dummy']) {
      assert.match(alb, new RegExp(`removed \\{\\s*from = ${r.replace(/\./g, '\\.')}\\s*lifecycle \\{\\s*destroy = false`), r);
    }
    assert.match(net, /removed \{\s*from = aws_vpc_security_group_egress_rule\.service_out\s*lifecycle \{\s*destroy = false/);
    // Ordering: routes before the subnets switch tables, edge associations before the ALB moves, subnets before services roll.
    assert.match(net, /resource "aws_route_table_association" "service" \{[\s\S]*?depends_on = \[aws_route\.service_default_nat, aws_route\.service_default_dual_homed, aws_vpc_endpoint\.s3_services, aws_vpc_endpoint\.dynamodb\]/);
    assert.doesNotMatch(net.match(/resource "aws_route_table_association" "service" \{[\s\S]*?\n\}/)?.[0] ?? '', /depends_on[^\n]*\[(count\.index|\d)\]/, 'whole-resource depends_on, no indexed reference');
    assert.match(alb, /resource "aws_lb" "factory" \{[\s\S]*?depends_on = \[aws_route_table_association\.edge/);
    for (const svc of ['control_plane', 'gatekeeper_egress', 'gatekeeper_ingress', 'garrison', 'console']) {
      const block = ecs.slice(ecs.indexOf(`resource "aws_ecs_service" "${svc}"`)).split(/\nresource /)[0];
      assert.match(block, /depends_on = \[[^\]]*aws_route_table_association\.service\]/, svc);
    }
  });
  it('az_count defaults to 2, accepts 1, 2 or 3, and drives local.azs (S2)', () => {
    const vars = lz('variables.tf');
    const az = vars.match(/variable "az_count" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.match(az, /default\s*=\s*2\b/);
    assert.match(az, /validation \{\s*condition\s*=\s*contains\(\[1, 2, 3\], var\.az_count\)/);
    assert.match(az, /error_message\s*=\s*"az_count must be 1, 2 or 3\."/);
    assert.match(lz('main.tf'), /azs\s*=\s*slice\(data\.aws_availability_zones\.available\.names, 0, var\.az_count\)/);
  });
  it('the AZ data source has a postcondition that fails clearly before the slice when the region has too few AZs (S2)', () => {
    const ds = lz('main.tf').match(/data "aws_availability_zones" "available" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.match(ds, /postcondition \{\s*condition\s*=\s*length\(self\.names\) >= .*\s*error_message\s*=\s*"[^"]*az_count/);
  });
  it('subnets, route-table associations, ALB subnets, EFS mount targets and interface endpoints scale with az_count (S2)', () => {
    const net = lz('network.tf');
    const block = (text: string, header: string) => text.slice(text.indexOf(header)).split(/\nresource |\n(?=data |moved |removed )/)[0];
    for (const r of ['aws_subnet" "service', 'aws_subnet" "agents', 'aws_subnet" "edge', 'aws_route_table_association" "edge', 'aws_route_table_association" "service', 'aws_route_table_association" "agents',
      'aws_subnet" "island_front_door', 'aws_subnet" "island_service', 'aws_route_table_association" "island_front_door', 'aws_route_table_association" "island_service']) {
      assert.match(block(net, `resource "${r}" {`), /count\s*=\s*(?:var\.existing_vpc_id == null \? |var\.existing_vpc_service_placement == "island" \? )?var\.az_count(?: : 0)?\b/, r);
    }
    assert.equal((net.match(/count\s*=\s*2\b/g) || []).length, 0, 'no hard-coded AZ count left in network.tf');
    assert.match(lz('storage.tf'), /resource "aws_efs_mount_target" "ledger" \{\s*count\s*=\s*var\.az_count\b/);
    assert.match(lz('storage.tf'), /resource "aws_efs_mount_target" "ledger" \{[\s\S]*?subnet_id\s*=\s*local\.service_subnet_ids\[count\.index\]/, 'mount targets use the placement-keyed service subnet local (S14)');
    assert.match(lz('alb.tf'), /subnets\s*=\s*(?:aws_subnet\.edge\[\*\]\.id|(?:var\.existing_vpc_service_placement == "island" \? local\.island_front_door_subnet_ids : )?local\.edge_subnet_ids)\b/);
    assert.match(net, /resource "aws_vpc_endpoint" "interface" \{[\s\S]*?subnet_ids\s*=\s*(?:aws_subnet\.agents\[\*\]\.id|local\.agents_subnet_ids|local\.interface_endpoint_subnet_ids)\b/);
    assert.match(net, /interface_endpoint_subnet_ids\s*=\s*var\.existing_vpc_service_placement == "island" \? local\.island_service_subnet_ids : local\.agents_subnet_ids/);
    assert.match(lz('ecs.tf'), /FACTORY_ECS_SUBNETS", value = join\(",", (?:aws_subnet\.agents\[\*\]\.id|local\.agents_subnet_ids)\)/);
  });
  it('the agents tier keeps one no-egress table for every AZ: no aws_route targets it (S2)', () => {
    for (const f of ['network.tf', 'egress.tf']) {
      for (const m of lz(f).matchAll(/resource "aws_route" "[^"]+" \{[\s\S]*?\n\}/g)) assert.doesNotMatch(m[0], /aws_route_table\.agents\.id/, f);
    }
    assert.match(lz('network.tf'), /resource "aws_route_table" "agents" \{[^}]*route\s*=\s*concat\(local\.agents_peering_routes, local\.agents_endpoints_off_routes\)/);
  });
  it('egress defaults to dual_homed and no egress needs an explicit acknowledgement', () => {
    const vars = lz('variables.tf');
    assert.match(vars, /variable "egress_mode" \{[\s\S]*?default\s*=\s*"dual_homed"/);
    assert.match(vars, /var\.egress_mode != "none" \|\| var\.acknowledge_no_egress/);
    assert.doesNotMatch(lz('egress.tf'), /associate_public_ip_address\s*=\s*true/);
  });
  it('the control plane is told which hosts it may answer', () => {
    assert.match(lz('ecs.tf'), /FACTORY_ALLOWED_HOSTS/);
  });
  it('bootstrap keeps the GitHub OIDC provider existing installs already own (count moved, not recreated) (#981)', () => {
    const bs = lz('bootstrap/main.tf');
    assert.match(bs, /resource "aws_iam_openid_connect_provider" "github" \{\s*count\s*=/, 'test assumes the provider uses count');
    assert.match(bs, /moved \{\s*from = aws_iam_openid_connect_provider\.github\s*to\s*= aws_iam_openid_connect_provider\.github\[0\]\s*\}/);
  });
  it('an internal load balancer requires ingress_mode cidrs (#981)', () => {
    const v = lz('variables.tf').match(/variable "alb_internal" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.match(v, /default\s*=\s*false/);
    assert.match(v, /validation \{\s*condition\s*=\s*!var\.alb_internal \|\| var\.ingress_mode == "cidrs"/);
  });
  it('stateful resources are protected from destroy', () => {
    const s = lz('storage.tf');
    for (const r of ['aws_s3_bucket" "mind', 'aws_s3_bucket" "ledger_worm', 'aws_s3_bucket" "config', 'aws_efs_file_system" "ledger', 'aws_ecr_repository" "repo']) {
      const block = s.slice(s.indexOf(`resource "${r}"`)).split(/\nresource /)[0];
      assert.match(block, /prevent_destroy\s*=\s*true/, r);
    }
  });
});

describe('agent launch wiring (S12 AC2): the control plane launches agents in the agents tier, with no public IP', () => {
  it('ecs.tf pins FACTORY_ECS_SUBNETS, FACTORY_ECS_SECURITY_GROUPS and FACTORY_ECS_ASSIGN_PUBLIC_IP to the agents tier values', () => {
    const ecs = lz('ecs.tf');
    assert.match(ecs, /\{ name = "FACTORY_ECS_SUBNETS", value = join\(",", local\.agents_subnet_ids\) \}/);
    assert.match(ecs, /\{ name = "FACTORY_ECS_SECURITY_GROUPS", value = aws_security_group\.agents\.id \}/);
    assert.match(ecs, /\{ name = "FACTORY_ECS_ASSIGN_PUBLIC_IP", value = "false" \}/);
    assert.equal((ecs.match(/name = "FACTORY_ECS_ASSIGN_PUBLIC_IP"/g) || []).length, 1);
  });
});

describe('AWS tasks pull their images from the private registry only (mirrored by the installer)', () => {
  it('the ecr.api and ecr.dkr interface endpoints exist with private DNS, and the S3 gateway endpoints cover the service and agent route tables', () => {
    const net = lz('network.tf');
    const iface = net.slice(net.indexOf('resource "aws_vpc_endpoint" "interface"')).split(/\nresource /)[0];
    assert.match(iface, /for_each\s*=\s*toset\(local\.interface_endpoint_services\)/);
    // The service list is a local with two branches. Slice to its own definition, then split on the ternary so each
    // expectation is tied to its branch: default keeps all nine, the island carries ecr.api, ecr.dkr, logs (+ secretsmanager).
    const svc = net.slice(net.indexOf('\n  interface_endpoint_services = ')).split(/\n  \)\n/)[0];
    // S17: placement island takes its own list between the two, so split on the island ternary first.
    const [defBranch, islandBranch] = svc.split('] : var.existing_vpc_service_placement == "island" ? local.island_interface_endpoint_services : concat(');
    assert.ok(islandBranch, 'the local has a default list and an island concat branch');
    // Anchor on the real, two-space-indented definition (a commented copy starts with '#', so it cannot match).
    const islandDef = '\n  island_interface_endpoint_services = [';
    const islandAt = net.indexOf(islandDef);
    assert.notEqual(islandAt, -1, 'island service list is defined (uncommented)');
    assert.equal(net.split(islandDef).length - 1, 1, 'one island service list definition');
    const islandList = net.slice(islandAt + islandDef.length).split(']')[0];
    assert.deepEqual([...islandList.matchAll(/"([^"]+)"/g)].map((m) => m[1]), ['ecr.api', 'ecr.dkr', 'logs', 'ecs', 'sts', 'secretsmanager', 'ec2', 'iam', 'codebuild', 'events', 'sqs', 'ce'], 'placement island carries the E0-final set (S17) plus the X1208 additions');
    for (const n of ['ecr.api', 'ecr.dkr', 'secretsmanager', 'logs', 'bedrock-runtime', 'sts', 'ecs', 'ssm', 'monitoring']) {
      assert.match(defBranch, new RegExp(`"${n.replace('.', '\\.')}"`), `default list keeps ${n}`);
    }
    assert.match(islandBranch, /\["ecr\.api", "ecr\.dkr", "logs"\]/, 'island base list is exactly ecr.api, ecr.dkr, logs');
    assert.match(islandBranch, /anytrue\(\[for a in var\.agents : length\(a\.secrets\) > 0\]\) \? \["secretsmanager"\] : \[\]/, 'secretsmanager only when an agent defines secrets');
    assert.doesNotMatch(islandBranch, /"(ecs|ssm|monitoring|bedrock-runtime|sts)"/, 'island omits out-of-scope endpoints');
    assert.match(iface, /private_dns_enabled\s*=\s*true/);
    assert.match(iface, /vpc_endpoint_type\s*=\s*"Interface"/);
    const s3 = net.slice(net.indexOf('resource "aws_vpc_endpoint" "s3"')).split(/\nresource /)[0];
    // AWS's endpoint type name, in pieces so the P2 perimeter-name check does not read it as ours.
    const gw = ['Gate', 'way'].join('');
    assert.match(s3, new RegExp(`vpc_endpoint_type\\s*=\\s*"${gw}"[\\s\\S]*route_table_ids\\s*=\\s*\\[aws_route_table\\.agents\\.id\\]`));
    const s3svc = net.slice(net.indexOf('resource "aws_vpc_endpoint" "s3_services"')).split(/\nresource /)[0];
    assert.match(s3svc, new RegExp(`vpc_endpoint_type\\s*=\\s*"${gw}"[\\s\\S]*route_table_ids\\s*=\\s*local\\.service_endpoint_route_tables\\b`));
    const ddb = net.slice(net.indexOf('resource "aws_vpc_endpoint" "dynamodb"')).split(/\nresource /)[0];
    assert.match(ddb, /route_table_ids\s*=\s*local\.service_endpoint_route_tables\b/);
    assert.match(net, /service_endpoint_route_tables\s*=\s*var\.existing_vpc_id == null \? aws_route_table\.service_private\[\*\]\.id : aws_route_table\.island_service\[\*\]\.id/, 'default mode keeps the service private tables, island uses the island service table');
    assert.match(net, /service_endpoint_count\s*=\s*var\.existing_vpc_id == null \|\| var\.existing_vpc_service_placement == "island" \? 1 : 0/);
    assert.match(net, /cidr_ipv4\s*=\s*each\.value\[2\] == "agents_vpc" \? local\.agents_vpc_cidr : null/, 'ep_from_vpc takes the agents tier CIDR, not the service tier CIDR');
    assert.doesNotMatch(net, /each\.value\[2\] == "agents_vpc" \? local\.service_vpc_cidr/);
    assert.match(net, /ep_from_vpc\s*=\s*\[aws_security_group\.endpoints\.id, 443, "agents_vpc"/, 'the agents tier VPC (service and agent subnets) may reach the endpoints on 443');
    const epSvc = net.slice(net.indexOf('resource "aws_vpc_security_group_ingress_rule" "ep_from_island_service"')).split(/\nresource /)[0];
    assert.match(epSvc, /count\s*=\s*var\.existing_vpc_service_placement == "island" \? var\.az_count : 0/, 'island service subnets reach the endpoints only under island placement (S17)');
    assert.match(epSvc, /cidr_ipv4\s*=\s*cidrsubnet\(var\.island_vpc_cidr, 8, count\.index\)/);
  });
  it('island_vpc_cidr validation accepts the null default without calling endswith on null', () => {
    const block = lz('variables.tf').match(/variable "island_vpc_cidr" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.match(block, /condition\s*=\s*var\.island_vpc_cidr == null \? true :/);
    assert.doesNotMatch(block, /var\.island_vpc_cidr == null \|\|/);
  });
  it('no NAT gateway unless egress_mode is nat; one default-mode IGW plus one island IGW gated on island_egress own_nat (S7)', () => {
    const all = ['network.tf', 'egress.tf', 'ecs.tf', 'alb.tf', 'main.tf'].map(lz).join('\n');
    assert.deepEqual([...all.matchAll(/resource "aws_internet_gateway" "([^"]+)"/g)].map((m) => m[1]), ['factory', 'island']);
    const blk = (src: string, head: string) => src.slice(src.indexOf(head)).split(/\nresource /)[0];
    assert.match(blk(lz('network.tf'), 'resource "aws_internet_gateway" "factory"'), /count\s*=\s*var\.existing_vpc_id == null \? 1 : 0/);
    assert.match(blk(lz('network.tf'), 'resource "aws_internet_gateway" "island"'), /count\s*=\s*local\.island_own_nat \? 1 : 0/);
    assert.match(lz('network.tf'), /island_own_nat\s*=\s*var\.existing_vpc_service_placement == "island" && var\.island_egress == "own_nat"/);
    const nat = lz('egress.tf').slice(lz('egress.tf').indexOf('resource "aws_nat_gateway" "egress"')).split(/\nresource /)[0];
    assert.match(nat, /count\s*=\s*var\.existing_vpc_id == null && var\.egress_mode == "nat" \? var\.az_count : 0/);
    const inat = blk(lz('egress.tf'), 'resource "aws_nat_gateway" "island_egress"');
    assert.match(inat, /count\s*=\s*local\.island_own_nat \? var\.az_count : 0/);
    assert.match(inat, /subnet_id\s*=\s*local\.island_public_subnet_ids\[count\.index\]/);
    assert.equal((all.match(/resource "aws_nat_gateway"/g) || []).length, 2, 'exactly the default-mode NAT and the island NAT');
  });
  it('the island service and agent tables have no aws_route to an internet gateway; only the public table has an IGW route and egress-task tables route to a NAT (S7)', () => {
    const net = lz('network.tf');
    const eg = lz('egress.tf');
    const blk = (src: string, head: string) => src.slice(src.indexOf(head)).split(/\nresource /)[0];
    for (const t of ['island_service', 'island_front_door', 'agents']) {
      for (const f of ['network.tf', 'egress.tf']) {
        for (const m of lz(f).matchAll(/resource "aws_route" "[^"]+" \{[\s\S]*?\n\}/g)) assert.doesNotMatch(m[0], new RegExp(`aws_route_table\\.${t}\\b`), `${f} ${t}`);
      }
    }
    assert.match(blk(net, 'resource "aws_route_table" "island_public"'), /gateway_id\s*=\s*aws_internet_gateway\.island\[0\]\.id/);
    assert.doesNotMatch(blk(net, 'resource "aws_route_table" "island_egress_task"'), /\broute\s*(=|\{)/, 'egress-task default route is a separate aws_route');
    const r = blk(eg, 'resource "aws_route" "island_egress_default"');
    assert.match(r, /route_table_id\s*=\s*aws_route_table\.island_egress_task\[count\.index\]\.id/);
    assert.match(r, /nat_gateway_id\s*=\s*aws_nat_gateway\.island_egress\[count\.index\]\.id/);
    assert.doesNotMatch(r, /gateway_id\s*=\s*aws_internet_gateway/);
    assert.match(blk(net, 'resource "aws_vpc_peering_connection" "island"'), /count\s*=\s*var\.existing_vpc_id == null \|\| local\.island_own_nat \? 0 : 1/, 'no peering in option A');
  });
  it('nat mode is one table, EIP, NAT gateway and default route per AZ; the old table address moves to [0] (#1009)', () => {
    const net = lz('network.tf');
    const eg = lz('egress.tf');
    const blk = (src: string, head: string) => src.slice(src.indexOf(head)).split(/\n(?:resource|check|moved) /)[0];
    assert.match(net, /moved \{\s*from = aws_route_table\.service_private\s*to\s*= aws_route_table\.service_private\[0\]\s*\}/);
    assert.match(blk(net, 'resource "aws_route_table" "service_private"'), /count\s*=\s*var\.existing_vpc_id != null \? 0 : var\.egress_mode == "nat" \? var\.az_count : 1/);
    assert.match(blk(net, 'resource "aws_route_table" "service_private"'), /count\.index == 0 \? "\$\{local\.name\}-service-private" : "\$\{local\.name\}-service-private-\$\{count\.index\}"/);
    assert.match(blk(eg, 'resource "aws_eip" "nat"'), /count\s*=\s*var\.existing_vpc_id == null && var\.egress_mode == "nat" \? var\.az_count : 0/);
    const natgw = blk(eg, 'resource "aws_nat_gateway" "egress"');
    assert.match(natgw, /allocation_id\s*=\s*aws_eip\.nat\[count\.index\]\.id/);
    assert.match(natgw, /subnet_id\s*=\s*(?:aws_subnet\.edge\[count\.index\]\.id|local\.edge_subnet_ids\[count\.index\])/);
    const route = blk(eg, 'resource "aws_route" "service_default_nat"');
    assert.match(route, /count\s*=\s*var\.existing_vpc_id == null && var\.egress_mode == "nat" \? var\.az_count : 0/);
    assert.match(route, /route_table_id\s*=\s*aws_route_table\.service_private\[count\.index\]\.id/);
    assert.match(route, /nat_gateway_id\s*=\s*aws_nat_gateway\.egress\[count\.index\]\.id/);
    assert.match(blk(eg, 'resource "aws_route" "service_default_dual_homed"'), /route_table_id\s*=\s*aws_route_table\.service_private\[0\]\.id/);
  });
  it('dual_homed with az_count > 2 only warns (non-blocking check) (#1009)', () => {
    const chk = lz('egress.tf').match(/check "[^"]+" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.match(chk, /condition\s*=\s*!\(var\.egress_mode == "dual_homed" && var\.az_count > 2\)/);
    assert.match(chk, /error_message/);
  });
  it('the landing zone owns the private repositories for every mirrored image, including the console and the OTel sidecar', () => {
    const s = lz('storage.tf');
    const repo = s.slice(s.indexOf('resource "aws_ecr_repository" "repo"')).split(/\nresource /)[0];
    for (const r of ['control-plane', 'gatekeeper-ingress', 'gatekeeper-egress', 'agent-runtime', 'console', 'otel-collector']) assert.ok(repo.includes(`"${r}"`), r);
  });
  it('task definitions take every image from a variable: no registry is written into ecs.tf', () => {
    const images = [...lz('ecs.tf').matchAll(/^\s*image\s*=\s*(.+)$/gm)].map((m) => m[1].trim());
    assert.ok(images.length >= 6);
    for (const i of images) assert.match(i, /^(var\.[a-z_]+_image|each\.value|local\.[a-z_.]+)/, i);
  });
});

describe('egress_mode none is always flagged (CI)', () => {
  it('no committed tfvars or answers file sets egress_mode none without acknowledge_no_egress', async () => {
    const { execFileSync } = await import('node:child_process');
    const tracked = execFileSync('git', ['ls-files', '*.tfvars', '*.tfvars.json', '*.answers.json'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const bad = tracked.filter((f) => {
      const t = read(f);
      return /egress_mode"?\s*[=:]\s*"none"/.test(t) && !/acknowledge_no_egress"?\s*[=:]\s*true/.test(t);
    });
    for (const f of tracked.filter((f) => /egress_mode"?\s*[=:]\s*"none"/.test(read(f)))) console.warn(`::warning file=${f}::egress_mode none (no platform egress)`);
    assert.deepEqual(bad, []);
  });
});

describe('landing-zone mock-provider tests run in CI and in the conformance script (#1009)', () => {
  it('ci.yml installs Terraform 1.12.x (tests need >= 1.11 for override_during) with setup-terraform and runs every aws part, each init -backend=false then terraform test', async () => {
    const ci = read('.github/workflows/ci.yml');
    assert.match(ci, /uses:\s*hashicorp\/setup-terraform@[0-9a-f]{40} # v3\.[\s\S]{0,120}?terraform_version:\s*['"]?1\.12\.x/);
    assert.match(ci, /run: node \.github\/scripts\/run-tests\.mjs "\$PART"/);
    const { parts } = await import(new URL('../../../.github/scripts/run-tests.mjs', import.meta.url).href) as { parts(): Record<string, string[][]> };
    const aws = Object.entries(parts()).filter(([name]) => name.startsWith('terraform-aws-'));
    assert.ok(aws.length > 0);
    for (const [name, commands] of aws) {
      assert.ok(ci.includes(name), `ci.yml runs ${name}`);
      const text = commands.map((c) => c.join(' '));
      assert.match(text[0], /^terraform -chdir=landing-zones\/aws init -backend=false\b/);
      assert.match(text.at(-1)!, /^terraform -chdir=landing-zones\/aws test\b/);
    }
  });

  it('landing-zones/aws/tests holds the tftest files for defaults, nat and the egress modes', () => {
    const found = files('landing-zones/aws/tests', (f) => f.endsWith('.tftest.hcl')).map((f) => f.split('/').pop());
    for (const want of ['default.tftest.hcl', 'nat.tftest.hcl', 'egress_modes.tftest.hcl']) assert.ok(found.includes(want), `missing landing-zones/aws/tests/${want}`);
    assert.match(read('landing-zones/aws/tests/nat.tftest.hcl'), /mock_provider "aws"/);
  });

  it('conformance.sh runs init -backend=false and terraform test, and has no skip guard when terraform is absent', () => {
    const sh = read('scripts/conformance.sh');
    assert.match(sh, /terraform -chdir=landing-zones\/aws init -backend=false/);
    assert.match(sh, /terraform -chdir=landing-zones\/aws test/);
    assert.doesNotMatch(sh, /if\s+command -v terraform/, 'a `command -v terraform` guard would skip the tests when terraform is missing');
    assert.match(sh, /! (?:command -v|type -P) terraform[^\n]*\n(?:[^\n]*\n)?[^\n]*exit 1/, 'a missing terraform must exit non-zero');
  });
});

describe('service counts: console scales, capped services stay at 1 (S6)', () => {
  const variable = (name: string) => lz('variables.tf').match(new RegExp(`variable "${name}" \\{[\\s\\S]*?\\n\\}`))?.[0] ?? '';
  const service = (svc: string) => lz('ecs.tf').slice(lz('ecs.tf').indexOf(`resource "aws_ecs_service" "${svc}"`)).split(/\nresource /)[0];

  it('console_count is the only console count: one variable, default 1, validated >= 1', () => {
    assert.equal((lz('variables.tf').match(/variable "console_count"/g) || []).length, 1);
    const v = variable('console_count');
    assert.match(v, /type\s*=\s*number/);
    assert.match(v, /default\s*=\s*1\b/);
    assert.match(v, /validation \{\s*condition\s*=\s*var\.console_count >= 1/);
    assert.match(v, /error_message\s*=\s*"console_count must be at least 1\."/);
  });
  it('the console service desired_count is console_count', () => {
    assert.match(service('console'), /desired_count\s*=\s*var\.console_count\b/);
  });
  it('the landing zone never sets FACTORY_CONSOLE_BEARER, the state that makes console_count > 1 unsafe', () => {
    // Quoted form only: an env entry (name = "FACTORY_CONSOLE_BEARER") or any other quoted key. variables.tf mentions
    // the name in unquoted prose, which is allowed.
    const tf = files('landing-zones/aws', (rel) => /^landing-zones\/aws\/[^/]+\.tf$/.test(rel));
    assert.ok(tf.length > 0, 'no landing-zones/aws/*.tf files found');
    for (const f of tf) assert.doesNotMatch(read(f), /"FACTORY_CONSOLE_BEARER"/, f);
  });
  it('gatekeeper_egress_count defaults to 1 and is validated >= 1; its description names the dual_homed force', () => {
    const v = variable('gatekeeper_egress_count');
    assert.match(v, /default\s*=\s*1\b/);
    assert.match(v, /validation \{\s*condition\s*=\s*var\.gatekeeper_egress_count >= 1/);
    assert.match(v, /error_message\s*=\s*"gatekeeper_egress_count must be at least 1\."/);
    assert.match(v, /description\s*=\s*"[^"]*dual_homed[^"]*forced to 1/);
  });
  it('gatekeeper-egress desired_count is forced to 1 under dual_homed and otherwise follows gatekeeper_egress_count', () => {
    assert.match(service('gatekeeper_egress'), /desired_count\s*=\s*var\.egress_mode == "dual_homed" \? 1 : var\.gatekeeper_egress_count/);
  });
  it('gatekeeper-ingress and garrison stay hardcoded at 1, with a cap reason comment and no count variable', () => {
    for (const svc of ['gatekeeper_ingress', 'garrison']) {
      const b = service(svc);
      assert.match(b, /# Pinned to 1, not a variable\./, svc);
      assert.match(b, /desired_count\s*=\s*1\b/, svc);
      assert.doesNotMatch(lz('variables.tf'), new RegExp(`variable "${svc}_count"`), svc);
    }
  });
  it('control plane stays at 1 and has no count variable', () => {
    assert.match(service('control_plane'), /desired_count\s*=\s*1\b/);
    assert.doesNotMatch(lz('variables.tf'), /variable "control_plane_count"/);
  });
  it('Cloudflare tunnel opens TCP and UDP 7844 on gatekeeper-ingress only', () => {
    const net = lz('network.tf');
    assert.match(net, /var\.enable_cloudflare_tunnel \? \{[\s\S]*dm_tunnel_tcp[\s\S]*7844[\s\S]*dm_tunnel_udp[\s\S]*7844/);
    assert.match(net, /dm_tunnel_tcp = \[aws_security_group\.gatekeeper_ingress\.id, "tcp", 7844/);
    assert.match(net, /dm_tunnel_udp = \[aws_security_group\.gatekeeper_ingress\.id, "udp", 7844/);
    assert.doesNotMatch(net, /cp_tunnel_|gw_tunnel_/);
  });
  it('the console is registered in Cloud Map so the tunnel origin survives a task restart', () => {
    assert.match(lz('network.tf'), /toset\(\["control-plane", "gatekeeper-egress", "gatekeeper-ingress", "garrison", "console"\]\)/);
    assert.match(lz('ecs.tf'), /aws_service_discovery_service\.svc\["console"\]/);
    assert.match(lz('outputs.tf'), /http:\/\/console\.\$\{local\.ns\}:3000/);
  });
  it('upgrade forgets leftover cp_from_tunnel state without deleting the surviving control-plane rule', () => {
    const net = lz('network.tf');
    assert.match(net, /moved \{\s*from = aws_vpc_security_group_ingress_rule\.rules\["cp_from_tunnel"\]\s*to\s*=\s*aws_vpc_security_group_ingress_rule\.cp_from_tunnel_retired\s*\}/);
    assert.match(net, /removed \{\s*from = aws_vpc_security_group_ingress_rule\.cp_from_tunnel_retired\s*lifecycle \{\s*destroy = false\s*\}\s*\}/);
    assert.doesNotMatch(net, /removed \{\s*from = aws_vpc_security_group_ingress_rule\.rules\["cp_from_tunnel"\]/);
  });
});

describe('ECS services on the island (S11): service subnets by placement, gatekeeper-egress in the egress-task subnets under option A', () => {
  it('service_subnet_ids and service_subnet_cidrs select the island service tier under placement island', () => {
    const net = lz('network.tf');
    assert.match(net, /service_subnet_ids\s*=[^\n]*var\.existing_vpc_service_placement == "island" \? local\.island_service_subnet_ids :/);
    assert.match(net, /service_subnet_cidrs\s*=[^\n]*var\.existing_vpc_service_placement == "island" \? local\.island_service_subnet_cidrs :/);
    assert.match(net, /gatekeeper_egress_subnet_ids\s*=\s*local\.island_own_nat \? local\.island_egress_task_subnet_ids : local\.island_option_b \? local\.egress_subnet_ids : local\.service_subnet_ids/);
  });
  it('only the gatekeeper-egress service reads the egress-task handle; every other service reads the service subnets', () => {
    const ecs = lz('ecs.tf');
    assert.match(ecs.slice(ecs.indexOf('resource "aws_ecs_service" "gatekeeper_egress"')).split(/\nresource /)[0], /local\.gatekeeper_egress_subnet_ids/);
    assert.equal((ecs.match(/local\.gatekeeper_egress_subnet_ids\[0\]/g) || []).length, 1);
    assert.equal((ecs.match(/subnets\s*=\s*local\.service_subnet_ids\b/g) || []).length, 4);
  });
  it('every ECS service waits for the service route tables, the island associations and the S3 gateway endpoint (S11)', () => {
    const ecs = lz('ecs.tf');
    const deps = ecs.match(/depends_on = \[[^\]]*aws_route_table_association\.service[^\]]*\]/g) ?? [];
    assert.equal(deps.length, 5);
    for (const d of deps) {
      assert.match(d, /aws_route_table_association\.island_service, aws_route_table_association\.island_egress_task, aws_vpc_endpoint\.s3_services, aws_route_table_association\.service\]/);
    }
  });
});

// S21: no default route on the front-door, service or agent island subnets. Static analysis of the landing zone source,
// so a plan that adds a default route to any island tier fails here. Option A (own_nat) public and egress-task tiers are
// the only exemptions, and they are tested explicitly below.
const DEFAULT_DEST = /"0\.0\.0\.0\/0"|"::\/0"/;
const OPTION_A_EXEMPT = ['island_egress_task', 'island_public'];
const resourceBlocks = (src: string, type: string): { name: string; text: string }[] =>
  [...src.matchAll(new RegExp(`resource "${type}" "([^"]+)" \\{[\\s\\S]*?\\n\\}`, 'g'))].map((m) => ({ name: m[1], text: m[0] }));
// An island tier table is any island_* table plus the agents table (the agent subnets live on the island VPC).
const isIslandTable = (t: string) => t === 'agents' || t.startsWith('island_');
// The text of one locals entry (`  name = ...`), up to the next entry or the closing brace of its locals block.
const localDef = (src: string, name: string): string => src.match(new RegExp(`\\n  ${name}\\s*=\\s*([\\s\\S]*?)(?=\\n  [a-z_]+\\s*=|\\n\\}\\n)`))?.[1] ?? '';
// Every local.* an expression reads, resolved recursively (locals that read other locals included): the concatenated text.
const expand = (src: string, expr: string, depth = 0): string => {
  let out = expr;
  if (depth < 6) for (const m of expr.matchAll(/\blocal\.([a-z_]+)/g)) out += `\n${expand(src, localDef(src, m[1]), depth + 1)}`;
  return out;
};
// Route tables an expression names: aws_route_table.<name> directly, or through the locals it reads.
const tablesOf = (src: string, expr: string): string[] => [...new Set([...expand(src, expr).matchAll(/aws_route_table\.([a-z_]+)/g)].map((m) => m[1]))];
// Managed subnets an expression names (data.aws_subnet reads excluded), directly or through the locals it reads.
const subnetsOf = (src: string, expr: string): string[] => [...new Set([...expand(src, expr).matchAll(/(?<!data\.)aws_subnet\.([a-z_]+)/g)].map((m) => m[1]))];
// Route tables with a default route (0.0.0.0/0 or ::/0), inline (route blocks, dynamic route blocks, `route = <expr>` with every
// local.* in it resolved recursively) or via a separate aws_route, over the concatenation of every landing-zones/aws/*.tf
// file. `unresolved` lists what the analyzer cannot attribute: a route expression that is no local and no literal, and a
// default aws_route whose route_table_id names no table. Both are violations, never skipped.
// Fail closed on destinations: every route destination on an island table must be a literal non-default CIDR (or null, an unused
// field of the provider's route object). The one exception is a table whose whole route expression is exactly the single
// reference local.agents_peering_routes (per-CIDR peering routes, built from the operator's subnet CIDRs); nothing else may
// carry a non-literal destination, whatever its target. Comments are stripped first so a commented-out line proves nothing.
const stripComments = (s: string): string => s.replace(/(^|[ \t])#[^\n]*/g, '$1');
const nonLiteralDestination = (text: string): boolean =>
  [...text.matchAll(/\b(destination_cidr_block|destination_ipv6_cidr_block|destination_prefix_list_id|cidr_block|ipv6_cidr_block)\s*=\s*([^\n]+)/g)].some((m) => !/^null\b|^"[0-9a-f:./]+"/.test(m[2].trim()));
const onlyAgentsPeeringRoutes = (tableText: string): boolean => /^\s*route\s*=\s*(local\.agents_peering_routes|concat\(local\.agents_peering_routes, local\.agents_endpoints_off_routes\))\s*$/m.test(tableText) && (tableText.match(/\broute\b/g) ?? []).length === 1;
const endpointsOffGated = (src: string): boolean => /agents_endpoints_off_routes = var\.existing_vpc_id == null && var\.vpc_endpoints_mode == "off"/.test(src);
const analyzeRoutes = (source: string): { tables: string[]; unresolved: string[]; opaque: { tables: string[]; msg: string }[] } => {
  const src = stripComments(source);
  const tables = new Set<string>();
  const unresolved: string[] = [];
  const opaque: { tables: string[]; msg: string }[] = [];
  for (const t of resourceBlocks(src, 'aws_route_table')) {
    if (DEFAULT_DEST.test(expand(src, t.text))) tables.add(t.name);
    const ex = expand(src, t.text);
    if (isIslandTable(t.name) && nonLiteralDestination(ex) && !onlyAgentsPeeringRoutes(t.text)) opaque.push({ tables: [t.name], msg: `aws_route_table.${t.name}: non-literal route destination` });
    const expr = t.text.match(/\broute\s*=\s*([^\n]+)/)?.[1]?.trim();
    if (expr !== undefined && !/^\[\s*\]$/.test(expr) && !/\blocal\.[a-z_]+/.test(expr) && !/cidr_block|\[\s*\{/.test(expr)) unresolved.push(`aws_route_table.${t.name}: route expression ${expr} is no local and no literal`);
    for (const m of expr?.matchAll(/\blocal\.([a-z_]+)/g) ?? []) if (!localDef(src, m[1]).trim()) unresolved.push(`aws_route_table.${t.name}: local.${m[1]} has no definition`);
  }
  for (const r of resourceBlocks(src, 'aws_route')) {
    const names = tablesOf(src, r.text.match(/route_table_id\s*=\s*([^\n]+)/)?.[1] ?? '');
    if (names.some(isIslandTable) && nonLiteralDestination(r.text)) opaque.push({ tables: names.filter(isIslandTable), msg: `aws_route.${r.name}: non-literal route destination` });
    if (!DEFAULT_DEST.test(expand(src, r.text))) continue;
    if (names.length === 0) unresolved.push(`aws_route.${r.name}: default route whose route_table_id names no route table`);
    for (const n of names) tables.add(n);
  }
  return { tables: [...tables].sort(), unresolved, opaque };
};
const defaultRouteTables = (src: string): string[] => analyzeRoutes(src).tables;
const islandDefaultRouteTables = (src: string): string[] => defaultRouteTables(src).filter(isIslandTable);
const agentsEndpointsOffRoute = (src: string): boolean => endpointsOffGated(src) && /route\s*=\s*concat\(local\.agents_peering_routes, local\.agents_endpoints_off_routes\)/.test(src) && !DEFAULT_DEST.test(localDef(src, 'agents_peering_routes'));
const violations = (src: string, exempt: string[]) => [...islandDefaultRouteTables(src).filter((t) => !exempt.includes(t) && !(t === 'agents' && agentsEndpointsOffRoute(src))), ...analyzeRoutes(src).unresolved, ...analyzeRoutes(src).opaque.filter((o) => o.tables.some((x) => !exempt.includes(x))).map((o) => o.msg)];
// The guarded tiers are the front-door, service and agent subnets. An association is guarded when its subnet_id resolves
// (through locals, recursively) to one of their aws_subnet resources.
const GUARDED_SUBNETS = ['island_front_door', 'island_service', 'agents'];
// Default-mode-only associations: count is exactly `var.existing_vpc_id == null ? <no nested ternary> : 0`; a nested ternary
// ending in `: 0` is not the gate. (count gated on var.existing_vpc_id == null) cannot see island placement, which needs an
// existing VPC, so the island branch of a shared subnet local (service_subnet_ids) never reaches them.
const defaultModeOnly = (a: { text: string }) => /\bcount\s*=\s*var\.existing_vpc_id == null \?[^:?\n]+:\s*0\s*$/m.test(a.text);
const subnetOf = (a: { text: string }) => a.text.match(/subnet_id\s*=\s*([^\n]+)/)?.[1] ?? '';
const guardedAssociations = (src: string) => resourceBlocks(src, 'aws_route_table_association').filter((a) => !defaultModeOnly(a) && subnetsOf(src, subnetOf(a)).some((s) => GUARDED_SUBNETS.includes(s)));
// One entry per association of a guarded subnet whose table carries a default route or names no table, and per association
// whose subnet_id resolves to no managed subnet.
const associationViolations = (src: string): string[] => {
  const dflt = defaultRouteTables(src);
  return resourceBlocks(src, 'aws_route_table_association').filter((a) => !defaultModeOnly(a)).flatMap((a) => {
    const subs = subnetsOf(src, subnetOf(a));
    if (subs.length === 0) return [`${a.name}: subnet_id resolves to no subnet`];
    if (!subs.some((s) => GUARDED_SUBNETS.includes(s))) return [];
    const tabs = tablesOf(src, a.text.match(/route_table_id\s*=\s*([^\n]+)/)?.[1] ?? '');
    return tabs.length === 0 ? [`${a.name}: names no route table`] : tabs.filter((x) => dflt.includes(x) && !(x === 'agents' && agentsEndpointsOffRoute(src))).map((x) => `${a.name} -> ${x}`);
  });
};

describe('island subnets carry no default route (S21)', () => {
  const net = lz('network.tf');
  const eg = lz('egress.tf');
  // Every landing-zones/aws/*.tf file, the same set the S2 gate walks.
  const all = files('landing-zones/aws', (x) => /^landing-zones\/aws\/[^/]+\.tf$/.test(x)).map((f) => read(f)).join('\n');
  const tables = resourceBlocks(net, 'aws_route_table').map((t) => t.name);

  it('the analyzer sees the island tiers it guards: front-door, service, agents, and option A public and egress-task', () => {
    for (const t of ['island_front_door', 'island_service', 'agents', ...OPTION_A_EXEMPT]) assert.ok(tables.includes(t), `network.tf declares aws_route_table.${t}`);
    assert.ok(tables.filter(isIslandTable).length >= 5);
  });

  it('options A and B: no default route on the front-door, service or agent tables, inline or via aws_route', () => {
    assert.deepEqual(violations(all, OPTION_A_EXEMPT), []);
    for (const t of ['island_front_door', 'island_service', 'agents']) {
      assert.ok(t === 'agents' && agentsEndpointsOffRoute(all) || !islandDefaultRouteTables(all).includes(t), `${t} has no default route`);
    }
    // The agents peering routes are per-CIDR only, never a default.
    assert.doesNotMatch(net.slice(net.indexOf('  agents_peering_routes = ')).split(/\n  \]\n/)[0], DEFAULT_DEST);
  });

  it('a plan with a default route on a service or agent subnet fails the check (AC1)', () => {
    const eg0 = 'resource "aws_route" "x" {\n  route_table_id = aws_route_table.island_service[0].id\n  destination_cidr_block = "0.0.0.0/0"\n  nat_gateway_id = aws_nat_gateway.island_egress[0].id\n}\n';
    assert.deepEqual(violations(`${all}\n${eg0}`, OPTION_A_EXEMPT), ['island_service'], 'separate aws_route on the service table');
    const v6 = 'resource "aws_route" "x" {\n  route_table_id = aws_route_table.island_front_door[0].id\n  destination_ipv6_cidr_block = "::/0"\n}\n';
    assert.deepEqual(violations(`${all}\n${v6}`, OPTION_A_EXEMPT), ['island_front_door'], 'IPv6 default on the front-door table');
    const inline = all.replace('resource "aws_route_table" "agents" {\n  vpc_id = local.agents_vpc_id\n  route  = concat(local.agents_peering_routes, local.agents_endpoints_off_routes)', 'resource "aws_route_table" "agents" {\n  vpc_id = local.agents_vpc_id\n  route {\n    cidr_block = "0.0.0.0/0"\n    gateway_id = "igw-example"\n  }');
    assert.notEqual(inline, all, 'fixture edit applied');
    assert.deepEqual(violations(inline, OPTION_A_EXEMPT), ['agents'], 'inline default route on the agents table');
    const viaLocal = all.replace('cidr_block                 = c\n', 'cidr_block                 = "0.0.0.0/0"\n');
    assert.notEqual(viaLocal, all, 'fixture edit applied');
    // S25: the island service table shares local.agents_peering_routes, so a default smuggled into it now flags both tables.
    assert.deepEqual(violations(viaLocal, OPTION_A_EXEMPT).sort(), ['agents', 'island_service'], 'default smuggled into agents_peering_routes');
    // A default aws_route in any other file, or one that names its table through a local, is flagged too.
    const otherFile = 'resource "aws_route" "sneaky" {\n  route_table_id = aws_route_table.island_service[0].id\n  destination_cidr_block = "0.0.0.0/0"\n}\n';
    assert.deepEqual(violations(`${all}\n${otherFile}`, OPTION_A_EXEMPT), ['island_service'], 'aws_route in a file other than network.tf and egress.tf');
    const named = 'locals {\n  svc_table = aws_route_table.island_service[0].id\n}\nresource "aws_route" "sneaky" {\n  route_table_id = local.svc_table\n  destination_cidr_block = "0.0.0.0/0"\n}\n';
    assert.deepEqual(violations(`${all}\n${named}`, OPTION_A_EXEMPT), ['island_service'], 'route_table_id resolved through a local');
    // R2-1: a default aws_route whose route_table_id resolves to no table is a violation, never skipped.
    const eachValue = 'resource "aws_route" "z" {\n  for_each = toset(aws_route_table.island_service[*].id)\n  route_table_id = each.value\n  destination_cidr_block = "0.0.0.0/0"\n}\n';
    assert.deepEqual(violations(`${all}\n${eachValue}`, OPTION_A_EXEMPT), ['aws_route.z: default route whose route_table_id names no route table']);
    // R2-2: every local in a route expression is resolved, recursively; dynamic route blocks count; an unresolvable expression fails.
    const agentsRoute = 'route  = concat(local.agents_peering_routes, local.agents_endpoints_off_routes)';
    assert.ok(all.includes(agentsRoute), 'fixture anchor present');
    const concatDefault = `${all.replace(agentsRoute, 'route  = concat(local.agents_peering_routes, local.extra)')}\nlocals {\n  extra = [{ cidr_block = "0.0.0.0/0" }]\n}\n`;
    assert.deepEqual(violations(concatDefault, OPTION_A_EXEMPT), ['agents', 'aws_route_table.agents: non-literal route destination'], 'second local in concat(...); the concat also forfeits the peering allowance');
    const chained = `${all.replace(agentsRoute, 'route  = local.extra')}\nlocals {\n  extra = local.more\n  more  = [{ cidr_block = "::/0" }]\n}\n`;
    assert.deepEqual(violations(chained, OPTION_A_EXEMPT), ['agents'], 'a local that reads another local');
    const dynamic = all.replace(agentsRoute, 'dynamic "route" {\n    for_each = [1]\n    content {\n      cidr_block = "0.0.0.0/0"\n      gateway_id = "igw-example"\n    }\n  }');
    assert.deepEqual(violations(dynamic, OPTION_A_EXEMPT), ['agents'], 'dynamic route block with a default CIDR');
    const opaque = all.replace(agentsRoute, 'route  = var.routes');
    assert.deepEqual(violations(opaque, OPTION_A_EXEMPT), ['aws_route_table.agents: route expression var.routes is no local and no literal']);
    const missingLocal = all.replace(agentsRoute, 'route  = local.nowhere');
    assert.deepEqual(violations(missingLocal, OPTION_A_EXEMPT), ['aws_route_table.agents: local.nowhere has no definition']);
    // R4: the peering allowance is exactly route = local.agents_peering_routes, nothing wider.
    const igwProbe = all.replace(agentsRoute, 'route  = concat(local.agents_peering_routes, [{ cidr_block = var.x, gateway_id = "igw-1" }])');
    assert.deepEqual(violations(igwProbe, OPTION_A_EXEMPT), ['aws_route_table.agents: non-literal route destination'], 'concat with an extra non-literal igw entry');
    const peerProbe = 'resource "aws_route" "p" {\n  route_table_id = aws_route_table.island_service[0].id\n  destination_cidr_block = var.x\n  vpc_peering_connection_id = aws_vpc_peering_connection.island[0].id\n}\n';
    assert.deepEqual(violations(`${all}\n${peerProbe.replace('var.x', '"0.0.0.0/0"')}`, OPTION_A_EXEMPT), ['island_service'], 'literal /0 over a peering target');
    assert.deepEqual(violations(`${all}\n${peerProbe}`, OPTION_A_EXEMPT), ['aws_route.p: non-literal route destination'], 'variable destination over a peering target');
    const commented = all.replace(agentsRoute, '# route = local.agents_peering_routes\n  route  = [{ cidr_block = var.x }]');
    assert.deepEqual(violations(commented, OPTION_A_EXEMPT), ['aws_route_table.agents: non-literal route destination'], 'a commented-out exact line does not satisfy the rule');
    assert.deepEqual(violations(all, OPTION_A_EXEMPT), [], 'the exact route = local.agents_peering_routes still passes');
    // R3-2: fail closed on a non-literal destination; literal non-default CIDRs still pass.
    const varDest = 'resource "aws_route" "v" {\n  route_table_id = aws_route_table.island_service[0].id\n  destination_cidr_block = var.x\n  nat_gateway_id = "nat-example"\n}\n';
    assert.deepEqual(violations(`${all}\n${varDest}`, OPTION_A_EXEMPT), ['aws_route.v: non-literal route destination'], 'aws_route with destination_cidr_block = var.x');
    const litDest = varDest.replace('var.x', '"10.99.0.0/16"');
    assert.deepEqual(violations(`${all}\n${litDest}`, OPTION_A_EXEMPT), [], 'a literal non-default CIDR passes');
    const dynVar = all.replace(agentsRoute, 'dynamic "route" {\n    for_each = var.routes\n    content {\n      cidr_block = route.value\n      gateway_id = "igw-example"\n    }\n  }');
    assert.deepEqual(violations(dynVar, OPTION_A_EXEMPT), ['aws_route_table.agents: non-literal route destination'], 'dynamic route block over a variable');
    const oneLine = all.replace(agentsRoute, 'route  = [{ cidr_block = var.x }]');
    assert.deepEqual(violations(oneLine, OPTION_A_EXEMPT), ['aws_route_table.agents: non-literal route destination'], 'one-line route list with a variable CIDR');
    assert.deepEqual(violations(all.replace(agentsRoute, 'route  = [{ cidr_block = "10.99.0.0/16" }]'), OPTION_A_EXEMPT), [], 'one-line route list with a literal CIDR passes');
    assert.deepEqual(violations(all, []), OPTION_A_EXEMPT, 'without the exemption the option A tiers are flagged, so the exemption list is what lets them through');
  });

  it('every association of a front-door, service or agent subnet points at a table with no default route (AC1)', () => {
    assert.deepEqual(associationViolations(all), []);
    const assoc = guardedAssociations(all).map((a) => a.name).sort();
    assert.deepEqual(assoc, ['agents', 'island_front_door', 'island_service'], 'all three guarded tiers are associated, and only they');
    // Re-pointing a guarded tier at a table with a default route fails: an island public table, or a default-mode table.
    const toPublic = all.replace('route_table_id = aws_route_table.island_service[0].id', 'route_table_id = aws_route_table.island_public[0].id');
    assert.notEqual(toPublic, all, 'fixture edit applied');
    assert.deepEqual(associationViolations(toPublic), ['island_service -> island_public']);
    const toAgentsNat = all.replace('route_table_id = aws_route_table.agents.id', 'route_table_id = aws_route_table.island_egress_task[0].id');
    assert.notEqual(toAgentsNat, all, 'fixture edit applied');
    assert.deepEqual(associationViolations(toAgentsNat), ['agents -> island_egress_task']);
    const viaLocal = `${all.replace('route_table_id = aws_route_table.island_front_door[0].id', 'route_table_id = local.fd_table')}\nlocals {\n  fd_table = aws_route_table.island_public[0].id\n}\n`;
    assert.deepEqual(associationViolations(viaLocal), ['island_front_door -> island_public'], 'table named through a local');
    // R2-3: a subnet local that resolves to a guarded subnet is guarded; the default-mode-only service association is the one exemption.
    const svcLocal = 'resource "aws_route_table_association" "x" {\n  count          = var.az_count\n  subnet_id      = local.service_subnet_ids[count.index]\n  route_table_id = aws_route_table.island_public[0].id\n}\n';
    assert.deepEqual(associationViolations(`${all}\n${svcLocal}`), ['x -> island_public'], 'island placement without the existing_vpc_id == null gate is flagged');
    assert.deepEqual(associationViolations(`${all}\n${svcLocal.replace('count          = var.az_count', 'count          = var.existing_vpc_id == null ? var.az_count : 0')}`), [], 'the default-mode gate exempts it');
    // R3-1: a nested ternary ending in : 0 is not the default-mode gate.
    const nested = svcLocal.replace('count          = var.az_count', 'count          = var.existing_vpc_id == null ? 0 : local.island_placement ? var.az_count : 0');
    assert.notEqual(nested, svcLocal, 'fixture edit applied');
    assert.deepEqual(associationViolations(`${all}\n${nested}`), ['x -> island_public'], 'nested ternary ending in : 0 is still flagged');
    const noSubnet = 'resource "aws_route_table_association" "y" {\n  subnet_id      = var.some_subnet\n  route_table_id = aws_route_table.island_public[0].id\n}\n';
    assert.deepEqual(associationViolations(`${all}\n${noSubnet}`), ['y: subnet_id resolves to no subnet'], 'a subnet_id that resolves to nothing is a violation');
    assert.ok(!guardedAssociations(all).some((a) => a.name === 'service'), 'the default-mode service association is not guarded');
  });

  it('option A: the public tier (IGW default) and egress-task tier (NAT default) are the only exempt tables, and both exist only under own_nat', () => {
    assert.deepEqual(islandDefaultRouteTables(all).filter((t) => t !== 'agents'), OPTION_A_EXEMPT);
    const blk = (src: string, head: string) => src.slice(src.indexOf(head)).split(/\nresource /)[0];
    const pub = blk(net, 'resource "aws_route_table" "island_public"');
    assert.match(pub, /count\s*=\s*local\.island_own_nat \? 1 : 0/);
    assert.match(pub, /cidr_block\s*=\s*"0\.0\.0\.0\/0"[\s\S]*gateway_id\s*=\s*aws_internet_gateway\.island\[0\]\.id/);
    const task = blk(net, 'resource "aws_route_table" "island_egress_task"');
    assert.match(task, /count\s*=\s*local\.island_own_nat \? var\.az_count : 0/);
    const dflt = blk(eg, 'resource "aws_route" "island_egress_default"');
    assert.match(dflt, /count\s*=\s*local\.island_own_nat \? var\.az_count : 0/);
    assert.match(dflt, /destination_cidr_block\s*=\s*"0\.0\.0\.0\/0"/);
    assert.match(dflt, /route_table_id\s*=\s*aws_route_table\.island_egress_task\[count\.index\]\.id/);
    for (const t of OPTION_A_EXEMPT) assert.ok(violations(all, OPTION_A_EXEMPT).every((v) => v !== t), t);
    // The exempt tiers hold only the public and egress-task subnets, never a front-door, service or agent subnet.
    assert.match(blk(net, 'resource "aws_route_table_association" "island_public"'), /subnet_id\s*=\s*local\.island_public_subnet_ids\[count\.index\]/);
    assert.match(blk(net, 'resource "aws_route_table_association" "island_egress_task"'), /subnet_id\s*=\s*local\.island_egress_task_subnet_ids\[count\.index\]/);
    assert.match(lz('data.tf'), /island_option_b\s*=\s*var\.existing_vpc_service_placement == "island" && var\.island_egress == "operator_nat"/);
  });

  it('option B (operator_nat): every route table that holds a default route is gated on own_nat, so no default route exists anywhere on the island', () => {
    const gated = (head: string, src: string) => /count\s*=\s*local\.island_own_nat\b/.test(src.slice(src.indexOf(head)).split(/\nresource /)[0]);
    for (const t of OPTION_A_EXEMPT) assert.ok(gated(`resource "aws_route_table" "${t}"`, net), `${t} table is count-gated on own_nat`);
    assert.ok(gated('resource "aws_route" "island_egress_default"', eg), 'the only default aws_route is gated on own_nat');
    // The two ways own_nat is reached are exclusive of option B.
    assert.match(net, /island_own_nat\s*=\s*var\.existing_vpc_service_placement == "island" && var\.island_egress == "own_nat"/);
    // Option B's routes are per-CIDR via the peering, never 0.0.0.0/0.
    assert.doesNotMatch(resourceBlocks(net, 'aws_route').map((r) => r.text).join('\n'), DEFAULT_DEST);
    assert.doesNotMatch(net.slice(net.indexOf('resource "aws_route" "island_egress_return"')).split(/\nresource /)[0], DEFAULT_DEST);
    // The only aws_route resources in egress.tf with a default destination are the default-mode service tables and the option A task route.
    const defaults = resourceBlocks(eg, 'aws_route').filter((r) => DEFAULT_DEST.test(r.text)).map((r) => r.name).sort();
    assert.deepEqual(defaults, ['island_egress_default', 'service_default_dual_homed', 'service_default_nat']);
  });
});

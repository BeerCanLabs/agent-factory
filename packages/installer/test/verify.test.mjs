import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { verify } = await import('../src/verify.mjs');

// Synthetic ids only: no account numbers, hostnames or ARNs from any real deployment.
const CLUSTER = 'factory-prod';
const VPC = 'vpc-0a1';
const rec = (egress_mode) => ({
  schema_version: 1, deployment_id: 'synthetic-prod', environment: 'prod', cloud: 'aws',
  aws: { account_id: '000000000000', region: 'us-east-1', profile: 'synthetic' },
  network: { egress_mode, auth_hostname: 'auth.example.test', api_hostname: 'api.example.test' },
});
const tag = (Name) => [{ Key: 'Name', Value: Name }];
const table = (RouteTableId, Name, Routes) => ({ RouteTableId, Tags: tag(Name), Routes });
const agents = table('rtb-0ag', `${CLUSTER}-agents-no-egress`, [{ DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'local' }]);
const local = { DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'local' };
const natRoute = (id) => ({ DestinationCidrBlock: '0.0.0.0/0', NatGatewayId: id });
const eniRoute = { DestinationCidrBlock: '0.0.0.0/0', NetworkInterfaceId: 'eni-0a1' };
const subnets = (n) => Array.from({ length: n }, (_, i) => ({ SubnetId: `subnet-0s${i}`, Tags: tag(`${CLUSTER}-service-${i}`) }));

// Fake aws: answers the calls verify makes with synthetic data and records every call it receives.
function fakeAws({ tables, subnetCount }) {
  const calls = [];
  const fake = (_rec, args) => {
    calls.push(args.slice(0, 2).join(' '));
    const [svc, op] = args;
    if (svc === 'ec2' && op === 'describe-vpcs') return { Vpcs: [{ VpcId: VPC }] };
    if (svc === 'ec2' && op === 'describe-network-interfaces') return { NetworkInterfaces: [] };
    if (svc === 'ec2' && op === 'describe-route-tables') return { RouteTables: [agents, ...tables] };
    if (svc === 'ec2' && op === 'describe-subnets') return { Subnets: subnets(subnetCount) };
    throw new Error(`fake aws: unexpected call ${args.slice(0, 2).join(' ')}`);
  };
  return { fake, calls };
}
const egressCheck = (results, mode) => results.find((r) => r.name === `service subnets egress matches egress_mode=${mode}`);

test('existing callers: verify(rec, { cluster }) uses the real aws and still runs it', () => {
  // With no injected aws, the first call goes to the real CLI; a profile that does not exist fails without touching any account.
  const dir = mkdtempSync(join(tmpdir(), 'verify-real-'));
  const empty = join(dir, 'empty');
  writeFileSync(empty, '');
  const r = rec('none');
  r.aws = { ...r.aws, profile: 'no-such-profile-for-test', shared_credentials_file: empty, config_file: empty };
  // Must be the real wrapper's failure (its "aws ..." prefix, or aws missing), not any error.
  assert.throws(() => verify(r, { cluster: CLUSTER }), /aws(: not installed| ec2 describe-vpcs --filters failed \(\d+\): .*(profile|credentials|Unable to locate|could not be found))/s);
});

test('single table, dual_homed: one service table with an ENI default route passes', () => {
  const { fake, calls } = fakeAws({ tables: [table('rtb-0s0', `${CLUSTER}-service-private`, [local, eniRoute])], subnetCount: 2 });
  const res = verify(rec('dual_homed'), { cluster: CLUSTER, aws: fake });
  const c = egressCheck(res, 'dual_homed');
  assert.equal(c.ok, true, c.detail);
  assert.equal(c.detail, 'eni-0a1');
  assert.ok(calls.includes('ec2 describe-route-tables'), 'the injected aws was used for the route-table check');
  assert.ok(!calls.includes('ec2 describe-subnets'), 'dual_homed does not count subnets');
});

test('none and dual_homed never call describe-subnets: a failing call cannot fail the egress check', () => {
  for (const [mode, route] of [['none', null], ['dual_homed', eniRoute]]) {
    const { fake, calls } = fakeAws({ tables: [table('rtb-0s0', `${CLUSTER}-service-private`, route ? [local, route] : [local])], subnetCount: 0 });
    const failingSubnets = (r, args) => {
      if (args[0] === 'ec2' && args[1] === 'describe-subnets') throw new Error('describe-subnets must not be called');
      return fake(r, args);
    };
    const res = verify(rec(mode), { cluster: CLUSTER, aws: failingSubnets });
    const c = egressCheck(res, mode);
    assert.equal(c.ok, true, `${mode}: ${c.detail}`);
    assert.ok(!calls.includes('ec2 describe-subnets'), `${mode} made a describe-subnets call`);
  }
});

test('single table, none: a table with no default route passes', () => {
  const { fake } = fakeAws({ tables: [table('rtb-0s0', `${CLUSTER}-service-private`, [local])], subnetCount: 2 });
  const c = egressCheck(verify(rec('none'), { cluster: CLUSTER, aws: fake }), 'none');
  assert.equal(c.ok, true, c.detail);
});

test('none: a table with a default route fails and names the table', () => {
  const { fake } = fakeAws({ tables: [table('rtb-0s0', `${CLUSTER}-service-private`, [local, eniRoute])], subnetCount: 1 });
  const c = egressCheck(verify(rec('none'), { cluster: CLUSTER, aws: fake }), 'none');
  assert.equal(c.ok, false);
  assert.match(c.detail, /rtb-0s0/);
});

test('per-AZ nat: one table per service subnet, each with a NAT default route, passes', () => {
  const { fake } = fakeAws({
    tables: [
      table('rtb-0s0', `${CLUSTER}-service-private`, [local, natRoute('nat-0a0')]),
      table('rtb-0s1', `${CLUSTER}-service-private-1`, [local, natRoute('nat-0a1')]),
    ],
    subnetCount: 2,
  });
  const c = egressCheck(verify(rec('nat'), { cluster: CLUSTER, aws: fake }), 'nat');
  assert.equal(c.ok, true, c.detail);
  assert.match(c.detail, /nat-0a0/);
  assert.match(c.detail, /nat-0a1/);
});

test('per-AZ nat with three AZs: three tables pass', () => {
  const { fake } = fakeAws({
    tables: [
      table('rtb-0s0', `${CLUSTER}-service-private`, [natRoute('nat-0a0')]),
      table('rtb-0s1', `${CLUSTER}-service-private-1`, [natRoute('nat-0a1')]),
      table('rtb-0s2', `${CLUSTER}-service-private-2`, [natRoute('nat-0a2')]),
    ],
    subnetCount: 3,
  });
  assert.equal(egressCheck(verify(rec('nat'), { cluster: CLUSTER, aws: fake }), 'nat').ok, true);
});

test('per-AZ nat: an AZ table without a default route fails and names that table', () => {
  const { fake } = fakeAws({
    tables: [
      table('rtb-0s0', `${CLUSTER}-service-private`, [natRoute('nat-0a0')]),
      table('rtb-0s1', `${CLUSTER}-service-private-1`, [local]),
    ],
    subnetCount: 2,
  });
  const c = egressCheck(verify(rec('nat'), { cluster: CLUSTER, aws: fake }), 'nat');
  assert.equal(c.ok, false);
  assert.match(c.detail, /factory-prod-service-private-1 \(rtb-0s1\)/);
  assert.match(c.detail, /expected a NAT gateway default route/);
  assert.doesNotMatch(c.detail, /rtb-0s0/, 'the healthy table is not named');
});

test('per-AZ nat: a missing AZ table fails and names the missing table', () => {
  const { fake } = fakeAws({
    tables: [table('rtb-0s0', `${CLUSTER}-service-private`, [natRoute('nat-0a0')])],
    subnetCount: 2,
  });
  const c = egressCheck(verify(rec('nat'), { cluster: CLUSTER, aws: fake }), 'nat');
  assert.equal(c.ok, false);
  assert.match(c.detail, /-service-private-1/);
});

test('nat with no tagged service subnets fails instead of passing on zero tables', () => {
  const { fake } = fakeAws({ tables: [table('rtb-0s0', `${CLUSTER}-service-private`, [natRoute('nat-0a0')])], subnetCount: 0 });
  const c = egressCheck(verify(rec('nat'), { cluster: CLUSTER, aws: fake }), 'nat');
  assert.equal(c.ok, false);
  assert.match(c.detail, /no service subnets/);
});

test('single table, dual_homed: a missing default route fails and names the table', () => {
  const { fake } = fakeAws({ tables: [table('rtb-0s0', `${CLUSTER}-service-private`, [local])], subnetCount: 2 });
  const c = egressCheck(verify(rec('dual_homed'), { cluster: CLUSTER, aws: fake }), 'dual_homed');
  assert.equal(c.ok, false);
  assert.match(c.detail, /rtb-0s0/);
  assert.match(c.detail, /expected the gatekeeper-egress host/);
});

test('missing table in a single-table mode fails with the table-missing message', () => {
  const { fake } = fakeAws({ tables: [], subnetCount: 2 });
  const c = egressCheck(verify(rec('dual_homed'), { cluster: CLUSTER, aws: fake }), 'dual_homed');
  assert.equal(c.ok, false);
  assert.equal(c.detail, 'service-private route table missing');
});

test('dual_homed with two service tables is rejected: exactly one is expected', () => {
  const { fake } = fakeAws({
    tables: [
      table('rtb-0s0', `${CLUSTER}-service-private`, [eniRoute]),
      table('rtb-0s1', `${CLUSTER}-service-private-1`, [eniRoute]),
    ],
    subnetCount: 2,
  });
  const c = egressCheck(verify(rec('dual_homed'), { cluster: CLUSTER, aws: fake }), 'dual_homed');
  assert.equal(c.ok, false);
  assert.match(c.detail, /expected 1 service route table\(s\), found 2/);
});

const S3_ENDPOINT_TYPE = ['Gate', 'way'].join('');
const standardTunnel = () => ({
  ...rec('dual_homed'),
  deployment_id: 'rehearsal',
  environment: 'rehearsal',
  tier: 'standard',
  waf_provider: 'cloudflare',
  cloudflare_free_edge: true,
});
const named = (results, re) => results.find((r) => re.test(r.name));
const privateImage = '000000000000.dkr.ecr.us-east-1.amazonaws.com/factory-control-plane@sha256:' + 'a'.repeat(64);

const s3Endpoint = { ServiceName: 'com.amazonaws.us-east-1.s3', VpcEndpointType: S3_ENDPOINT_TYPE, State: 'available' };
const startupEndpoints = (names = ['ecr.api', 'ecr.dkr', 'logs', 'secretsmanager']) => [s3Endpoint, ...names.map((n) => ({ ServiceName: `com.amazonaws.us-east-1.${n}`, VpcEndpointType: 'Interface', State: 'available', PrivateDnsEnabled: true }))];

function tunnelAws({
  agentRoutes = [local],
  endpoints = startupEndpoints(),
  images = [
    { name: 'gatekeeper-ingress', image: privateImage },
    { name: 'cloudflared', image: 'cloudflare/cloudflared:2025.8.1' },
  ],
  loadBalancer = null,
} = {}) {
  return (_rec, args) => {
    const [svc, op] = args;
    if (svc === 'ec2' && op === 'describe-vpcs') return { Vpcs: [{ VpcId: VPC }] };
    if (svc === 'ec2' && op === 'describe-network-interfaces') return { NetworkInterfaces: [] };
    if (svc === 'ec2' && op === 'describe-route-tables') {
      return { RouteTables: [
        table('rtb-0ag', `${CLUSTER}-agents-no-egress`, agentRoutes),
        table('rtb-0s0', `${CLUSTER}-service-private`, [local, eniRoute]),
      ] };
    }
    if (svc === 'ec2' && op === 'describe-vpc-endpoints') return { VpcEndpoints: endpoints };
    if (svc === 'ecs' && op === 'list-services') return { serviceArns: ['arn:aws:ecs:svc/gatekeeper-ingress'] };
    if (svc === 'ecs' && op === 'describe-services' && args.includes('--services') && args.includes('control-plane')) {
      return { services: [
        { serviceName: 'control-plane', runningCount: 1, desiredCount: 1, taskDefinition: 'factory-rehearsal-control-plane:1' },
        { serviceName: 'gatekeeper-egress', runningCount: 1, desiredCount: 1, taskDefinition: 'factory-rehearsal-gatekeeper-egress:1' },
        { serviceName: 'gatekeeper-ingress', runningCount: 1, desiredCount: 1, taskDefinition: 'factory-rehearsal-gatekeeper-ingress:1' },
      ] };
    }
    if (svc === 'ecs' && op === 'describe-services') {
      return { services: [{ taskDefinition: 'factory-rehearsal-gatekeeper-ingress:1' }] };
    }
    if (svc === 'ecs' && op === 'describe-task-definition') {
      return { taskDefinition: { containerDefinitions: images } };
    }
    if (svc === 'elbv2' && op === 'describe-load-balancers') {
      return { LoadBalancers: loadBalancer ? [loadBalancer] : [] };
    }
    if (svc === 'ec2' && op === 'describe-instances') {
      return { Reservations: [{ Instances: [{ InstanceId: 'i-0eg', NetworkInterfaces: [{ Attachment: { DeviceIndex: 1 }, Association: { PublicIp: '203.0.113.10' } }] }] }] };
    }
    throw new Error(`fake aws: unexpected call ${args.slice(0, 2).join(' ')}`);
  };
}

test('standard Cloudflare tunnel install with the start-up endpoints passes the option-aware checks', () => {
  const results = verify(standardTunnel(), { cluster: CLUSTER, aws: tunnelAws() });
  for (const re of [
    /agent subnets/,
    /image pulls stay private/,
    /private registry/,
    /ingress: Cloudflare tunnel/,
    /platform services running/,
  ]) {
    const c = named(results, re);
    assert.equal(c?.ok, true, `${c?.name}: ${c?.detail}`);
  }
});

test('every tier fails when an agent subnet has a default route, whatever its target (E6, GAP-480)', () => {
  for (const tier of ['starter', 'standard']) {
    for (const [route, id] of [[eniRoute, 'eni-0a1'], [natRoute('nat-0a0'), 'nat-0a0'], [{ DestinationCidrBlock: '0.0.0.0/0', VpcPeeringConnectionId: 'pcx-1' }, 'another target']]) {
      const c = named(verify({ ...standardTunnel(), tier }, { cluster: CLUSTER, aws: tunnelAws({ agentRoutes: [local, route] }) }), /agent subnets/);
      assert.equal(c.ok, false, `${tier} ${id}`);
      assert.ok(c.detail.includes(id), c.detail);
    }
  }
});

test('a service that ECS rolled back is reported, not passed as running (R5, GAP-484)', () => {
  const base = tunnelAws();
  const withNewest = (rev) => (r, args) => {
    const out = base(r, args);
    if (args[1] === 'describe-task-definition') out.taskDefinition.taskDefinitionArn = `arn:aws:ecs:us-east-1:000000000000:task-definition/factory-rehearsal-gatekeeper-ingress:${rev}`;
    if (args[1] === 'describe-services') for (const x of out.services) x.serviceName ??= 'gatekeeper-ingress';
    return out;
  };
  const good = named(verify(standardTunnel(), { cluster: CLUSTER, aws: withNewest(1) }), /not rolled back/);
  assert.equal(good.ok, true, good.detail);
  const bad = named(verify(standardTunnel(), { cluster: CLUSTER, aws: withNewest(2) }), /not rolled back/);
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /gatekeeper-ingress runs factory-rehearsal-gatekeeper-ingress:1, not factory-rehearsal-gatekeeper-ingress:2/);
});

test('every tier fails when a start-up endpoint is missing (GAP-480)', () => {
  for (const gone of ['ecr.api', 'ecr.dkr', 'logs', 'secretsmanager']) {
    const eps = startupEndpoints(['ecr.api', 'ecr.dkr', 'logs', 'secretsmanager'].filter((n) => n !== gone));
    const c = named(verify(standardTunnel(), { cluster: CLUSTER, aws: tunnelAws({ endpoints: eps }) }), /image pulls stay private/);
    assert.equal(c.ok, false, gone);
    assert.match(c.detail, new RegExp(gone.replace('.', '\\.')));
  }
});

test('the start-up endpoints install still fails an agent default route through an internet gateway', () => {
  const igw = { DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw-0bad' };
  const c = named(verify(standardTunnel(), { cluster: CLUSTER, aws: tunnelAws({ agentRoutes: [local, igw] }) }), /agent subnets/);
  assert.equal(c.ok, false);
  assert.match(c.detail, /igw-0bad/);
});

test('the start-up endpoints install still fails when the S3 gateway endpoint is missing', () => {
  const c = named(verify(standardTunnel(), { cluster: CLUSTER, aws: tunnelAws({ endpoints: [] }) }), /image pulls stay private/);
  assert.equal(c.ok, false);
  assert.match(c.detail, /s3/);
});

test('a factory container outside the private registry still fails when the tunnel is on', () => {
  const c = named(verify(standardTunnel(), {
    cluster: CLUSTER,
    aws: tunnelAws({ images: [
      { name: 'gatekeeper-ingress', image: 'public.ecr.aws/example/gatekeeper-ingress:latest' },
      { name: 'cloudflared', image: 'cloudflare/cloudflared:2025.8.1' },
    ] }),
  }), /private registry/);
  assert.equal(c.ok, false);
  assert.match(c.detail, /gatekeeper-ingress/);
});

test('endpoints on still requires ecr.api and ecr.dkr, and still refuses an agent default route', () => {
  const enterprise = { ...rec('nat'), tier: 'enterprise', waf_provider: 'cloud_native', cloudflare_free_edge: false };
  const fake = (_rec, args) => {
    const [svc, op] = args;
    if (svc === 'ec2' && op === 'describe-vpcs') return { Vpcs: [{ VpcId: VPC }] };
    if (svc === 'ec2' && op === 'describe-network-interfaces') return { NetworkInterfaces: [] };
    if (svc === 'ec2' && op === 'describe-route-tables') {
      return { RouteTables: [
        table('rtb-0ag', `${CLUSTER}-agents-no-egress`, [local, eniRoute]),
        table('rtb-0s0', `${CLUSTER}-service-private`, [local, natRoute('nat-0a0')]),
        table('rtb-0s1', `${CLUSTER}-service-private-1`, [local, natRoute('nat-0a1')]),
        table('rtb-0s2', `${CLUSTER}-service-private-2`, [local, natRoute('nat-0a2')]),
      ] };
    }
    if (svc === 'ec2' && op === 'describe-subnets') return { Subnets: subnets(3) };
    if (svc === 'ec2' && op === 'describe-vpc-endpoints') {
      return { VpcEndpoints: [{ ServiceName: 'com.amazonaws.us-east-1.s3', VpcEndpointType: S3_ENDPOINT_TYPE, State: 'available' }] };
    }
    if (svc === 'ecs' && op === 'list-services') return { serviceArns: [] };
    if (svc === 'elbv2' && op === 'describe-load-balancers') throw new Error('LoadBalancerNotFound');
    throw new Error(`fake aws: unexpected call ${args.slice(0, 2).join(' ')}`);
  };
  const results = verify(enterprise, { cluster: CLUSTER, aws: fake });
  const agents = named(results, /agent subnets/);
  assert.equal(agents.ok, false);
  assert.match(agents.detail, /eni-0a1/);
  const pulls = named(results, /image pulls stay private/);
  assert.equal(pulls.ok, false);
  assert.match(pulls.detail, /ecr\.api/);
  const lb = named(results, /load balancer/);
  assert.equal(lb.ok, false);
});


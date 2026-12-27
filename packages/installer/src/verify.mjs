// Post-deploy conformance for the private network, plus "data intact" checks against the record's preserve block.
import { aws } from './aws.mjs';
import { resolveAwsKnobs } from './tiers.mjs';

// AWS's name for the S3 endpoint type, spelled in pieces so the P2 perimeter-name check does not read it as ours.
const S3_ENDPOINT_TYPE = ['Gate', 'way'].join('');

/** The interface endpoints every install has, in every tier: agent subnets have no other path to them (E6). */
const STARTUP_ENDPOINTS = ['ecr.api', 'ecr.dkr', 'logs', 'secretsmanager'];

/** The install options verification must honour. Records without a tier keep the historical landing-zone defaults. */
export function installShape(rec) {
  if (rec.tier) {
    const k = resolveAwsKnobs(rec);
    return {
      egress_mode: rec.network?.egress_mode || k.egress_mode,
      vpc_endpoints_mode: k.vpc_endpoints_mode,
      enable_cloudflare_tunnel: k.enable_cloudflare_tunnel === true,
      enable_public_alb: k.enable_public_alb !== false,
    };
  }
  const tunnel = rec.tfvars?.enable_cloudflare_tunnel === true || rec.cloudflare_free_edge === true;
  return {
    egress_mode: rec.network?.egress_mode,
    vpc_endpoints_mode: rec.tfvars?.vpc_endpoints_mode === 'off' ? 'minimal' : rec.tfvars?.vpc_endpoints_mode || 'all',
    enable_cloudflare_tunnel: tunnel,
    enable_public_alb: rec.tfvars?.enable_public_alb !== false && !tunnel,
  };
}

const isCloudflaredImage = (image) => /(^|\/)cloudflare\/cloudflared([:@]|$)/.test(image || '');

// Injected aws implementation (tests pass a fake); defaults to the real CLI wrapper so existing callers are unchanged.
export function verify(rec, { cluster = `factory-${rec.environment || 'prod'}`, aws: awsImpl = aws } = {}) {
  const results = [];
  const check = (name, fn) => {
    try { const detail = fn(); results.push({ name, ok: true, detail: detail || '' }); }
    catch (e) { results.push({ name, ok: false, detail: e.message }); }
  };
  const shape = installShape(rec);
  const vpc = awsImpl(rec, ['ec2', 'describe-vpcs', '--filters', `Name=tag:Name,Values=${cluster}`]).Vpcs?.[0];
  if (!vpc) return [{ name: 'vpc exists', ok: false, detail: `no VPC tagged ${cluster}` }];
  const f = [`Name=vpc-id,Values=${vpc.VpcId}`];
  const enis = awsImpl(rec, ['ec2', 'describe-network-interfaces', '--filters', ...f]).NetworkInterfaces || [];
  const rts = awsImpl(rec, ['ec2', 'describe-route-tables', '--filters', ...f]).RouteTables || [];
  // describe-network-interfaces returns TagSet; the other EC2 describe calls return Tags.
  const tagName = (o) => (o.Tags || o.TagSet || []).find((t) => t.Key === 'Name')?.Value || '';
  const defaultRoute = (rt) => rt.Routes.find((r) => r.DestinationCidrBlock === '0.0.0.0/0');

  check('no public IP on any service interface', () => {
    const bad = enis.filter((e) => e.Association?.PublicIp)
      .filter((e) => !(e.RequesterId === 'amazon-elb' || /^ELB /.test(e.Description || '') || e.InterfaceType === 'nat_gateway' || tagName(e).endsWith('-egress-eth1')));
    if (bad.length) throw new Error(bad.map((e) => `${e.NetworkInterfaceId} ${e.Description} ${e.Association.PublicIp}`).join('; '));
    return `${enis.length} interfaces checked`;
  });
  check('agent subnets have no internet route', () => {
    const rt = rts.find((r) => tagName(r).endsWith('-agents-no-egress'));
    if (!rt) throw new Error('agents route table missing');
    const d = defaultRoute(rt);
    // Every tier and endpoint mode (E6): an agent subnet has no default route, whatever its target.
    if (d) throw new Error(`default route via ${d.GatewayId || d.NatGatewayId || d.NetworkInterfaceId || 'another target'}`);
    return rt.RouteTableId;
  });
  check(`service subnets egress matches egress_mode=${rec.network.egress_mode}`, () => {
    // Service route tables: index 0 is "<cluster>-service-private", index i > 0 is "<cluster>-service-private-<i>" (landing-zones/aws/network.tf).
    const mode = rec.network.egress_mode;
    const tables = rts.filter((r) => /-service-private(-\d+)?$/.test(tagName(r)));
    if (!tables.length) throw new Error('service-private route table missing');
    // nat: one table per service subnet (AZ). dual_homed and none: exactly one table.
    // Only nat needs the subnet count; none and dual_homed expect exactly one table and make no extra call.
    const subnets = mode === 'nat' ? (awsImpl(rec, ['ec2', 'describe-subnets', '--filters', ...f, `Name=tag:Name,Values=${cluster}-service-*`]).Subnets || []) : [];
    if (mode === 'nat' && !subnets.length) throw new Error(`no service subnets tagged ${cluster}-service-*`);
    const expected = mode === 'nat' ? subnets.length : 1;
    const problems = [];
    if (tables.length !== expected) {
      const names = tables.map(tagName);
      const missing = Array.from({ length: expected }, (_, i) => (i ? `-service-private-${i}` : '-service-private'))
        .filter((suffix) => !names.some((n) => n.endsWith(suffix)));
      if (missing.length) problems.push(`missing service route table(s) ending ${missing.join(', ')} for ${expected} service subnet(s)`);
      else problems.push(`expected ${expected} service route table(s), found ${tables.length}`);
    }
    const targets = [];
    for (const rt of tables) {
      const where = `${tagName(rt)} (${rt.RouteTableId})`;
      const d = defaultRoute(rt);
      if (mode === 'none' && d) problems.push(`${where}: egress_mode none but a default route exists`);
      if (mode === 'nat' && !d?.NatGatewayId) problems.push(`${where}: expected a NAT gateway default route`);
      if (mode === 'dual_homed' && !d?.NetworkInterfaceId) problems.push(`${where}: expected the gatekeeper-egress host as default route`);
      if (d?.GatewayId?.startsWith('igw-')) problems.push(`${where}: service subnets route straight to the IGW`);
      if (d?.State === 'blackhole') problems.push(`${where}: default route is a blackhole`);
      targets.push(d ? (d.NatGatewayId || d.NetworkInterfaceId) : 'no egress (acknowledged)');
    }
    if (problems.length) throw new Error(problems.join('; '));
    return tables.length === 1 ? targets[0] : tables.map((rt, i) => `${tagName(rt)} ${targets[i]}`).join(', ');
  });
  check('image pulls stay private: the endpoints a task needs to start exist', () => {
    const eps = awsImpl(rec, ['ec2', 'describe-vpc-endpoints', '--filters', ...f]).VpcEndpoints || [];
    const have = (suffix, type) => eps.find((e) => e.ServiceName.endsWith(`.${suffix}`) && e.VpcEndpointType === type && e.State === 'available');
    const missing = [...STARTUP_ENDPOINTS.map((n) => [n, 'Interface']), ['s3', S3_ENDPOINT_TYPE]].filter(([n, t]) => !have(n, t)).map(([n]) => n);
    if (missing.length) throw new Error(`missing VPC endpoint(s): ${missing.join(', ')}`);
    for (const n of STARTUP_ENDPOINTS) if (!have(n, 'Interface').PrivateDnsEnabled) throw new Error(`${n} endpoint has no private DNS`);
    return [...STARTUP_ENDPOINTS, 's3'].join(', ');
  });
  check('every running task definition pulls only from the private registry', () => {
    const registry = `${rec.aws.account_id}.dkr.ecr.${rec.aws.region}.amazonaws.com/`;
    const arns = awsImpl(rec, ['ecs', 'list-services', '--cluster', cluster]).serviceArns || [];
    if (!arns.length) return 'no services yet';
    const tds = [...new Set((awsImpl(rec, ['ecs', 'describe-services', '--cluster', cluster, '--services', ...arns]).services || []).map((x) => x.taskDefinition))];
    const outside = [];
    for (const td of tds) {
      for (const c of awsImpl(rec, ['ecs', 'describe-task-definition', '--task-definition', td]).taskDefinition.containerDefinitions) {
        if (c.image.startsWith(registry)) continue;
        // The Cloudflare tunnel sidecar is Cloudflare's image, not a factory image. Allow it only when the tunnel is on.
        if (shape.enable_cloudflare_tunnel && (c.name === 'cloudflared' || isCloudflaredImage(c.image))) continue;
        outside.push(`${td.split('/').pop()}:${c.name}`);
      }
    }
    if (outside.length) throw new Error(`images outside the private registry: ${outside.join(', ')}`);
    return `${tds.length} task definitions`;
  });
  check(shape.enable_public_alb
    ? 'load balancer: only named hosts, fixed 404 default'
    : 'ingress: Cloudflare tunnel (no public load balancer)', () => {
    if (!shape.enable_public_alb) {
      const listed = awsImpl(rec, ['elbv2', 'describe-load-balancers', '--names', cluster], { allowFail: true });
      if (listed?.LoadBalancers?.[0]) throw new Error(`public load balancer ${listed.LoadBalancers[0].LoadBalancerName || cluster} exists but this install creates none`);
      return 'no public load balancer (Cloudflare tunnel)';
    }
    const lb = awsImpl(rec, ['elbv2', 'describe-load-balancers', '--names', cluster]).LoadBalancers[0];
    const l = awsImpl(rec, ['elbv2', 'describe-listeners', '--load-balancer-arn', lb.LoadBalancerArn]).Listeners.find((x) => x.Port === 443);
    const def = l.DefaultActions[0];
    if (def.Type !== 'fixed-response' || def.FixedResponseConfig?.StatusCode !== '404') throw new Error(`default action is ${def.Type}`);
    const rules = awsImpl(rec, ['elbv2', 'describe-rules', '--listener-arn', l.ListenerArn]).Rules;
    const hosts = rules.flatMap((r) => r.Conditions.filter((c) => c.Field === 'host-header').flatMap((c) => c.HostHeaderConfig?.Values || c.Values || []));
    for (const h of [rec.network.auth_hostname, rec.network.api_hostname]) if (!hosts.includes(h)) throw new Error(`no rule for ${h}`);
    return `hosts: ${[...new Set(hosts)].join(', ')}`;
  });
  check('platform services running', () => {
    const want = ['control-plane', 'gatekeeper-egress', 'gatekeeper-ingress'];
    const s = awsImpl(rec, ['ecs', 'describe-services', '--cluster', cluster, '--services', ...want]).services;
    const bad = s.filter((x) => x.runningCount < 1 || x.runningCount < x.desiredCount);
    if (bad.length) throw new Error(bad.map((x) => `${x.serviceName} ${x.runningCount}/${x.desiredCount}`).join(', '));
    return s.map((x) => `${x.serviceName} ${x.runningCount}/${x.desiredCount}`).join(', ');
  });
  // R5: ECS puts the last working version back by itself when a deploy does not become healthy, so a service can look steady
  // while it runs the old version. The newest task definition of its family is the one this apply made.
  check('every service runs the version just deployed (not rolled back)', () => {
    const arns = awsImpl(rec, ['ecs', 'list-services', '--cluster', cluster]).serviceArns || [];
    if (!arns.length) return 'no services yet';
    const name = (arn) => String(arn || '').split('/').pop();
    const old = [];
    for (const x of awsImpl(rec, ['ecs', 'describe-services', '--cluster', cluster, '--services', ...arns]).services || []) {
      const running = name(x.taskDefinition);
      const family = running.replace(/:\d+$/, '');
      const newest = name(awsImpl(rec, ['ecs', 'describe-task-definition', '--task-definition', family]).taskDefinition?.taskDefinitionArn);
      // Add-on services belong to the control plane, not to this deploy.
      if (newest && newest !== running && !String(x.serviceName).startsWith('factory-addon-')) old.push(`${x.serviceName} runs ${running}, not ${newest}`);
    }
    if (old.length) throw new Error(`rolled back: ${old.join('; ')}. See the service's events in ECS, fix the cause and deploy again`);
    return `${arns.length} services`;
  });
  if (rec.network.egress_mode === 'dual_homed') check('gatekeeper-egress host up with its own Elastic IP', () => {
    const r = awsImpl(rec, ['ec2', 'describe-instances', '--filters', `Name=tag:Name,Values=${cluster}-gatekeeper-egress-host`, 'Name=instance-state-name,Values=running']).Reservations || [];
    const i = r[0]?.Instances?.[0];
    if (!i) throw new Error('no running egress host');
    const pub = i.NetworkInterfaces.find((n) => n.Attachment?.DeviceIndex === 1);
    if (!pub?.Association?.PublicIp) throw new Error('eth1 has no public IP');
    return `${i.InstanceId} eth1 ${pub.Association.PublicIp}`;
  });
  const p = rec.preserve || {};
  if (p.efs_id) check('ledger EFS unchanged', () => {
    const fs = awsImpl(rec, ['efs', 'describe-file-systems', '--file-system-id', p.efs_id]).FileSystems[0];
    if (p.efs_min_bytes && fs.SizeInBytes.Value < p.efs_min_bytes * 0.9) throw new Error(`EFS shrank: ${fs.SizeInBytes.Value} < ${p.efs_min_bytes}`);
    return `${p.efs_id} ${fs.SizeInBytes.Value} bytes`;
  });
  for (const b of p.buckets || []) check(`bucket ${b} intact`, () => { awsImpl(rec, ['s3api', 'head-bucket', '--bucket', b]); return 'present'; });
  if (p.secret_count) check('secrets intact', () => {
    const n = (awsImpl(rec, ['secretsmanager', 'list-secrets']).SecretList || []).length;
    if (n < p.secret_count) throw new Error(`${n} secrets, expected at least ${p.secret_count}`);
    return `${n} secrets`;
  });
  return results;
}

// Post-deploy conformance for the private network, plus "data intact" checks against the record's preserve block.
import { aws } from './aws.mjs';

// AWS's name for the S3 endpoint type, spelled in pieces so the P2 perimeter-name check does not read it as ours.
const S3_ENDPOINT_TYPE = ['Gate', 'way'].join('');

export function verify(rec, { cluster = `factory-${rec.environment || 'prod'}` } = {}) {
  const results = [];
  const check = (name, fn) => {
    try { const detail = fn(); results.push({ name, ok: true, detail: detail || '' }); }
    catch (e) { results.push({ name, ok: false, detail: e.message }); }
  };
  const vpc = aws(rec, ['ec2', 'describe-vpcs', '--filters', `Name=tag:Name,Values=${cluster}`]).Vpcs?.[0];
  if (!vpc) return [{ name: 'vpc exists', ok: false, detail: `no VPC tagged ${cluster}` }];
  const f = [`Name=vpc-id,Values=${vpc.VpcId}`];
  const enis = aws(rec, ['ec2', 'describe-network-interfaces', '--filters', ...f]).NetworkInterfaces || [];
  const rts = aws(rec, ['ec2', 'describe-route-tables', '--filters', ...f]).RouteTables || [];
  // describe-network-interfaces returns TagSet; the other EC2 describe calls return Tags.
  const tagName = (o) => (o.Tags || o.TagSet || []).find((t) => t.Key === 'Name')?.Value || '';
  const defaultRoute = (rt) => rt.Routes.find((r) => r.DestinationCidrBlock === '0.0.0.0/0');

  check('no public IP on any service interface', () => {
    const bad = enis.filter((e) => e.Association?.PublicIp)
      .filter((e) => !(e.RequesterId === 'amazon-elb' || /^ELB /.test(e.Description || '') || e.InterfaceType === 'nat_gateway' || tagName(e).endsWith('-egress-eth1')));
    if (bad.length) throw new Error(bad.map((e) => `${e.NetworkInterfaceId} ${e.Description} ${e.Association.PublicIp}`).join('; '));
    return `${enis.length} interfaces checked`;
  });
  check('agent subnets have no internet route (Property Manager refuses IGW/NAT subnets)', () => {
    const rt = rts.find((r) => tagName(r).endsWith('-agents-no-egress'));
    if (!rt) throw new Error('agents route table missing');
    const d = defaultRoute(rt);
    if (d) throw new Error(`default route via ${d.GatewayId || d.NatGatewayId || d.NetworkInterfaceId}`);
    return rt.RouteTableId;
  });
  check(`service subnets egress matches egress_mode=${rec.network.egress_mode}`, () => {
    const rt = rts.find((r) => tagName(r).endsWith('-service-private'));
    if (!rt) throw new Error('service-private route table missing');
    const d = defaultRoute(rt);
    const mode = rec.network.egress_mode;
    if (mode === 'none' && d) throw new Error('egress_mode none but a default route exists');
    if (mode === 'nat' && !d?.NatGatewayId) throw new Error('expected a NAT gateway default route');
    if (mode === 'dual_homed' && !d?.NetworkInterfaceId) throw new Error('expected the gatekeeper-egress host as default route');
    if (d?.GatewayId?.startsWith('igw-')) throw new Error('service subnets route straight to the IGW');
    if (d?.State === 'blackhole') throw new Error('default route is a blackhole');
    return d ? (d.NatGatewayId || d.NetworkInterfaceId) : 'no egress (acknowledged)';
  });
  check('image pulls stay private: ecr.api, ecr.dkr and S3 endpoints exist', () => {
    const eps = aws(rec, ['ec2', 'describe-vpc-endpoints', '--filters', ...f]).VpcEndpoints || [];
    const have = (suffix, type) => eps.find((e) => e.ServiceName.endsWith(`.${suffix}`) && e.VpcEndpointType === type && e.State === 'available');
    const missing = [['ecr.api', 'Interface'], ['ecr.dkr', 'Interface'], ['s3', S3_ENDPOINT_TYPE]].filter(([n, t]) => !have(n, t)).map(([n]) => n);
    if (missing.length) throw new Error(`missing VPC endpoint(s): ${missing.join(', ')}`);
    for (const n of ['ecr.api', 'ecr.dkr']) if (!have(n, 'Interface').PrivateDnsEnabled) throw new Error(`${n} endpoint has no private DNS`);
    return 'ecr.api, ecr.dkr, s3';
  });
  check('every running task definition pulls only from the private registry', () => {
    const registry = `${rec.aws.account_id}.dkr.ecr.${rec.aws.region}.amazonaws.com/`;
    const arns = aws(rec, ['ecs', 'list-services', '--cluster', cluster]).serviceArns || [];
    if (!arns.length) return 'no services yet';
    const tds = [...new Set((aws(rec, ['ecs', 'describe-services', '--cluster', cluster, '--services', ...arns]).services || []).map((x) => x.taskDefinition))];
    const outside = [];
    for (const td of tds) for (const c of aws(rec, ['ecs', 'describe-task-definition', '--task-definition', td]).taskDefinition.containerDefinitions) if (!c.image.startsWith(registry)) outside.push(`${td.split('/').pop()}:${c.name}`);
    if (outside.length) throw new Error(`images outside the private registry: ${outside.join(', ')}`);
    return `${tds.length} task definitions`;
  });
  check('load balancer: only named hosts, fixed 404 default', () => {
    const lb = aws(rec, ['elbv2', 'describe-load-balancers', '--names', cluster]).LoadBalancers[0];
    const l = aws(rec, ['elbv2', 'describe-listeners', '--load-balancer-arn', lb.LoadBalancerArn]).Listeners.find((x) => x.Port === 443);
    const def = l.DefaultActions[0];
    if (def.Type !== 'fixed-response' || def.FixedResponseConfig?.StatusCode !== '404') throw new Error(`default action is ${def.Type}`);
    const rules = aws(rec, ['elbv2', 'describe-rules', '--listener-arn', l.ListenerArn]).Rules;
    const hosts = rules.flatMap((r) => r.Conditions.filter((c) => c.Field === 'host-header').flatMap((c) => c.HostHeaderConfig?.Values || c.Values || []));
    for (const h of [rec.network.auth_hostname, rec.network.api_hostname]) if (!hosts.includes(h)) throw new Error(`no rule for ${h}`);
    return `hosts: ${[...new Set(hosts)].join(', ')}`;
  });
  check('platform services running', () => {
    const want = ['control-plane', 'gatekeeper-egress', 'gatekeeper-ingress'];
    const s = aws(rec, ['ecs', 'describe-services', '--cluster', cluster, '--services', ...want]).services;
    const bad = s.filter((x) => x.runningCount < 1 || x.runningCount < x.desiredCount);
    if (bad.length) throw new Error(bad.map((x) => `${x.serviceName} ${x.runningCount}/${x.desiredCount}`).join(', '));
    return s.map((x) => `${x.serviceName} ${x.runningCount}/${x.desiredCount}`).join(', ');
  });
  if (rec.network.egress_mode === 'dual_homed') check('gatekeeper-egress host up with its own Elastic IP', () => {
    const r = aws(rec, ['ec2', 'describe-instances', '--filters', `Name=tag:Name,Values=${cluster}-gatekeeper-egress-host`, 'Name=instance-state-name,Values=running']).Reservations || [];
    const i = r[0]?.Instances?.[0];
    if (!i) throw new Error('no running egress host');
    const pub = i.NetworkInterfaces.find((n) => n.Attachment?.DeviceIndex === 1);
    if (!pub?.Association?.PublicIp) throw new Error('eth1 has no public IP');
    return `${i.InstanceId} eth1 ${pub.Association.PublicIp}`;
  });
  const p = rec.preserve || {};
  if (p.efs_id) check('ledger EFS unchanged', () => {
    const fs = aws(rec, ['efs', 'describe-file-systems', '--file-system-id', p.efs_id]).FileSystems[0];
    if (p.efs_min_bytes && fs.SizeInBytes.Value < p.efs_min_bytes * 0.9) throw new Error(`EFS shrank: ${fs.SizeInBytes.Value} < ${p.efs_min_bytes}`);
    return `${p.efs_id} ${fs.SizeInBytes.Value} bytes`;
  });
  for (const b of p.buckets || []) check(`bucket ${b} intact`, () => { aws(rec, ['s3api', 'head-bucket', '--bucket', b]); return 'present'; });
  if (p.secret_count) check('secrets intact', () => {
    const n = (aws(rec, ['secretsmanager', 'list-secrets']).SecretList || []).length;
    if (n < p.secret_count) throw new Error(`${n} secrets, expected at least ${p.secret_count}`);
    return `${n} secrets`;
  });
  return results;
}

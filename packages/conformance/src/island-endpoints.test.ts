import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { files, read } from './support.js';

// X1208: the island has no internet route and AWS SDK clients do not use the egress tunnel, so every SDK client the
// control plane (and the in-process property manager and secrets binder) imports needs an interface endpoint in the
// island list, or an explicit documented exception.
const CLIENT_TO_ENDPOINT: Record<string, string> = {
  'client-cloudwatch-logs': 'logs',
  'client-codebuild': 'codebuild',
  'client-cost-explorer': 'ce',
  'client-ec2': 'ec2',
  'client-ecr': 'ecr.api',
  'client-ecs': 'ecs',
  'client-eventbridge': 'events',
  'client-iam': 'iam',
  'client-secrets-manager': 'secretsmanager',
  'client-sqs': 'sqs',
  'client-sts': 'sts',
};
// Documented exceptions: not an interface endpoint, with the reason.
const EXCEPTIONS: Record<string, string> = {
  'client-s3': 'reached through the S3 gateway endpoint (aws_vpc_endpoint.s3_services)',
  // §6.20 (TSK-516): used only by the add-on host, so their endpoints exist only when add-on services are on.
  'client-efs': 'aws_vpc_endpoint.addon_interface (elasticfilesystem) in landing-zones/aws/addons.tf',
  'client-servicediscovery': 'aws_vpc_endpoint.addon_interface (servicediscovery) in landing-zones/aws/addons.tf',
};

const net = read('landing-zones/aws/network.tf');
const islandDef = '\n  island_interface_endpoint_services = [';
const islandList = [...net.slice(net.indexOf(islandDef) + islandDef.length).split(']')[0].matchAll(/"([^"]+)"/g)].map((m) => m[1]);

describe('island placement endpoints cover every AWS SDK client (X1208)', () => {
  it('every imported @aws-sdk/client-* maps to an island endpoint or a documented exception', () => {
    const srcs = ['packages/control-plane/src', 'packages/property-manager/src', 'packages/secrets-bind/src']
      .flatMap((d) => files(d, (f) => f.endsWith('.ts') && !/\.test\.ts$/.test(f)));
    const used = new Set<string>();
    for (const f of srcs) for (const m of read(f).matchAll(/from '@aws-sdk\/(client-[a-z0-9-]+)'/g)) used.add(m[1]);
    assert.ok(used.size >= 8, 'found the SDK clients');
    for (const c of used) {
      if (EXCEPTIONS[c]) continue;
      const ep = CLIENT_TO_ENDPOINT[c];
      assert.ok(ep, `${c} has no endpoint mapping or documented exception: add an island endpoint or an exception`);
      assert.ok(islandList.includes(ep), `${c} needs the "${ep}" endpoint in island_interface_endpoint_services`);
    }
  });
  it('the add-on clients have their island endpoints in addons.tf', () => {
    const addons = read('landing-zones/aws/addons.tf');
    const ep = addons.slice(addons.indexOf('resource "aws_vpc_endpoint" "addon_interface"')).split(/\n}\n/)[0];
    assert.match(ep, /existing_vpc_service_placement == "island" \? toset\(\["elasticfilesystem", "servicediscovery"\]\)/);
    assert.match(ep, /private_dns_enabled = true/);
  });
  it('add-ons reach the factory API: the control plane admits the add-on group on 8088 (AS4, TSK-516)', () => {
    const addons = read('landing-zones/aws/addons.tf');
    const at = addons.indexOf('resource "aws_vpc_security_group_ingress_rule" "control_plane_from_addons"');
    assert.ok(at >= 0, 'the add-on group has egress to the control plane on 8088, so the control plane needs the matching ingress');
    const rule = addons.slice(at).split(/\n}\n/)[0];
    assert.match(rule, /security_group_id\s*=\s*aws_security_group\.control_plane\.id/);
    assert.match(rule, /from_port\s*=\s*8088/);
    assert.match(rule, /to_port\s*=\s*8088/);
    assert.match(rule, /referenced_security_group_id\s*=\s*aws_security_group\.addons\[0\]\.id/);
  });
  it('the island list carries iam, codebuild, events, sqs and ce', () => {
    for (const s of ['iam', 'codebuild', 'events', 'sqs', 'ce']) assert.ok(islandList.includes(s), s);
  });
  it('iam uses the global service name; every other service is regional', () => {
    assert.match(net, /service_name\s*=\s*each\.key == "iam" \? "com\.amazonaws\.iam" : "com\.amazonaws\.\$\{var\.aws_region\}\.\$\{each\.key\}"/);
  });
  it('the investigation doc says IAM has an interface endpoint, not egress routing', () => {
    const doc = read('docs/island-privatelink-investigation.md');
    assert.match(doc, /\| iam \| interface endpoint \|/);
    assert.doesNotMatch(doc, /no regional interface endpoint/);
    assert.doesNotMatch(doc, /iam via egress/);
    assert.doesNotMatch(doc, /E4 must also decide/);
    assert.doesNotMatch(doc, /\| iam \| route through egress/);
  });
});

// AWS foundation (GAP-480 to GAP-487): rules every AWS install tier keeps, checked over the landing zone's text.
// The plan-time halves are in landing-zones/aws/tests/foundation_*.tftest.hcl.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { files, read } from './support.js';

const strip = (s: string) => s.replace(/(^|[ \t])#[^\n]*/g, '$1');
const lz = (f: string) => strip(read(`landing-zones/aws/${f}`));
const all = files('landing-zones/aws', (x) => /^landing-zones\/aws\/[^/]+\.tf$/.test(x)).map((f) => strip(read(f))).join('\n');
const block = (src: string, type: string, name: string) => src.match(new RegExp(`resource "${type}" "${name}" \\{[\\s\\S]*?\\n\\}`))?.[0] ?? '';

/** What breaks E6 for the agent and add-on subnets in a landing-zone text. Empty when the rule holds. */
export function agentPathProblems(src: string): string[] {
  const bad: string[] = [];
  const table = block(src, 'aws_route_table', 'agents');
  if (!/\n\s*route\s*=\s*local\.agents_peering_routes\s*\n/.test(table)) bad.push('the agents route table carries more than the peering routes');
  if (!/depends_on\s*=\s*\[aws_vpc_endpoint\.interface\]/.test(table)) bad.push('the agents route table can change before the endpoints exist');
  for (const g of ['agents', 'addons']) {
    const sg = block(src, 'aws_security_group', g);
    if (!sg) bad.push(`security group ${g} not found`);
    if (/0\.0\.0\.0\/0|::\/0/.test(sg)) bad.push(`security group ${g} has an open rule`);
    if (!/security_groups\s*=\s*\[aws_security_group\.endpoints\.id\]/.test(sg)) bad.push(`security group ${g} does not name the endpoints group`);
  }
  if (/agents_subnet_cidrs|security_group\.(agents|addons)\b/.test(block(src, 'aws_security_group', 'egress_host'))) bad.push('the outbound host admits the agents');
  for (const s of ['ecr.api', 'ecr.dkr', 'logs', 'secretsmanager']) {
    if (!new RegExp(`startup_endpoint_services\\s*=\\s*\\[[^\\]]*"${s.replace('.', '\\.')}"`).test(src)) bad.push(`start-up endpoint ${s} missing`);
  }
  return bad;
}

describe('AWS foundation: every install tier', () => {
  it('E6: agent and add-on subnets have no default route and no open rule, in any endpoint mode (GAP-480)', () => {
    assert.deepEqual(agentPathProblems(all), []);
  });
  it('E6: putting either back is caught (GAP-480)', () => {
    const edit = (a: string | RegExp, b: string) => { const out = all.replace(a, b); assert.notEqual(out, all, `fixture edit ${a} applied`); return out; };
    assert.ok(agentPathProblems(edit(/(resource "aws_route_table" "agents" \{[^}]*route\s*=\s*)local\.agents_peering_routes/, '$1concat(local.agents_peering_routes, local.extra)')).length);
    for (const g of ['agents', 'addons']) {
      assert.ok(agentPathProblems(edit(new RegExp(`(resource "aws_security_group" "${g}" \\{[\\s\\S]*?)security_groups = \\[aws_security_group\\.endpoints\\.id\\]`), '$1cidr_blocks = ["0.0.0.0/0"]')).length, g);
    }
    assert.ok(agentPathProblems(edit(/(resource "aws_security_group" "egress_host" \{)/, '$1\n  ingress {\n    cidr_blocks = local.agents_subnet_cidrs\n  }')).length);
  });
  it('P3: the console and Garrison have their own identity, with no rights (GAP-481)', () => {
    const ecs = lz('ecs.tf');
    for (const svc of ['console', 'garrison']) {
      assert.match(block(ecs, 'aws_ecs_task_definition', svc), new RegExp(`task_role_arn\\s*=\\s*aws_iam_role\\.${svc}(\\[0\\])?\\.arn`), `${svc} task role`);
      assert.match(block(ecs, 'aws_ecs_service', svc), new RegExp(`security_groups\\s*=\\s*\\[aws_security_group\\.${svc}(\\[0\\])?\\.id\\]`), `${svc} security group`);
      assert.ok(block(all, 'aws_iam_role', svc), `${svc} role not found`);
      assert.doesNotMatch(block(all, 'aws_iam_role', svc), /inline_policy|managed_policy_arns/);
      // No policy resource names the role, so it has no rights at all.
      for (const m of all.matchAll(/resource "aws_iam_(role_policy|role_policy_attachment|policy_attachment|role_policies_exclusive)" "[^"]+" \{[\s\S]*?\n\}/g)) {
        assert.doesNotMatch(m[0], new RegExp(`aws_iam_role\\.${svc}\\b`), `${svc} must have no policy: ${m[0].slice(0, 90)}`);
      }
    }
  });
  it('P3: only the control plane runs as the control plane (GAP-481)', () => {
    const ecs = lz('ecs.tf');
    assert.equal((ecs.match(/task_role_arn\s*=\s*aws_iam_role\.control_plane\.arn/g) ?? []).length, 1);
    assert.equal((ecs.match(/security_groups\s*=\s*\[aws_security_group\.control_plane\.id\]/g) ?? []).length, 1);
  });
  it('P3: the ledger and add-on file systems accept only encrypted, access-point mounts with a cloud identity (GAP-481)', () => {
    const ledger = block(all, 'aws_efs_file_system_policy', 'ledger');
    assert.match(ledger, /"aws:SecureTransport" = "false"/);
    assert.match(ledger, /StringNotEquals = \{ "elasticfilesystem:AccessPointArn" = aws_efs_access_point\.ledger\.arn \}/);
    assert.match(ledger, /AWS = aws_iam_role\.control_plane\.arn/);
    const addons = block(all, 'aws_efs_file_system_policy', 'addons');
    assert.match(addons, /"aws:SecureTransport" = "false"/);
    assert.match(addons, /Null = \{ "elasticfilesystem:AccessPointArn" = "true" \}/);
  });
  it('P3: agents and add-ons start with their own start-up identities, and the control plane passes only those (GAP-482)', () => {
    assert.match(block(all, 'aws_ecs_task_definition', 'agent'), /execution_role_arn\s*=\s*aws_iam_role\.agent_execution\.arn/);
    assert.match(lz('addons.tf'), /FACTORY_ADDON_EXECUTION_ROLE_ARN", value = aws_iam_role\.addon_execution\[0\]\.arn/);
    for (const [type, name] of [['aws_iam_role_policy', 'control_plane'], ['aws_iam_policy', 'control_plane_paas'], ['aws_iam_policy', 'control_plane_addons']]) {
      assert.doesNotMatch(block(all, type, name), /aws_iam_role\.execution\b/, `${name} must not pass the platform's start-up role`);
    }
    assert.doesNotMatch(all, /resource "aws_iam_role_policy" "[^"]+" \{[^}]*role\s*=\s*aws_iam_role\.addon_execution/, 'the add-on start-up role reads no secret (AS4)');
  });
  it('E6: every VPC endpoint for AWS APIs accepts only this account (GAP-264)', () => {
    const doc = all.match(/data "aws_iam_policy_document" "endpoint_same_account" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.match(doc, /variable = "aws:PrincipalAccount"\s*\n\s*values\s*=\s*\[var\.account_id\]/);
    for (const m of all.matchAll(/resource "aws_vpc_endpoint" "([^"]+)" \{[\s\S]*?\n\}/g)) {
      if (!/com\.amazonaws\./.test(m[0]) || !/"Interface"/.test(m[0])) continue;
      assert.match(m[0], /policy\s*=\s*data\.aws_iam_policy_document\.endpoint_same_account\.json/, m[1]);
    }
  });
  it('E6: DNS lookups from the agents network are logged (GAP-482)', () => {
    assert.match(block(all, 'aws_route53_resolver_query_log_config_association', 'agents'), /resource_id\s*=\s*local\.agents_vpc_id/);
    assert.doesNotMatch(block(all, 'aws_route53_resolver_query_log_config', 'agents'), /\bcount\b/);
  });
  it('R5: every service rolls a failed deploy back, and the control plane still stops first (GAP-484, LG1)', () => {
    const ecs = lz('ecs.tf');
    const services = [...ecs.matchAll(/resource "aws_ecs_service" "([^"]+)" \{[\s\S]*?\n\}/g)];
    assert.deepEqual(services.map((m) => m[1]).sort(), ['console', 'control_plane', 'garrison', 'gatekeeper_egress', 'gatekeeper_ingress']);
    for (const m of services) assert.match(m[0], /deployment_circuit_breaker \{\s*enable\s*=\s*true\s*rollback\s*=\s*true\s*\}/, m[1]);
    const cp = block(ecs, 'aws_ecs_service', 'control_plane');
    assert.match(cp, /deployment_minimum_healthy_percent = 0\b/);
    assert.match(cp, /deployment_maximum_percent\s*= 100\b/);
  });
  it('R5: every service this repository builds has a container health check (GAP-484)', () => {
    const ecs = lz('ecs.tf');
    for (const [svc, port] of [['control_plane', 8089], ['gatekeeper_egress', 8081], ['gatekeeper_ingress', 8090], ['console', 3001]] as const) {
      assert.match(block(ecs, 'aws_ecs_task_definition', svc), new RegExp(`healthCheck\\s*=\\s*local\\.health_check\\["${port}"\\]`), svc);
    }
  });
  it('R5: the outbound host is watched, patched, and keeps its own identity from tasks (GAP-484)', () => {
    assert.match(all, /ec2:recover/);
    assert.match(all, /ec2:reboot/);
    assert.match(read('landing-zones/aws/egress-host.sh.tpl'), /^ECS_AWSVPC_BLOCK_IMDS=true$/m);
    assert.match(all, /AWS-RunPatchBaseline/);
    assert.match(block(all, 'aws_ecs_service', 'gatekeeper_egress'), /capacity_provider = "FARGATE"\s*\n\s*base\s*=\s*1/, 'at least one gatekeeper-egress task is on demand');
  });
  it('R1: old memory versions are bounded, and no lifecycle rule can delete a deployed image (GAP-485)', () => {
    assert.match(block(all, 'aws_s3_bucket_lifecycle_configuration', 'mind'), /noncurrent_days\s*=\s*90\s*\n\s*newer_noncurrent_versions = 10/);
    // Platform images are deployed by digest, without a tag, so only the tag-addressed agent repository may expire images.
    assert.deepEqual([...all.matchAll(/resource "aws_ecr_lifecycle_policy" "([^"]+)"/g)].map((m) => m[1]), ['dynamic_agents']);
    assert.doesNotMatch(block(all, 'aws_ecr_lifecycle_policy', 'dynamic_agents'), /imageCountMoreThan|"any"|"tagged"/);
  });
  it('K7: the landing zone holds no key value, and an upgrade leaves the existing secrets in place (GAP-486)', () => {
    assert.doesNotMatch(all, /secret_string|resource "random_password"|resource "aws_secretsmanager_secret/);
    for (const r of ['random_password.generated', 'aws_secretsmanager_secret_version.generated', 'aws_secretsmanager_secret.generated']) {
      assert.match(all, new RegExp(`removed \\{\\s*from = ${r.replace(/\./g, '\\.')}\\s*lifecycle \\{\\s*destroy = false`), r);
    }
    assert.doesNotMatch(all, /data "aws_secretsmanager_secret_version"/, 'reading a value would put it in the state');
  });
  it('R5: a stopping gatekeeper-egress drains for 10 s less than ECS allows it (GAP-484)', () => {
    const t = block(lz('ecs.tf'), 'aws_ecs_task_definition', 'gatekeeper_egress');
    const grace = Number(t.match(/FACTORY_SHUTDOWN_GRACE_MS", value = "(\d+)"/)?.[1]);
    const stop = Number(t.match(/stopTimeout\s*=\s*(\d+)/)?.[1]);
    assert.equal(stop * 1000 - grace, 10_000);
    assert.ok(stop <= 120, 'the longest Fargate allows');
  });
  it('A2 K7: only the control plane is told of the sign-in signing key (GAP-483)', () => {
    const ecs = lz('ecs.tf');
    assert.equal((ecs.match(/FACTORY_AS_SIGNING_KEY\b/g) ?? []).length, 1);
    assert.match(block(ecs, 'aws_ecs_task_definition', 'control_plane'), /FACTORY_AS_SIGNING_KEY_SECRET", value = "FACTORY_AS_SIGNING_KEY"/);
  });
  it('L4: a published agent image tag can never be moved', () => {
    assert.match(block(all, 'aws_ecr_repository', 'dynamic_agents'), /image_tag_mutability\s*=\s*"IMMUTABLE"/);
  });
  it('A2 S1: no AWS service holds the shared run-token key, and both sides use the public-key kind (GAP-483)', () => {
    const ecs = lz('ecs.tf');
    assert.doesNotMatch(ecs, /FACTORY_RUN_TOKEN_KEY/);
    assert.match(ecs, /run_token_alg_env = \{ name = "FACTORY_RUN_TOKEN_ALG", value = "ES256" \}/);
    for (const svc of ['control_plane', 'gatekeeper_egress']) assert.match(block(ecs, 'aws_ecs_task_definition', svc), /local\.run_token_alg_env,/, svc);
    assert.doesNotMatch(block(ecs, 'aws_ecs_task_definition', 'gatekeeper_egress'), /SIGNING_KEY/);
  });
});

describe('S1 K5 the signing secret of a configured webhook stays with the control plane (GAP-555)', () => {
  it('the role that starts agents is denied every signing secret', () => {
    const role = block(all, 'aws_iam_role_policy', 'agent_execution_secrets');
    assert.match(role, /Sid = "NeverReadWebhookSigning", Effect = "Deny", Action = \["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"\], Resource = "\$\{local\.secret_arn\}\/WEBHOOK_SIGNING_\*"/);
  });
  it('the name is reserved, held back from containers, and used only where deliveries are checked and secrets are set', () => {
    assert.match(read('packages/contract/src/schema.ts'), /export const secretName = z[\s\S]{0,200}WEBHOOK_SIGNING_PREFIX/);
    assert.match(read('packages/property-manager/src/aws/gatekeeper-held.ts'), /export function isHeldSecret[\s\S]{0,250}startsWith\(WEBHOOK_SIGNING_PREFIX\)/);
    const users = files('packages/control-plane/src', (f) => f.endsWith('.ts') && !f.includes('.test.')).filter((f) => /configuredWebhookSecret|webhookSecretName|webhookCredentials/.test(read(f)));
    assert.deepEqual(users.map((f) => f.split('/').pop()).sort(), ['app.ts', 'credentials.ts', 'webhook-triggers.ts']);
  });
});

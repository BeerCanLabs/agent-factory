# P3, S1, K1 (GAP-482): a policy simulation over the rendered start-up and gatekeeper-egress policies. A secret is readable
# when an Allow for GetSecretValue matches its ARN and no Deny does (IAM's own rule; `*` and `?` are its wildcards).
mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = {
      names = ["us-example-1a", "us-example-1b", "us-example-1c"]
    }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-example-1:123456789012:loadbalancer/app/example/0000000000000000" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-example-1:123456789012:listener/app/example/0000000000000000/0000000000000000" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-example-1:123456789012:targetgroup/example/0000000000000000" }
  }
  mock_resource "aws_service_discovery_service" {
    defaults = { arn = "arn:aws:servicediscovery:us-example-1:123456789012:service/srv-example" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/example" }
  }
  mock_resource "aws_iam_policy" {
    defaults = { arn = "arn:aws:iam::123456789012:policy/example" }
  }
  mock_resource "aws_iam_instance_profile" {
    defaults = { arn = "arn:aws:iam::123456789012:instance-profile/example" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:us-example-1:123456789012:key/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::example-bucket" }
  }
  mock_resource "aws_efs_access_point" {
    defaults = { arn = "arn:aws:elasticfilesystem:us-example-1:123456789012:access-point/fsap-example" }
  }
  mock_resource "aws_cloudwatch_event_bus" {
    defaults = { arn = "arn:aws:events:us-example-1:123456789012:event-bus/example" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:us-example-1:123456789012:log-group:example" }
  }
  mock_resource "aws_wafv2_web_acl" {
    defaults = { arn = "arn:aws:wafv2:us-example-1:123456789012:regional/webacl/example/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:us-example-1:123456789012:task-definition/example:1" }
  }
  mock_resource "aws_efs_file_system" {
    defaults = { arn = "arn:aws:elasticfilesystem:us-example-1:123456789012:file-system/fs-example", id = "fs-example" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/EXAMPLE-AbCdEf" }
  }
}

mock_provider "random" {}
mock_provider "cloudflare" {}

variables {
  account_id               = "123456789012"
  ingress_mode             = "cidrs"
  ingress_cidrs            = ["192.0.2.0/24"]
  certificate_arn          = "arn:aws:acm:us-example-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
  auth_hostname            = "auth.example.com"
  api_hostname             = "api.example.com"
  control_plane_image      = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
  gatekeeper_ingress_image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
  gatekeeper_egress_image  = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
}

override_resource {
  target          = aws_s3_bucket.mind
  override_during = plan
  values          = { arn = "arn:aws:s3:::example-mind" }
}

override_resource {
  target          = aws_iam_role.execution
  override_during = plan
  values          = { id = "execution", arn = "arn:aws:iam::123456789012:role/execution" }
}

override_resource {
  target          = aws_iam_role.agent_execution
  override_during = plan
  values          = { id = "agent_execution", arn = "arn:aws:iam::123456789012:role/agent_execution" }
}

override_resource {
  target          = aws_iam_role.gatekeeper_egress
  override_during = plan
  values          = { id = "gatekeeper_egress", arn = "arn:aws:iam::123456789012:role/gatekeeper_egress" }
}

run "start_up_and_egress_identities" {
  command = plan

  assert {
    condition     = [for n in ["FACTORY_TOKEN", "GATEKEEPER_INGRESS_OPERATOR_TOKEN", "GATEKEEPER_EGRESS_TOKEN", "GATEKEEPER_INGRESS_TOKEN", "FACTORY_RUN_TOKEN_KEY", "FACTORY_CALLBACK_SIGNING_KEY", "FACTORY_AS_SIGNING_KEY", "FACTORY_KEY_GATEKEEPER_EGRESS", "FACTORY_KEY_GATEKEEPER_INGRESS", "BREAK_GLASS_KEY", "SETUP_CODE", "SETUP_CODE_DIGEST", "CLOUDFLARE_TUNNEL_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "NOTION_API_KEY", "MOTION_API_KEY", "connections/google/u-1", "shared/openai/subscription/main", "users/u-1/openai/subscription/main", "GOOGLE_OAUTH_CLIENT", "runtime/some-system"] : n if (anytrue(flatten([for s in jsondecode(aws_iam_role_policy.agent_execution_secrets.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Allow" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])) && !anytrue(flatten([for s in jsondecode(aws_iam_role_policy.agent_execution_secrets.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Deny" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])))] == []
    error_message = "the agent start-up role must read no platform, gatekeeper-held or Keymaster secret"
  }


  assert {
    condition     = [for n in ["ECHO_WEBHOOK_SECRET", "EXAMPLE_TOKEN"] : n if !(anytrue(flatten([for s in jsondecode(aws_iam_role_policy.agent_execution_secrets.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Allow" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])) && !anytrue(flatten([for s in jsondecode(aws_iam_role_policy.agent_execution_secrets.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Deny" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])))] == []
    error_message = "the agent start-up role still reads what an agent declares"
  }


  assert {
    condition     = [for n in ["FACTORY_TOKEN", "GATEKEEPER_INGRESS_OPERATOR_TOKEN", "GATEKEEPER_EGRESS_TOKEN", "GATEKEEPER_INGRESS_TOKEN", "FACTORY_RUN_TOKEN_KEY", "FACTORY_CALLBACK_SIGNING_KEY", "FACTORY_AS_SIGNING_KEY", "FACTORY_KEY_GATEKEEPER_EGRESS", "FACTORY_KEY_GATEKEEPER_INGRESS", "BREAK_GLASS_KEY", "SETUP_CODE", "SETUP_CODE_DIGEST", "CLOUDFLARE_TUNNEL_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "NOTION_API_KEY", "MOTION_API_KEY", "connections/google/u-1", "shared/openai/subscription/main", "users/u-1/openai/subscription/main", "GOOGLE_OAUTH_CLIENT", "runtime/some-system"] : n if (anytrue(flatten([for s in jsondecode(aws_iam_policy.agent_role_boundary.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Allow" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])) && !anytrue(flatten([for s in jsondecode(aws_iam_policy.agent_role_boundary.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Deny" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])))] == []
    error_message = "no role the control plane creates may read a platform, gatekeeper-held or Keymaster secret"
  }


  assert {
    condition     = [for n in ["ECHO_WEBHOOK_SECRET", "EXAMPLE_TOKEN"] : n if !(anytrue(flatten([for s in jsondecode(aws_iam_policy.agent_role_boundary.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Allow" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])) && !anytrue(flatten([for s in jsondecode(aws_iam_policy.agent_role_boundary.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Deny" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])))] == []
    error_message = "the agent role boundary still allows what an agent declares"
  }


  assert {
    condition     = [for n in ["FACTORY_TOKEN", "GATEKEEPER_INGRESS_OPERATOR_TOKEN", "GATEKEEPER_EGRESS_TOKEN", "GATEKEEPER_INGRESS_TOKEN", "FACTORY_RUN_TOKEN_KEY", "FACTORY_CALLBACK_SIGNING_KEY", "FACTORY_AS_SIGNING_KEY", "FACTORY_KEY_GATEKEEPER_EGRESS", "FACTORY_KEY_GATEKEEPER_INGRESS", "BREAK_GLASS_KEY", "SETUP_CODE", "SETUP_CODE_DIGEST", "CLOUDFLARE_TUNNEL_TOKEN", "connections/google/u-1", "shared/openai/subscription/main", "users/u-1/openai/subscription/main", "GOOGLE_OAUTH_CLIENT"] : n if (anytrue(flatten([for s in jsondecode(aws_iam_role_policy.gatekeeper_egress.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Allow" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])) && !anytrue(flatten([for s in jsondecode(aws_iam_role_policy.gatekeeper_egress.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Deny" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])))] == []
    error_message = "the gatekeeper-egress must read no platform or Keymaster secret"
  }


  assert {
    condition     = [for n in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "NOTION_API_KEY", "MOTION_API_KEY", "runtime/some-system", "EXAMPLE_DISCORD_BOT_TOKEN"] : n if !(anytrue(flatten([for s in jsondecode(aws_iam_role_policy.gatekeeper_egress.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Allow" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])) && !anytrue(flatten([for s in jsondecode(aws_iam_role_policy.gatekeeper_egress.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Deny" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])))] == []
    error_message = "the gatekeeper-egress still reads the secrets it injects"
  }


  assert {
    condition     = [for n in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "NOTION_API_KEY", "MOTION_API_KEY", "connections/google/u-1", "shared/openai/subscription/main", "users/u-1/openai/subscription/main", "GOOGLE_OAUTH_CLIENT", "runtime/some-system", "FACTORY_RUN_TOKEN_KEY", "SETUP_CODE", "BREAK_GLASS_KEY", "EXAMPLE_TOKEN"] : n if (anytrue(flatten([for s in jsondecode(aws_iam_role_policy.execution_secrets.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Allow" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])) && !anytrue(flatten([for s in jsondecode(aws_iam_role_policy.execution_secrets.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Deny" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])))] == []
    error_message = "the platform start-up role reads only what platform task definitions declare"
  }


  assert {
    condition     = [for n in ["FACTORY_TOKEN", "GATEKEEPER_INGRESS_TOKEN", "FACTORY_CALLBACK_SIGNING_KEY", "FACTORY_KEY_GATEKEEPER_EGRESS", "FACTORY_KEY_GATEKEEPER_INGRESS"] : n if !(anytrue(flatten([for s in jsondecode(aws_iam_role_policy.execution_secrets.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Allow" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])) && !anytrue(flatten([for s in jsondecode(aws_iam_role_policy.execution_secrets.policy).Statement : [for r in flatten([s.Resource]) : can(regex("^${replace(replace(replace(r, ".", "\\."), "*", ".*"), "?", ".")}$", "arn:aws:secretsmanager:${var.aws_region}:${var.account_id}:secret:factory/${var.environment}/${n}-AbC123"))] if s.Effect == "Deny" && length([for a in flatten([s.Action]) : a if contains(["secretsmanager:GetSecretValue", "secretsmanager:*"], a)]) > 0])))] == []
    error_message = "the platform start-up role reads what platform task definitions declare"
  }

  assert {
    condition     = length(aws_iam_policy.agent_role_boundary.policy) <= 6144
    error_message = "a managed policy holds at most 6144 characters"
  }
  assert {
    condition     = length(aws_cloudformation_stack.dns_threat_detection) == 0 && aws_route53_resolver_query_log_config.agents.name == "${local.name}-agents"
    error_message = "DNS lookups are logged by default, and paid detection is off"
  }
}

run "dns_detection_is_opt_in" {
  command = plan
  variables {
    dns_threat_detection = "alert"
  }
  assert {
    condition     = length(aws_cloudformation_stack.dns_threat_detection) == 1 && aws_route53_resolver_firewall_config.agents[0].firewall_fail_open == "ENABLED"
    error_message = "detection is made when asked for, and fails open"
  }
}

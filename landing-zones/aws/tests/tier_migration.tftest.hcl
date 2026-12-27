# Demo 5: changing tier knobs on a 2-AZ install plans only the expected
# endpoint/NAT/ALB/sidecar changes. EFS, S3, DynamoDB gateway endpoints and
# Secrets Manager secrets stay in the plan (they also carry prevent_destroy).
# Mock apply cannot tear those down, so these runs are plan-only, matching the
# rest of this suite. Lowering az_count on an existing install is unsupported
# (MIGRATION-multi-az.md).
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
  az_count                 = 2
  egress_mode              = "nat"
  vpc_endpoints_mode       = "all"
  enable_waf               = true
  enable_container_insights = true
  enable_flow_logs         = true
  control_plane_image      = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
  gatekeeper_ingress_image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
  gatekeeper_egress_image  = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
}

run "existing_two_az_nat_install" {
  command = plan

  assert {
    condition     = length(aws_vpc_endpoint.interface) == 7 && length(aws_nat_gateway.egress) == 2 && length(aws_lb.factory) == 1
    error_message = "the existing 2-AZ nat install plans Interface endpoints, two NAT gateways and the public ALB"
  }
  assert {
    condition     = aws_efs_file_system.ledger.encrypted && aws_s3_bucket.mind.force_destroy == false && length(data.aws_secretsmanager_secret.platform_key) == 5
    error_message = "the existing install keeps EFS, S3 and generated secrets"
  }
}

run "switch_to_startup_endpoints_only" {
  command = plan

  variables {
    vpc_endpoints_mode = "minimal"
  }

  assert {
    condition     = toset(keys(aws_vpc_endpoint.interface)) == toset(["ecr.api", "ecr.dkr", "logs", "secretsmanager"])
    error_message = "minimal keeps only the start-up Interface endpoints"
  }
  assert {
    condition     = aws_vpc_endpoint.s3.vpc_endpoint_type != "Interface" && length(aws_vpc_endpoint.s3_services) == 1 && length(aws_vpc_endpoint.dynamodb) == 1
    error_message = "gateway endpoints stay when Interface endpoints are reduced"
  }
  assert {
    condition     = aws_efs_file_system.ledger.encrypted && aws_s3_bucket.mind.force_destroy == false && aws_s3_bucket.ledger_worm.force_destroy == false && aws_s3_bucket.config.force_destroy == false
    error_message = "EFS and S3 data stores stay in the plan"
  }
  assert {
    condition     = length(data.aws_secretsmanager_secret.platform_key) == 5
    error_message = "the platform keys are read by name, whatever the knobs"
  }
}

run "switch_nat_to_dual_homed" {
  command = plan

  variables {
    egress_mode = "dual_homed"
  }

  assert {
    condition     = length(aws_nat_gateway.egress) == 0 && length(aws_instance.egress_host) == 1
    error_message = "switching nat to dual_homed removes NAT gateways and adds the dual-homed host"
  }
  assert {
    condition     = aws_efs_file_system.ledger.encrypted && aws_s3_bucket.mind.force_destroy == false && length(data.aws_secretsmanager_secret.platform_key) == 5
    error_message = "egress mode change keeps EFS, S3 and secrets"
  }
}

run "enable_cloudflare_tunnel_keep_alb" {
  command = plan

  variables {
    enable_cloudflare_tunnel           = true
    enable_public_alb                  = true
    enable_waf                         = true
    cloudflare_tunnel_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
  }

  assert {
    condition     = length(aws_lb.factory) == 1 && var.enable_cloudflare_tunnel && aws_ecs_task_definition.gatekeeper_ingress[0].cpu == "512"
    error_message = "enabling the tunnel can keep the public ALB and add the sidecar"
  }
  assert {
    condition     = aws_efs_file_system.ledger.encrypted && aws_s3_bucket.mind.force_destroy == false
    error_message = "enabling the tunnel keeps EFS and S3"
  }
}

run "enable_cloudflare_tunnel_omit_alb" {
  command = plan

  variables {
    enable_cloudflare_tunnel           = true
    enable_public_alb                  = false
    enable_waf                         = false
    cloudflare_tunnel_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
  }

  assert {
    condition     = length(aws_lb.factory) == 0 && length(aws_wafv2_web_acl.alb) == 0
    error_message = "Starter/Standard Cloudflare Free omits the public ALB and WAF"
  }
  assert {
    condition     = aws_efs_file_system.ledger.encrypted && aws_s3_bucket.mind.force_destroy == false && aws_s3_bucket.config.force_destroy == false && length(data.aws_secretsmanager_secret.platform_key) == 5
    error_message = "omitting the ALB keeps EFS, S3 and secrets"
  }
}

run "lowering_az_count_is_unsupported" {
  command = plan

  variables {
    az_count = 1
  }

  assert {
    condition     = length(aws_subnet.service) == 1 && length(aws_efs_mount_target.ledger) == 1
    error_message = "lowering az_count from 2 to 1 shrinks subnets and EFS mount targets; that change is unsupported on an existing install (MIGRATION-multi-az.md)"
  }
}

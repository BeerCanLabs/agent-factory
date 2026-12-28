# GAP-485: the billed resources each tier plans. tier_resources.json is read here and by packages/installer/test/tiers.test.mjs,
# so the published monthly figures count what Terraform makes.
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

run "starter" {
  command = plan
  variables {
    az_count = 1
    egress_mode = "dual_homed"
    vpc_endpoints_mode = "minimal"
    enable_public_alb = true
    enable_waf = false
    enable_cloudflare_tunnel = false
  }
  assert {
    condition = {
      zones              = length(aws_subnet.agents)
      interfaceEndpoints = length(aws_vpc_endpoint.interface)
      natPerZone        = length(aws_nat_gateway.egress)
      outboundHosts      = length(aws_instance.egress_host)
      loadBalancers      = length(aws_lb.factory)
      albAddresses       = length(aws_lb.factory) == 0 ? 0 : length(local.edge_subnet_ids)
      webAcls            = length(aws_wafv2_web_acl_association.alb)
    } == { for k, v in jsondecode(file("tests/tier_resources.json")).starter.resources : k => v }
    error_message = "the plan and tests/tier_resources.json disagree"
  }
  assert {
    condition     = jsondecode(file("tests/tier_resources.json")).starter.knobs == { az_count = var.az_count, egress_mode = var.egress_mode, vpc_endpoints_mode = var.vpc_endpoints_mode, enable_public_alb = var.enable_public_alb, enable_waf = var.enable_waf, enable_cloudflare_tunnel = var.enable_cloudflare_tunnel }
    error_message = "this run plans the knobs the file names"
  }
}

run "starter_tunnel" {
  command = plan
  variables {
    az_count = 1
    egress_mode = "dual_homed"
    vpc_endpoints_mode = "minimal"
    enable_public_alb = false
    enable_waf = false
    enable_cloudflare_tunnel = true
    cloudflare_tunnel_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
  }
  assert {
    condition = {
      zones              = length(aws_subnet.agents)
      interfaceEndpoints = length(aws_vpc_endpoint.interface)
      natPerZone        = length(aws_nat_gateway.egress)
      outboundHosts      = length(aws_instance.egress_host)
      loadBalancers      = length(aws_lb.factory)
      albAddresses       = length(aws_lb.factory) == 0 ? 0 : length(local.edge_subnet_ids)
      webAcls            = length(aws_wafv2_web_acl_association.alb)
    } == { for k, v in jsondecode(file("tests/tier_resources.json")).starter_tunnel.resources : k => v }
    error_message = "the plan and tests/tier_resources.json disagree"
  }
  assert {
    condition     = jsondecode(file("tests/tier_resources.json")).starter_tunnel.knobs == { az_count = var.az_count, egress_mode = var.egress_mode, vpc_endpoints_mode = var.vpc_endpoints_mode, enable_public_alb = var.enable_public_alb, enable_waf = var.enable_waf, enable_cloudflare_tunnel = var.enable_cloudflare_tunnel }
    error_message = "this run plans the knobs the file names"
  }
}

run "standard" {
  command = plan
  variables {
    az_count = 2
    egress_mode = "dual_homed"
    vpc_endpoints_mode = "minimal"
    enable_public_alb = true
    enable_waf = true
    enable_cloudflare_tunnel = false
  }
  assert {
    condition = {
      zones              = length(aws_subnet.agents)
      interfaceEndpoints = length(aws_vpc_endpoint.interface)
      natPerZone        = length(aws_nat_gateway.egress)
      outboundHosts      = length(aws_instance.egress_host)
      loadBalancers      = length(aws_lb.factory)
      albAddresses       = length(aws_lb.factory) == 0 ? 0 : length(local.edge_subnet_ids)
      webAcls            = length(aws_wafv2_web_acl_association.alb)
    } == { for k, v in jsondecode(file("tests/tier_resources.json")).standard.resources : k => v }
    error_message = "the plan and tests/tier_resources.json disagree"
  }
  assert {
    condition     = jsondecode(file("tests/tier_resources.json")).standard.knobs == { az_count = var.az_count, egress_mode = var.egress_mode, vpc_endpoints_mode = var.vpc_endpoints_mode, enable_public_alb = var.enable_public_alb, enable_waf = var.enable_waf, enable_cloudflare_tunnel = var.enable_cloudflare_tunnel }
    error_message = "this run plans the knobs the file names"
  }
}

run "enterprise" {
  command = plan
  variables {
    az_count = 3
    egress_mode = "nat"
    vpc_endpoints_mode = "all"
    enable_public_alb = true
    enable_waf = true
    enable_cloudflare_tunnel = false
  }
  assert {
    condition = {
      zones              = length(aws_subnet.agents)
      interfaceEndpoints = length(aws_vpc_endpoint.interface)
      natPerZone        = length(aws_nat_gateway.egress)
      outboundHosts      = length(aws_instance.egress_host)
      loadBalancers      = length(aws_lb.factory)
      albAddresses       = length(aws_lb.factory) == 0 ? 0 : length(local.edge_subnet_ids)
      webAcls            = length(aws_wafv2_web_acl_association.alb)
    } == { for k, v in jsondecode(file("tests/tier_resources.json")).enterprise.resources : k => v }
    error_message = "the plan and tests/tier_resources.json disagree"
  }
  assert {
    condition     = jsondecode(file("tests/tier_resources.json")).enterprise.knobs == { az_count = var.az_count, egress_mode = var.egress_mode, vpc_endpoints_mode = var.vpc_endpoints_mode, enable_public_alb = var.enable_public_alb, enable_waf = var.enable_waf, enable_cloudflare_tunnel = var.enable_cloudflare_tunnel }
    error_message = "this run plans the knobs the file names"
  }
}

run "storage_is_bounded_and_nothing_live_expires" {
  command = plan
  variables {
    az_count = 1
  }
  assert {
    condition     = one(one(aws_s3_bucket_lifecycle_configuration.mind.rule).noncurrent_version_expiration).noncurrent_days == 90 && one(one(aws_s3_bucket_lifecycle_configuration.mind.rule).noncurrent_version_expiration).newer_noncurrent_versions == 10 && length(one(aws_s3_bucket_lifecycle_configuration.mind.rule).expiration) == 0
    error_message = "old memory versions: 90 days, the newest 10 always, never the current one"
  }
  assert {
    condition     = [for r in jsondecode(aws_ecr_lifecycle_policy.dynamic_agents.policy).rules : [r.selection.tagStatus, r.selection.countType, tostring(r.selection.countNumber)]] == [["untagged", "sinceImagePushed", "14"]]
    error_message = "a tagged agent image never expires"
  }
}

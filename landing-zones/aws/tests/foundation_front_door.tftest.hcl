# A2 (GAP-483): how many of the factory's own proxies stand in front, for each way in. Never more than the shortest path has:
# a higher count would let a caller on that path choose the address its limits count by.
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
  certificate_arn          = "arn:aws:acm:us-example-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
  auth_hostname            = "auth.example.com"
  api_hostname             = "api.example.com"
  control_plane_image      = "123456789012.dkr.ecr.us-example-1.amazonaws.com/control-plane:example"
  gatekeeper_ingress_image = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-ingress:example"
  gatekeeper_egress_image  = "123456789012.dkr.ecr.us-example-1.amazonaws.com/gatekeeper-egress:example"
}

run "load_balancer_with_named_sources" {
  command = plan
  variables {
    ingress_mode  = "cidrs"
    ingress_cidrs = ["192.0.2.0/24"]
  }
  assert {
    condition     = local.trusted_proxy_count == 1
    error_message = "load_balancer_with_named_sources: expected 1"
  }
}

run "load_balancer_open" {
  command = plan
  variables {
    ingress_mode  = "open"
    ingress_cidrs = []
  }
  assert {
    condition     = local.trusted_proxy_count == 1
    error_message = "load_balancer_open: expected 1"
  }
}

run "cloudflare_proxy_then_load_balancer" {
  command = plan
  variables {
    ingress_mode  = "cloudflare"
    ingress_cidrs = ["192.0.2.0/24"]
  }
  assert {
    condition     = local.trusted_proxy_count == 2
    error_message = "cloudflare_proxy_then_load_balancer: expected 2"
  }
}

run "tunnel_only" {
  command = plan
  variables {
    ingress_mode  = "cloudflare"
    ingress_cidrs = ["192.0.2.0/24"]
    enable_public_alb                  = false
    enable_waf                         = false
    enable_cloudflare_tunnel           = true
    cloudflare_tunnel_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
  }
  assert {
    condition     = local.trusted_proxy_count == 1
    error_message = "tunnel_only: expected 1"
  }
}

run "tunnel_and_load_balancer" {
  command = plan
  variables {
    ingress_mode  = "cloudflare"
    ingress_cidrs = ["192.0.2.0/24"]
    enable_cloudflare_tunnel           = true
    cloudflare_tunnel_token_secret_arn = "arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf"
  }
  assert {
    condition     = local.trusted_proxy_count == 1
    error_message = "tunnel_and_load_balancer: expected 1"
  }
}

run "a_private_host_is_named_never_a_wildcard_or_an_address" {
  command = plan
  variables {
    ingress_mode             = "open"
    ingress_cidrs            = []
    gatekeeper_private_hosts = ["*.corp.example", "10.0.0.5"]
  }
  expect_failures = [var.gatekeeper_private_hosts]
}

run "named_private_hosts_are_accepted" {
  command = plan
  variables {
    ingress_mode             = "open"
    ingress_cidrs            = []
    gatekeeper_private_hosts = ["wiki.corp.example", "erp.corp.example:8443"]
  }
}
